---
"@convex-dev/aggregate": patch
---

Keep async updates draining when a single operation reads more than the batch
worker's reserve, such as a split of a large B-tree node, instead of rolling the
batch back and retrying forever. An operation too big for a batch of its own is
dead-lettered. (#311)
