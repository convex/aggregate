---
"@convex-dev/aggregate": patch
---

Keep B-tree nodes in memory while the batch worker applies a batch of async
writes, so consecutive writes to the same tree stop re-reading its root and
internal nodes from the database. (#306)
