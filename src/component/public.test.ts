import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TestConvex } from "convex-test";
import type schema from "./schema.js";
import { api } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function treeNames(t: TestConvex<typeof schema>) {
  return await t.run(async (ctx) =>
    (await ctx.db.query("btree").collect()).map((tree) => ({
      namespace: tree.namespace,
      name: tree.name,
    })),
  );
}

describe("name", () => {
  test("is stored on trees created by writes", async () => {
    const t = initConvexTest();
    await t.mutation(api.public.insert, {
      key: 1,
      value: "a",
      namespace: "x",
      name: "scores",
    });
    await t.mutation(api.public.insert, { key: 2, value: "b", namespace: "y" });
    expect(await treeNames(t)).toEqual([
      { namespace: "x", name: "scores" },
      { namespace: "y", name: undefined },
    ]);
  });

  test("is stored on trees created by queued writes", async () => {
    const t = initConvexTest();
    await t.mutation(api.public.enqueue, {
      operation: {
        type: "insert",
        key: 1,
        value: "a",
        namespace: "x",
        name: "scores",
      },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await treeNames(t)).toEqual([{ namespace: "x", name: "scores" }]);
  });

  test("scopes clear to its aggregate", async () => {
    const t = initConvexTest();
    await t.mutation(api.public.insert, { key: 1, value: "a", name: "scores" });
    await t.mutation(api.public.insert, { key: 1, value: "a" });
    await t.mutation(api.public.clear, { name: "scores" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      await t.query(api.btree.aggregateBetween, { name: "scores" }),
    ).toEqual({ count: 0, sum: 0 });
    expect(await t.query(api.btree.aggregateBetween, {})).toEqual({
      count: 1,
      sum: 0,
    });
  });
});

describe("applyBatch", () => {
  test("applies operations in order, across namespaces", async () => {
    const t = initConvexTest();
    await t.mutation(api.public.applyBatch, {
      operations: [
        { type: "insert", key: 1, value: "a", summand: 1 },
        { type: "insert", key: 2, value: "b", summand: 2, namespace: "x" },
        { type: "replace", currentKey: 1, newKey: 3, value: "a", summand: 5 },
        { type: "deleteIfExists", key: 1 },
        {
          type: "replaceOrInsert",
          currentKey: 1,
          newKey: 4,
          value: "c",
          summand: 7,
        },
      ],
    });
    expect(await t.query(api.btree.aggregateBetween, {})).toEqual({
      count: 2,
      sum: 12,
    });
    expect(
      await t.query(api.btree.aggregateBetween, { namespace: "x" }),
    ).toEqual({ count: 1, sum: 2 });
  });

  test("keeps the tree valid while nodes split and merge", async () => {
    const t = initConvexTest();
    const keys = Array.from({ length: 200 }, (_, key) => key);
    await t.mutation(api.public.applyBatch, {
      operations: keys.map((key) => ({
        type: "insert" as const,
        key,
        value: "a",
        summand: key,
      })),
    });
    await t.query(api.btree.validate, {});
    await t.mutation(api.public.applyBatch, {
      operations: keys
        .slice(10)
        .map((key) => ({ type: "delete" as const, key })),
    });
    await t.query(api.btree.validate, {});
    expect(await t.query(api.btree.aggregateBetween, {})).toEqual({
      count: 10,
      sum: 45,
    });
  });

  test("applies nothing when an operation fails", async () => {
    const t = initConvexTest();
    await expect(
      t.mutation(api.public.applyBatch, {
        operations: [
          { type: "insert", key: 1, value: "a" },
          { type: "delete", key: 2 },
        ],
      }),
    ).rejects.toThrow("DELETE_MISSING_KEY");
    expect(await treeNames(t)).toEqual([]);
  });

  test("throws while there are queued writes", async () => {
    const t = initConvexTest();
    const operations = [{ type: "insert" as const, key: 1, value: "a" }];
    await t.mutation(api.public.enqueueBatch, { operations });
    await expect(
      t.mutation(api.public.applyBatch, { operations }),
    ).rejects.toThrow("PENDING_OPERATIONS");
  });
});
