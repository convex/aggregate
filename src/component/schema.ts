import { defineSchema, defineTable } from "convex/server";
import { type Value as ConvexValue, type Infer, v } from "convex/values";

const item = v.object({
  // key, usually an index key.
  k: v.any(),
  // value, usually an id.
  v: v.any(),
  // summand, to be aggregated by summing.
  s: v.number(),
});

export type Item = {
  k: ConvexValue;
  v: ConvexValue;
  s: number;
};

export const itemValidator = v.object({
  k: v.any(),
  v: v.any(),
  s: v.number(),
});

export const aggregate = v.object({
  count: v.number(),
  sum: v.number(),
});

export type Aggregate = Infer<typeof aggregate>;

export const vOperation = v.union(
  v.object({
    type: v.literal("insert"),
    key: v.any(),
    value: v.any(),
    summand: v.optional(v.number()),
    namespace: v.optional(v.any()),
    name: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("delete"),
    key: v.any(),
    namespace: v.optional(v.any()),
    name: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("replace"),
    currentKey: v.any(),
    newKey: v.any(),
    value: v.any(),
    summand: v.optional(v.number()),
    namespace: v.optional(v.any()),
    newNamespace: v.optional(v.any()),
    name: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("deleteIfExists"),
    key: v.any(),
    namespace: v.optional(v.any()),
    name: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("replaceOrInsert"),
    currentKey: v.any(),
    newKey: v.any(),
    value: v.any(),
    summand: v.optional(v.number()),
    namespace: v.optional(v.any()),
    newNamespace: v.optional(v.any()),
    name: v.optional(v.string()),
  }),
);

export type Operation = Infer<typeof vOperation>;

export default defineSchema({
  // One per (name, namespace). Trees with no name belong to the unnamed
  // aggregate.
  btree: defineTable({
    root: v.id("btreeNode"),
    name: v.optional(v.string()),
    namespace: v.optional(v.any()),
    maxNodeSize: v.number(),
  }).index("by_name_namespace", ["name", "namespace"]),
  btreeNode: defineTable({
    items: v.array(item),
    subtrees: v.array(v.id("btreeNode")),
    aggregate: v.optional(aggregate),
  }),
  pendingOperations: defineTable({
    commitTs: v.commitTs(),
    operations: v.array(vOperation),
    // A cycle ran out of room on the operation at this index, so the next one
    // stops before it unless it's the cycle's first operation.
    stopBefore: v.optional(v.number()),
  }).index("by_commitTs", ["commitTs"]),
  deadLetterOperations: defineTable({
    commitTs: v.int64(),
    operation: vOperation,
    error: v.string(),
  }).index("by_commitTs", ["commitTs"]),
});
