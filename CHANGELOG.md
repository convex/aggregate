# Changelog

## 0.4.2

### Patch Changes

- Register the nested batch worker in the `/test` helper, so async writes work
  under `convex-test`.

## 0.4.1

### Patch Changes

- Keep B-tree nodes in memory while the batch worker applies a batch of async
  writes, and write each changed node once at the end of the batch, so
  consecutive writes to the same tree stop re-reading and rewriting its root and
  internal nodes. ([#306](https://github.com/convex/aggregate/issues/306),
  [#307](https://github.com/convex/aggregate/issues/307))

- Read a tree's node size once per write instead of looking up the tree again at
  every level of the B-tree, which speeds up inserts and deletes.
  ([#305](https://github.com/convex/aggregate/issues/305))

## 0.4.0

### Minor Changes

- Allow multiple aggregates to share one component, by passing the `name` option
  to `TableAggregate` and `DirectAggregate`.

  Each aggregate in a component should have a unique name. Defining two
  aggregates with the same name will make them share the same data.

  `name` is undefined for existing aggregates from before this version. To
  upgrade, pass `name: undefined` to your existing aggregates. Omitting `name`
  is deprecated and will not be supported in a future release.

  To migrate an existing unnamed aggregate into a named aggregate, backfill the
  named aggregate from your table as in "Attach Aggregate to an existing table"
  in the README, then clear the old one with `clearAll` or remove its component.

  `paginateNamespaces` cursors from earlier versions can't be reused because the
  cursor format changes; restart the pagination from the beginning.

  0.4.0 uses a new index, `by_name_namespace`. If you have a large number of
  namespaces, you can backfill the new index asynchronously to avoid blocking
  code push by first deploying 0.3.5 of the aggregate. This stages the index and
  builds it in the background. To check its progress, open your deployment's
  dashboard, go to **Data**, select the aggregate component (e.g. `aggregate`),
  open the `btree` table, and choose **Indexes** from the **⋮** menu. Once it
  shows **Backfill completed**, deploy 0.4.0. If you deploy 0.4.0 before the
  index is ready, the deploy will wait until the index finishes building.

## 0.3.5

### Patch Changes

- Stage the index that 0.4.0 uses to look up trees by name, so it can backfill
  before you upgrade. ([#292](https://github.com/convex/aggregate/issues/292))

- Use Convex's built-in pagination for `deadLetter.list`
  ([#279](https://github.com/convex/aggregate/issues/279)). Existing saved
  cursors cannot be reused because the cursor format changes, and callers must
  observe Convex's one-pagination-per-query limit when calling this function
  from a query. ([#288](https://github.com/convex/aggregate/issues/288))

## 0.3.4

- Add experimental configuration options for configuring the Aggregate's batch
  worker: `WORKER_IDLE_COOLDOWN_MS`, `WORKER_POLL_INTERVAL_MS`, and
  `WORKER_SCHEDULE_PING`.

## 0.3.3

- Bump `convex-helpers` to 0.1.128, which isn’t affected by
  [GHSA-g5c8-w9fp-h5vm](https://github.com/convex/convex-helpers/security/advisories/GHSA-g5c8-w9fp-h5vm).
  This only keeps security scanners from flagging a vulnerable dependency;
  `@convex-dev/aggregate` itself is _not_ affected.

## 0.3.2

- Updates the /test entrypoint for compatibility with convex-test's new
  `defineTestApp` capability.
- Optimization: only pings the batch worker on the first enqueue in a
  transaction

## 0.3.1

- Bump `@convex-dev/batch-worker` to 0.3.3, which includes fixes to reduce
  internal Batch Worker OCC errors.

## 0.3.0

- Add a new queued mode to the Aggregate component that improves performance
  under highly concurrent workloads and provides eventual consistency instead of
  full transactionality.
  - Queued writes: pass `{ async: true }` into aggregate writes to enqueue the
    update instead of applying it in the same transaction. This prevents
    concurrent writers from contending on shared B-tree nodes.
  - Stale reads: pass `{ stale: true }` option into aggregate reads, which reads
    from a stale snapshot without causing OCC conflicts in mutations.
  - Queued and non-queued modes cannot be mixed: a non-stale read or non-async
    write throws when there are queued writes.
  - Use `enqueueBatch` to enqueue several operations with a single call into the
    component.

## 0.2.2

- Update ctx types for convex@1.41+

## 0.2.1

- Allow passing { bounds: { eq: key }}, supporting non-array keys for counts
  when a key is used more than once.
- Asserts that offset is an integer

## 0.2.0

- Adds /test and /\_generated/component.js entrypoints
- Drops commonjs support
- Improves source mapping for generated files
- Changes to a statically generated component API

## 0.1.25

- Add batch API for "sum"

## 0.1.24

- Adds batch APIs for "at" and "count"

## 0.1.23

- Fix inclusive bounds on complex IDs

## 0.1.22

- Fixes `clearAll` and general pagination handling of undefined namespaces
