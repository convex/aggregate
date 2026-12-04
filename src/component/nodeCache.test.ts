import { describe, expect, test } from "vitest";
import type { DatabaseWriter } from "./_generated/server.js";
import { NodeCachingDatabaseWriter } from "./nodeCache.js";
import { initConvexTest } from "./setup.test.js";

function countingGets(db: DatabaseWriter) {
  const counter = { gets: 0 };
  const counted = new Proxy(db, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === "get") {
        return (...args: unknown[]) => {
          counter.gets++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { counted, counter };
}

const emptyNode = {
  items: [],
  subtrees: [],
  aggregate: { count: 0, sum: 0 },
};

describe("NodeCachingDatabaseWriter", () => {
  test("reads a node from the database once", async () => {
    const t = initConvexTest();
    await t.run(async (ctx) => {
      const id = await ctx.db.insert("btreeNode", emptyNode);
      const { counted, counter } = countingGets(ctx.db);
      const db = new NodeCachingDatabaseWriter(counted);
      const first = await db.get("btreeNode", id);
      const second = await db.get("btreeNode", id);
      expect(second).toEqual(first);
      expect(counter.gets).toBe(1);
    });
  });

  test("a patch leaves earlier reads of the node unchanged", async () => {
    const t = initConvexTest();
    await t.run(async (ctx) => {
      const id = await ctx.db.insert("btreeNode", emptyNode);
      const db = new NodeCachingDatabaseWriter(ctx.db);
      const before = (await db.get("btreeNode", id))!;
      const item = { k: 1, v: "a", s: 2 };
      await db.patch("btreeNode", id, {
        items: [item],
        aggregate: undefined,
      });
      const after = (await db.get("btreeNode", id))!;
      expect(after).toEqual(await ctx.db.get("btreeNode", id));
      expect(after.items).toEqual([item]);
      expect("aggregate" in after).toBe(false);
      expect(before.items).toEqual([]);
    });
  });

  test("a delete makes later reads return null", async () => {
    const t = initConvexTest();
    await t.run(async (ctx) => {
      const id = await ctx.db.insert("btreeNode", emptyNode);
      const db = new NodeCachingDatabaseWriter(ctx.db);
      await db.get("btreeNode", id);
      await db.delete("btreeNode", id);
      expect(await db.get("btreeNode", id)).toBeNull();
      expect(await ctx.db.get("btreeNode", id)).toBeNull();
    });
  });

  test("refuses to query or replace nodes", async () => {
    const t = initConvexTest();
    await t.run(async (ctx) => {
      const id = await ctx.db.insert("btreeNode", emptyNode);
      const db = new NodeCachingDatabaseWriter(ctx.db);
      expect(() => db.query("btreeNode")).toThrow();
      await expect(db.replace("btreeNode", id, emptyNode)).rejects.toThrow();
    });
  });
});
