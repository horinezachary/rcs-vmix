# vMix module

A Rack Control Surface module for vMix; see README.md. Built like the other module repos
(rcs-EventMaster, rcs-PixelHue): SDK linked from a rack-control-surface checkout, signed releases on every
merge to master (the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real vMix computers

vMix on a show is live equipment. Reading from it is fine (XML, TALLY, SUBSCRIBE). **Ask Zac before sending
any function to a real vMix** (PreviewInput, Cut, Fade, FadeToBlack, overlays, Start/Stop recording or
streaming, mutes, or any other `FUNCTION` or `?Function=`). Develop against the simulator (`src/sim`,
`npm run sim`).

vMix is the source of truth: config and state hold only the module's own settings; start, restore and
reconnect only read; commands go out only on an operator action with Allow controls on.
