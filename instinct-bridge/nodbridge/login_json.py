"""python -m nodbridge login-json -> Telegram login driven by another program (Lume's settings).

One JSON object per line on stdin, one per line on stdout. Nothing is ever read from a
terminal, so the desktop app can show the phone, code and 2FA steps itself.

  in:  {"cmd":"status"} {"cmd":"start","phone":"+20..."} {"cmd":"code","code":"12345"}
       {"cmd":"password","password":"..."} {"cmd":"cancel"}
  out: {"event":"ready"} {"event":"status","authorized":true|false} {"event":"code_sent"}
       {"event":"need_password"} {"event":"logged_in"} {"event":"error","message":"..."}

"ready" is sent once this helper has connected to Telegram. It is not an answer to a step: it
is what tells the app that a later silence belongs to the login and not to the connection.

The session is written to the same file the bridge reads, so a finished login is all the
bridge needs. Telegram secrets are never echoed back.

Everything that can fail before the first command - a bad api_id, a session folder that cannot
be written, Telegram unreachable, the client not constructible - is reported as an error event.
An exception escaping this file kills the process, and the app can then only say "the login
stopped" with no reason at all, which is what used to happen.
"""
import asyncio
import json
import os
import sys

# Failures that are about reaching Telegram, never about the owner's account.
_CONNECTION_NAMES = {
    "ConnectionError",
    "ConnectionRefusedError",
    "ConnectionResetError",
    "TimeoutError",
    "OSError",
    "TransportError",
    "TcpFullError",
}
_ACCOUNT_NAMES = ("ApiIdInvalidError", "FloodWaitError")


def _explain(error):
    name = type(error).__name__
    text = {
        "PhoneNumberInvalidError": "That phone number is not valid. Use the international form, like +201234567890.",
        "PhoneCodeInvalidError": "That code is not right. Check the newest message from Telegram and try again.",
        "PhoneCodeExpiredError": "That code expired. Start again to get a new one.",
        "PasswordHashInvalidError": "That two-step verification password is not right.",
        "ApiIdInvalidError": "Telegram rejected the api_id and api_hash. Check them in the Telegram app settings.",
    }.get(name)
    if text:
        return text
    if name == "FloodWaitError":
        seconds = getattr(error, "seconds", 0)
        return f"Telegram asks to wait {seconds} seconds before trying again."
    return f"{name}: {error}"


def _connect_reason(error):
    """What to tell the app when the login dies before or while connecting."""
    name = type(error).__name__
    if name in _ACCOUNT_NAMES:
        return _explain(error)
    detail = str(error).strip() or name
    if name in _CONNECTION_NAMES or "connect" in detail.lower() or "network" in detail.lower():
        return (
            "Lume could not reach Telegram, so nothing was sent to your account. This is a "
            f"connection problem on this computer, not your Telegram login ({name}: {detail})."
        )
    return f"The Telegram login failed before the phone number was sent ({name}: {detail})."


async def serve(lines, emit, client):
    """lines: async iterator of input lines. client: a connected-or-connectable Telethon client."""
    phone = None
    try:
        await client.connect()
    except Exception as error:  # noqa: BLE001 - this failure must reach the app, not kill it
        emit({"event": "error", "message": _connect_reason(error)})
        return
    emit({"event": "ready"})
    try:
        async for raw in lines:
            raw = raw.strip()
            if not raw:
                continue
            try:
                message = json.loads(raw)
                cmd = message.get("cmd")
                if cmd == "status":
                    emit({"event": "status", "authorized": bool(await client.is_user_authorized())})
                elif cmd == "start":
                    phone = str(message.get("phone", "")).strip()
                    if await client.is_user_authorized():
                        emit({"event": "logged_in"})
                        continue
                    await client.send_code_request(phone)
                    emit({"event": "code_sent"})
                elif cmd == "code":
                    if not phone:
                        emit({"event": "error", "message": "Enter the phone number first."})
                        continue
                    try:
                        await client.sign_in(phone=phone, code=str(message.get("code", "")).strip())
                        emit({"event": "logged_in"})
                    except Exception as error:  # noqa: BLE001
                        if type(error).__name__ == "SessionPasswordNeededError":
                            emit({"event": "need_password"})
                        else:
                            raise
                elif cmd == "password":
                    await client.sign_in(password=str(message.get("password", "")))
                    emit({"event": "logged_in"})
                elif cmd == "cancel":
                    break
                else:
                    emit({"event": "error", "message": "Unknown request."})
            except Exception as error:  # noqa: BLE001
                emit({"event": "error", "message": _explain(error)})
    finally:
        try:
            await client.disconnect()
        except Exception:  # noqa: BLE001
            pass


async def _stdin_lines():
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            return
        yield line


def main(env):
    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    def fail(message):
        emit({"event": "error", "message": message})

    try:
        from telethon import TelegramClient  # lazy: tests inject a fake client instead
    except Exception as error:  # noqa: BLE001
        fail(f"Lume's bundled Telegram library did not load ({type(error).__name__}: {error}).")
        return

    api_id = str(env.get("NOD_TG_API_ID", "")).strip()
    api_hash = str(env.get("NOD_TG_API_HASH", "")).strip()
    session = str(env.get("NOD_TG_SESSION", "") or "nod-bridge")
    if not api_id.isdigit():
        fail("The Telegram app id is not a number. Check the api_id from my.telegram.org.")
        return
    if not api_hash:
        fail("The Telegram api_hash is missing. Save it in Settings > General > Telegram app.")
        return
    folder = os.path.dirname(session)
    if folder:
        try:
            os.makedirs(folder, exist_ok=True)
        except OSError as error:
            fail(f"The Telegram session folder cannot be written: {folder} ({error}).")
            return

    async def run():
        client = TelegramClient(session, int(api_id), api_hash)
        await serve(_stdin_lines(), emit, client)

    try:
        asyncio.run(run())
    except Exception as error:  # noqa: BLE001
        fail(_connect_reason(error))
