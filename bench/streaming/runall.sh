#!/bin/sh
# Full measurement matrix, one browser after the other.
cd "$(dirname "$0")"
for b in ${BROWSERS:-chrome webkit}; do
  node run.mjs $b play.html "test=play&files=t02,betty02&reps=2&dur=25"
  node run.mjs $b play.html "test=play&net=slow&files=t02&reps=2&dur=20"
  node run.mjs $b play.html "test=seek&files=t02,betty02&reps=2"
  node run.mjs $b play.html "test=seek&index=0&modes=stream-webcodecs,stream-wasm&files=t02,betty02&reps=2"
  node run.mjs $b play.html "test=seek&net=slow&files=t02&reps=2"
  node run.mjs $b play.html "test=gapless&files=x&reps=2&dur=26"
  node run.mjs $b play.html "test=pair&files=x&reps=2"
  node run.mjs $b play.html "test=play&files=t02&reps=1&dur=120"
done
echo ALLDONE
