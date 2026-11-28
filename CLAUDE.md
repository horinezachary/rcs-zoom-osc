# ZoomOSC module

A Rack Control Surface module; see README.md. Built like the other module repos (rcs-pixera, rcs-ptz): SDK
linked from a rack-control-surface checkout, signed releases on every merge to master (the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real meetings

A Zoom meeting run through ZoomOSC or ZoomISO is live show equipment, with real people in it. Reading from the
app is fine. **Ask Zac before sending any command to a real ZoomOSC or ZoomISO** (mute, unMute, videoOn/Off,
spot, addSpot, unSpot, lowerHand, lowerAllHands, clearSpot, allExcept/all mute, outputISO, or any other
`/zoom/...` that isn't ping, subscribe, list, getSpotOrder, getOutputRouting or getEngineState). Develop
against the simulator (`src/sim`, `npm run sim`).

Zoom is the source of truth: config and state hold only the module's own settings; start, restore and
reconnect only read; commands go out only on an operator action with Allow controls on. Participant names stay
out of logs, config and state (favourites are the exception: names the operator chose).
