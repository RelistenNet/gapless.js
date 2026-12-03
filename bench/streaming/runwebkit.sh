#!/bin/sh
# Reduced, bounded WebKit matrix (each command hard-limited).
cd "$(dirname "$0")"
export TRIAL_TIMEOUT=90000
r() { timeout "$1" node run.mjs webkit play.html "$2" 2>&1 | grep -v 404 | cut -c1-200; echo "== exit $? : $2"; pkill -f ms-playwright/webkit 2>/dev/null; }
r 300 "test=play&files=t02,betty02&reps=1&dur=20"
r 200 "test=seek&files=t02,betty02&reps=1"
r 150 "test=seek&index=0&modes=stream-webcodecs,stream-wasm&files=t02&reps=2"
r 150 "test=gapless&files=x&reps=1&dur=26"
r 150 "test=pair&files=x&reps=1"
r 150 "test=play&net=slow&files=t02&reps=1&dur=15"
echo ALLDONE
