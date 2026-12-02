"""python -m nodbridge login-json -> Telegram login driven by another program (Lume's settings).

One JSON object per line on stdin, one per line on stdout. Nothing is ever read from a
terminal, so the desktop app can show the phone, code and 2FA steps itself.

  in:  {"cmd":"status"} {"cmd":"start","phone":"+20..."} {"cmd":"code","code":"12345"}
       {"cmd":"password","password":"..."} {"cmd":"cancel"}
  out: {"event":"status","authorized":true|false} {"event":"code_sent"} {"event":"need_password"}
       {"event":"logged_in"} {"event":"error","message":"..."}

The session is written to the same file the bridge reads, so a finished login is all the
bridge needs. Telegram secrets are never echoed back."""
import asyncio
import json
import sys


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


async def serve(lines, emit, client):
    """lines: async iterator of input lines. client: a connected-or-connectable Telethon client."""
    phone = None
    await client.connect()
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
        await client.disconnect()


async def _stdin_lines():
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            return
        yield line


def main(env):
    from telethon import TelegramClient  # lazy: tests inject a fake client instead

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    async def run():
        client = TelegramClient(env.get("NOD_TG_SESSION", "nod-bridge"),
                                int(env["NOD_TG_API_ID"]), env["NOD_TG_API_HASH"])
        await serve(_stdin_lines(), emit, client)

    asyncio.run(run())
