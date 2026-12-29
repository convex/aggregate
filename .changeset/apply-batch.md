---
"@convex-dev/aggregate": minor
---

Add `applyBatch` to `TableAggregate` and `DirectAggregate`, which applies
several writes in the current transaction with a single call into the component.
(#323)
