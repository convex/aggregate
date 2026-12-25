---
"@convex-dev/aggregate": patch
---

Add the experimental `WORKER_BATCH_MAX_OPERATIONS` setting to cap how many
operations the batch worker applies per batch. It defaults to 1,024, and any
value that isn't a positive integer falls back to that default. (#309)
