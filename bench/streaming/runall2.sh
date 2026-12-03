#!/bin/sh
# Integrated (Queue playbackMethod 'STREAMING') matrix; every command hard-limited.
cd "$(dirname "$0")"
export TRIAL_TIMEOUT=120000
r() { # browser, limit seconds, query, [env]
  b=$1; lim=$2; q=$3
  echo "== $b $q (limit ${lim}s) $(date +%T)"
  timeout "$lim" node run.mjs "$b" play.html "$q" 2>&1 | grep -E "PAGEERROR|ERR |Error" | head -5
  echo "== exit $? $(date +%T)"
  pkill -f ms-playwright/webkit 2>/dev/null; pkill -f "Google Chrome for Testing" 2>/dev/null
}
for b in ${BROWSERS:-chrome webkit}; do
  r $b 420 "test=play&files=t02,betty02&reps=2&dur=20"
  r $b 150 "test=play&net=slow&files=t02&reps=1&dur=20"
  r $b 300 "test=seek&files=t02,betty02&reps=2"
  r $b 150 "test=seek&net=slow&files=t02&reps=1"
  r $b 150 "test=gapless&files=x&reps=1&dur=26"
  r $b 120 "test=pair&files=x&reps=1"
  r $b 150 "test=clips&files=x&reps=1&dur=16"
  r $b 120 "test=clips&files=x&reps=1&dur=16&crossfade=2&modes=stream-webcodecs,current"
  r $b 330 "test=play&files=t02&reps=1&dur=120&modes=stream-webcodecs,current"
  r $b 90 "test=play&files=t02&reps=1&dur=20&ctxRate=44100&modes=stream-webcodecs,stream-wasm"
done
echo ALLDONE
