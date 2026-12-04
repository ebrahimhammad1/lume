#!/bin/sh
# The browser container used to run a plain Xvfb here. It now runs KasmVNC's X server on the
# same display, so the same Chromium the browser daemon launches is also the screen the
# KasmVNC viewer streams: damage-based updates, adaptive quality and a local cursor instead of
# a JPEG-per-frame screencast. Nothing else in the container changes.
#
# The daemon still calls this the way it called Xvfb, so the arguments keep their meaning:
#   Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp
# The display number is kept. The screen size comes from KASMVNC_GEOMETRY (1440x900 by
# default, the size the app shows and the viewport it emulates) rather than from the Xvfb
# -screen argument, because the viewer has to stream exactly the box the page is drawn in.
# The Xvfb-only switches are dropped: Xkasmvnc does not accept them.

# agent-browser starts a headed browser on a displayless host like this:
#   Xvfb -displayfd 14 -screen 0 1280x720x24 -nolisten tcp -auth /tmp/agent-browser-xauth-<id>
# It reads the display number the server writes to that file descriptor and hands the cookie file
# to Chromium. Both must reach Xkasmvnc, or Chromium starts with no display ("Missing X server or
# $DISPLAY"). An explicit ":N" argument, the older way this was called, still works.
display=""
displayfd=""
auth=""
previous=""
for argument in "$@"; do
  case "$previous" in
  -displayfd) displayfd="$argument" ;;
  -auth) auth="$argument" ;;
  esac
  case "$argument" in
  :[0-9]*) display="$argument" ;;
  esac
  previous="$argument"
done
if [ -z "$display" ] && [ -z "$displayfd" ]; then
  display=":99"
fi

geometry="${KASMVNC_GEOMETRY:-1440x900}"
width="$(printf '%s' "$geometry" | cut -dx -f1)"
height="$(printf '%s' "$geometry" | cut -dx -f2)"

# 6901 is the viewer port the app links to. Auth is left to the app, which is its only client.
# The interface is 0.0.0.0, not 127.0.0.1: Docker publishes the port to the container's own network
# address, so a listener on the container's loopback is never reached through the published port.
# The host side stays bound to 127.0.0.1 (desktop/runtime/index.mjs), so nothing new is exposed there.
exec /usr/bin/Xkasmvnc ${display:+"$display"} ${displayfd:+-displayfd "$displayfd"} ${auth:+-auth "$auth"} \
  -geometry "${width}x${height}" \
  -depth 24 \
  -httpd /usr/share/kasmvnc/www \
  -websocketPort 6901 \
  -interface 0.0.0.0 \
  -SecurityTypes None \
  -DisableBasicAuth \
  -AlwaysShared \
  -nolisten tcp
