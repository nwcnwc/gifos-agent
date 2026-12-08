#!/bin/bash
# camera-watchdog.sh <name>: restart gifos-camera@<name> when it is up but its health.json is stale or says ok:false.
# The camera writes health.json every 5 s while it runs; a process that hangs (alive, writing nothing) is what systemd
# cannot see by itself. Acts only on its own user unit. Knobs (environment): STALE_S (default 60), GRACE_S (default
# 180: a fresh start gets this long to join).
set -u
N=${1:?usage: camera-watchdog.sh <name>}
U="gifos-camera@$N.service"
H="$HOME/.local/state/gifos-camera/$N/health.json"   # the unit's --state, named in full there
STALE=${STALE_S:-60}
GRACE=${GRACE_S:-180}
systemctl --user is-active --quiet "$U" || exit 0     # a dead process: systemd's Restart= brings it back
ts=$(systemctl --user show "$U" -p ActiveEnterTimestampMonotonic --value)
now=$(awk '{printf "%d", $1 * 1000000}' /proc/uptime)
up=$(( (now - ${ts:-0}) / 1000000 ))
[ "$up" -lt "$GRACE" ] && exit 0
age=999999
[ -f "$H" ] && age=$(( $(date +%s) - $(stat -c %Y "$H") ))
if [ "$age" -gt "$STALE" ]; then
  echo "$U watchdog: health.json is ${age}s old (up ${up}s): restarting"
  systemctl --user restart "$U"
  exit 0
fi
if grep -q '"ok":false' "$H" 2>/dev/null; then
  echo "$U watchdog: health.json says not ok (up ${up}s): restarting"
  systemctl --user restart "$U"
fi
