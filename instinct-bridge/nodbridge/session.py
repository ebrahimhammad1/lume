"""Where the Telegram session lives, and how a finished login reaches the bridge.

The bridge keeps its session file open for the whole run, and on Windows that file cannot be
replaced while it is open. That is why a login helper sharing the bridge's file could block
and die a few seconds in, and why no login ever stuck. So the helper writes its own file
beside it, and the bridge takes the finished login over at its next start - the only moment
nothing holds the real file.
"""
import os


def login_path(session):
    """The file the login helper uses: its own, so it never fights the running bridge."""
    if not session or not os.path.isabs(session):
        return session
    return session + ".login"


def promote(session):
    """Move a finished login into the bridge's place. True when it moved."""
    if not session or not os.path.isabs(session):
        return False
    source = login_path(session) + ".session"
    if not os.path.exists(source):
        return False
    try:
        # Atomic, and it refuses rather than damages anything while the bridge holds the file.
        os.replace(source, session + ".session")
    except OSError:
        return False
    return True
