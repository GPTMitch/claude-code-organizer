#!/usr/bin/env bash
# Try the agency layer WITHOUT disturbing the wall you're already using.
#
# Runs on port 4318, so the Organizer on 4317 — and any session you have open in
# it — is untouched. Stop it with: ./try-agency.sh stop
set -uo pipefail

PORT="${CCO_PORT:-4318}"
B="http://127.0.0.1:$PORT"
HOME_DIR="${MILO_HOME:-$HOME/.milo}"
DIR="$(cd "$(dirname "$0")" && pwd)"
LOG="$HOME_DIR/organizer-$PORT.log"
CURL=/usr/bin/curl

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }

running() { lsof -ti "tcp:$PORT" >/dev/null 2>&1; }

start() {
  if running; then note "already running on $PORT (pid $(lsof -ti tcp:$PORT | head -1))"; else
    mkdir -p "$HOME_DIR"
    # Every fd is redirected before backgrounding. If the child inherits this
    # script's stdout, whatever called the script waits on it forever — the
    # server is up but the command never returns.
    ( cd "$DIR" && exec nohup env CCO_PORT="$PORT" MILO_HOME="$HOME_DIR" \
        node server.js >"$LOG" 2>&1 </dev/null ) &
    disown 2>/dev/null || true
    for _ in $(seq 1 40); do running && break; sleep 0.25; done
    running || { note "failed to start — see $LOG"; exit 1; }
    note "started on $PORT (pid $(lsof -ti tcp:$PORT | head -1)), log: $LOG"
  fi
}

seed() {
  $CURL -s -X POST "$B/agents" -H 'content-type: application/json' -d '{
    "slug":"dispatcher","name":"Dispatcher","role":"Turns a goal into tasks and assembles the results",
    "cli":"claude","model":"claude-opus-5","capabilities":["bus"]}' >/dev/null
  $CURL -s -X POST "$B/agents" -H 'content-type: application/json' -d '{
    "slug":"scout","name":"Scout","role":"Research and browsing worker",
    "cli":"claude","model":"claude-sonnet-5","capabilities":["bus","browser","email:read","email:write"]}' >/dev/null
  # email:write only lets Scout *ask*. Sending still stops for approval — the
  # capability decides what an agent may attempt, the classifier decides what
  # needs your click.
  note "registered: dispatcher (opus-5), scout (sonnet-5)"
}

case "${1:-start}" in
  stop)
    # Ask the server to shut down properly: it closes agent Chromes so a login
    # you performed by hand is flushed to disk rather than lost.
    if running; then
      kill -TERM "$(lsof -ti tcp:$PORT | head -1)"
      # WAIT for the port to actually free. Shutdown now closes agent browsers
      # first, so it takes a few seconds — and a `stop` that returns early means
      # the next `start` sees the old process still listening, says "already
      # running", and quietly serves stale code. That cost a confusing 404.
      for _ in $(seq 1 40); do running || break; sleep 0.25; done
      running && kill -9 "$(lsof -ti tcp:$PORT | head -1)" 2>/dev/null
    fi
    pkill -f "user-data-dir=.*\.milo/agents" 2>/dev/null
    running && note "still up on $PORT" || note "stopped."
    ;;

  status)
    running && note "up on $PORT" || note "not running"
    note "agents:    $($CURL -s "$B/agents"    2>/dev/null | grep -o '"slug"' | wc -l | tr -d ' ')"
    note "pending:   $($CURL -s "$B/approvals" 2>/dev/null | grep -o '"id"'   | wc -l | tr -d ' ')"
    ;;

  demo-approval)
    # Fires a write action. It BLOCKS until you approve or deny in the UI —
    # that is the whole point, so this command will sit there until you decide.
    start; seed
    say "Open $B/agency.html — a request should be waiting on you."
    note "This command stays blocked until you click Approve or Deny."
    $CURL -s -X POST "$B/broker/request" -H 'content-type: application/json' -d '{
      "agent":"scout","action":"email.send",
      "detail":{"to":"sarah@example.com","subject":"Following up",
                "body":"Hi Sarah, checking in about the property on Beaver Dam Rd."}}'
    echo
    ;;

  demo-browser)
    start; seed
    say "Opening a page in Scout's own Chrome (separate from your personal one)"
    $CURL -s -X POST "$B/browser/open" -H 'content-type: application/json' \
      -d '{"agent":"scout","url":"https://example.com"}'; echo
    note "Navigation is a READ, so it ran without asking."
    say "Now an interaction — this needs your approval the first time on a site"
    note "Open $B/agency.html and approve it; this will block until you do."
    $CURL -s -X POST "$B/browser/snapshot" -H 'content-type: application/json' -d '{"agent":"scout"}' \
      | python3 -c 'import sys,json;d=json.load(sys.stdin);print("  page:",d["title"]);[print("  ",e["ref"],e["label"]) for e in d["elements"]]' 2>/dev/null
    $CURL -s -X POST "$B/browser/click" -H 'content-type: application/json' -d '{"agent":"scout","ref":"e1"}'; echo
    ;;

  *)
    start; seed
    say "Agency is up."
    note "Dashboard:  $B/agency.html"
    note "The wall:   $B  (separate from your existing one on 4317)"
    say "Try these"
    note "./try-agency.sh demo-approval   an agent asks to send an email, and waits for you"
    note "./try-agency.sh demo-browser    an agent opens a page in its own Chrome"
    note "./try-agency.sh stop            shut down cleanly"
    ;;
esac
