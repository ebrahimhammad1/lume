"""python -m nodbridge login-json -> Telegram login driven by another program (Lume's settings).

One JSON object per line on stdin, one per line on stdout. Nothing is ever read from a
terminal, so the desktop app can show the phone, code and 2FA steps itself.

  in:  {"cmd":"status"} {"cmd":"start","phone":"+20..."} {"cmd":"code","code":"12345"}
       {"cmd":"password","password":"..."} {"cmd":"cancel"}
  out: {"event":"ready"} {"event":"status","authorized":true|false} {"event":"code_sent"}
       {"event":"need_password"} {"event":"logged_in"} {"event":"error","message":"..."}

"ready" is sent once this helper has connected to Telegram. It is not an answer to a step: it
is what tells the app that a later silence belongs to the login and not to the connection.
"waiting" carries the seconds Telegram demanded, and the helper then sleeps that long and
carries on with the same request instead of retrying into a longer wait.

The login keeps its own session file beside the bridge's (<session>.login), because the bridge
holds the real file open for the whole run and Windows will not let it be replaced. A finished
login is moved into the bridge's place here, or by the bridge at its next start. Telegram
secrets are never echoed back.

Everything that can fail before the first command - a bad api_id, a session folder that cannot
be written, Telegram unreachable, the client not constructible - is reported as an error event.
An exception escaping this file kills the process, and the app can then only say "the login
stopped" with no reason at all, which is what used to happen.
"""
import asyncio
import json
import os
import shutil
import sys

from .session import login_path, promote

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
# Telegram's wait is slept through, never retried into a longer one.
FLOOD_ONE_WAIT = 900
FLOOD_ATTEMPTS = 3


def _flood_seconds(error):
    """The wait Telegram asked for, or None when this is not a flood error."""
    if type(error).__name__ != "FloodWaitError":
        return None
    try:
        return max(0, int(getattr(error, "seconds", 0) or 0))
    except (TypeError, ValueError):
        return 0


async def _settle_flood(error, emit):
    """Sleep the seconds Telegram demanded. True when the caller should try again."""
    seconds = _flood_seconds(error)
    if seconds is None or seconds > FLOOD_ONE_WAIT:
        return False
    emit({"event": "waiting", "seconds": seconds})
    await asyncio.sleep(seconds + 2)
    return True


async def _retry_flood(call, emit):
    """Run one Telegram request, sleeping through a flood wait instead of failing on it."""
    for attempt in range(FLOOD_ATTEMPTS):
        try:
            return await call()
        except Exception as error:  # noqa: BLE001
            if attempt == FLOOD_ATTEMPTS - 1 or not await _settle_flood(error, emit):
                raise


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
        return (
            f"Telegram is rate-limiting this account: it requires a wait of {seconds} seconds "
            "before the next request. Nothing is wrong with the number or the code."
        )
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


async def serve(lines, emit, client, session=None):
    """lines: async iterator of input lines. client: a connected-or-connectable Telethon client."""
    phone = None

    def logged_in():
        # The helper's own session file becomes the bridge's at its next start.
        if session:
            promote(session)
        emit({"event": "logged_in"})

    failed = None
    for _ in range(FLOOD_ATTEMPTS):
        try:
            await client.connect()
            failed = None
            break
        except Exception as error:  # noqa: BLE001 - this failure must reach the app, not kill it
            failed = error
            if not await _settle_flood(error, emit):
                break
    if failed is not None:
        emit({"event": "error", "message": _connect_reason(failed)})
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
                        logged_in()
                        continue
                    await _retry_flood(lambda: client.send_code_request(phone), emit)
                    emit({"event": "code_sent"})
                elif cmd == "code":
                    if not phone:
                        emit({"event": "error", "message": "Enter the phone number first."})
                        continue
                    try:
                        await _retry_flood(
                            lambda: client.sign_in(
                                phone=phone, code=str(message.get("code", "")).strip()
                            ),
                            emit,
                        )
                        logged_in()
                    except Exception as error:  # noqa: BLE001
                        if type(error).__name__ == "SessionPasswordNeededError":
                            emit({"event": "need_password"})
                        else:
                            raise
                elif cmd == "password":
                    await _retry_flood(
                        lambda: client.sign_in(password=str(message.get("password", ""))), emit
                    )
                    logged_in()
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


def _copy_for_status(session):
    """A private copy of the bridge's session, so asking "logged in?" never opens the file the
    running bridge holds."""
    source = session + ".session"
    if not os.path.exists(source):
        return None
    target = f"{session}.status-{os.getpid()}"
    try:
        shutil.copyfile(source, target + ".session")
    except OSError:
        return None
    return target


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
    helper = login_path(session)
    chosen = helper
    copy = None
    if not os.path.exists(helper + ".session"):
        # Nothing logged in yet from this helper: answer "logged in?" from a private copy of
        # the bridge's session, because the running bridge holds the real file.
        copy = _copy_for_status(session) if helper != session else None
        chosen = copy or session
    folder = os.path.dirname(chosen)
    if folder:
        try:
            os.makedirs(folder, exist_ok=True)
        except OSError as error:
            fail(f"The Telegram session folder cannot be written: {folder} ({error}).")
            return

    async def run():
        client = TelegramClient(chosen, int(api_id), api_hash)
        try:
            await serve(_stdin_lines(), emit, client, session=session)
        finally:
            if copy:
                for suffix in (".session", ".session-journal"):
                    try:
                        os.remove(copy + suffix)
                    except OSError:
                        pass

    try:
        asyncio.run(run())
    except Exception as error:  # noqa: BLE001
        fail(_connect_reason(error))
