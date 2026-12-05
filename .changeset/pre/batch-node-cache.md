---
"@convex-dev/aggregate": patch
---

Keep B-tree nodes in memory while the batch worker applies a batch of async
writes, and write each changed node once at the end of the batch, so consecutive
writes to the same tree stop re-reading and rewriting its root and internal
nodes. (#306, #307)
