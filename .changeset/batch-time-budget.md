---
"@convex-dev/aggregate": patch
---

Stop an async batch early once it has run for 750 ms, so a batch heavy enough to
pass the 1 s mutation limit is split across cycles instead of rolling back and
retrying forever. (#310)
