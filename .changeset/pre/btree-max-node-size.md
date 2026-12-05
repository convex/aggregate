---
"@convex-dev/aggregate": patch
---

Read a tree's node size once per write instead of looking up the tree again at
every level of the B-tree, which speeds up inserts and deletes. (#305)
