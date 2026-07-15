#!/usr/bin/env bash
# Restart the Claude Code Organizer with a clean, non-nested environment so every
# tile boots as a real top-level `claude` CLI session (one that writes its own
# ~/.claude/projects transcript — the thing billing keys off).
#
# This is safe to run from ANYWHERE — including from inside a wall tile or a
# Claude Code session. Those shells are CHILDREN of the server, so the moment we
# kill the server they get a SIGHUP and die. To survive that, we hand the actual
# kill + wait-for-port + relaunch to a DETACHED helper (nohup + disown) that
# ignores the hangup and lives long enough to rebind the freed port.

cd "$(dirname "$0")" || exit 1
DIR="$(pwd)"
PORT="${CCO_PORT:-4317}"

echo "Scheduling a clean restart on port ${PORT} (detached — survives this shell)…"

nohup bash -c '
  DIR="'"$DIR"'"; PORT="'"$PORT"'"
  # Stop whatever currently holds the port.
  for pid in $(lsof -ti "tcp:${PORT}" 2>/dev/null); do kill "$pid" 2>/dev/null; done
  # Wait (up to ~6s) for the port to actually free before rebinding, so we never
  # race into EADDRINUSE against a server that is still shutting down.
  for _ in $(seq 1 30); do
    lsof -ti "tcp:${PORT}" >/dev/null 2>&1 || break
    sleep 0.2
  done
  cd "$DIR" || exit 1
  # Strip Claude Code nesting markers so the new parent is clean.
  exec env -u CLAUDECODE -u CLAUDE_CODE_CHILD_SESSION -u CLAUDE_CODE_ENTRYPOINT \
           -u CLAUDE_CODE_EXECPATH -u CLAUDE_CODE_SESSION_ID \
           node server.js
' >> /tmp/cco.log 2>&1 &

disown 2>/dev/null

echo "Restart scheduled. The wall (and this session, if it lives in a tile) will drop"
echo "for a second, then the server returns on http://localhost:${PORT}"
echo "   log: tail -f /tmp/cco.log"
