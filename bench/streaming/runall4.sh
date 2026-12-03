#!/bin/sh
# Muted from here on (zero gain before the destination; Chrome also --mute-audio).
# Sanity: muted vs unmuted, then the hidden-tab run and the anomaly page.
cd "$(dirname "$0")"
export TRIAL_TIMEOUT=200000
r() { b=$1; lim=$2; page=$3; q=$4
  echo "== $b $page $q hide=${HIDE:-0} sound=${SOUND:-0} (limit ${lim}s) $(date +%T)"
  timeout "$lim" node run.mjs "$b" "$page" "$q" 2>&1 | grep -E "PAGEERROR|ERR |Error" | head -5
  echo "== exit $? $(date +%T)"
  pkill -f ms-playwright/webkit 2>/dev/null
}
for b in chrome webkit; do
  r $b 150 play.html "test=play&files=t02&reps=1&dur=15&modes=stream-webcodecs,current"
  (SOUND=1 r $b 150 play.html "test=play&files=t02&reps=1&dur=15&modes=stream-webcodecs,current&sound=1")
done
export HIDE=1
r chrome 200 play.html "test=play&files=t02&reps=1&dur=60&modes=stream-webcodecs,stream-wasm"
unset HIDE
r chrome 260 anomaly.html "test=play&files=t02&reps=1&dur=90&modes=stream-webcodecs,current"
echo ALLDONE
