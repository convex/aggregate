import { defineBatchWorkerValidators, ping } from "@convex-dev/batch-worker";
import {
  ConvexError,
  getConvexSize,
  getDocumentSize,
  type Infer,
  v,
} from "convex/values";
import type { TransactionMetrics, WithoutSystemFields } from "convex/server";
import {
  type DatabaseWriter,
  env,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server.js";
import { components, internal } from "./_generated/api.js";
import { type Operation, vOperation } from "./schema.js";
import {
  deleteHandler,
  deleteIfExistsHandler,
  insertHandler,
  replaceHandler,
  replaceOrInsertHandler,
} from "./btree.js";
import type { Doc } from "./_generated/dataModel.js";
import { NodeCachingDatabaseWriter } from "./nodeCache.js";

export function batchMaxBytes(metrics: TransactionMetrics): number {
  const { used, remaining } = metrics.bytesRead;
  return (used + remaining) / 4;
}

export const BATCH_MAX_OPERATIONS = 1024;
export const MAX_OPERATIONS_PER_ENTRY = 512;
export const MAX_BYTES_PER_ENTRY = 100 * 1024;

export const OPS_WORKER_NAME = "ops";

export function parseDuration(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return value !== undefined && Number.isFinite(parsed) && parsed > 0
    ? parsed
    : undefined;
}

export async function enqueueOperations(
  ctx: MutationCtx,
  operations: Operation[],
) {
  if (operations.length === 0) {
    return;
  }
  const sizes = operations.map((operation) => getConvexSize(operation));
  const newestEntry = await ctx.db
    .query("pendingOperations")
    .withIndex("by_commitTs", (q) => q.eq("commitTs", ctx.db.vars.commitTs))
    .order("desc")
    .first();
  let index = 0;
  if (newestEntry) {
    const patch = { operations: [...newestEntry.operations] };
    let bytes = getDocumentSize(newestEntry);
    while (
      index < operations.length &&
      patch.operations.length < MAX_OPERATIONS_PER_ENTRY &&
      bytes + sizes[index] <= MAX_BYTES_PER_ENTRY
    ) {
      bytes += sizes[index];
      patch.operations.push(operations[index]);
      index++;
    }
    if (patch.operations.length > newestEntry.operations.length) {
      await ctx.db.patch("pendingOperations", newestEntry._id, patch);
    }
  }
  while (index < operations.length) {
    const entry: WithoutSystemFields<Doc<"pendingOperations">> = {
      commitTs: ctx.db.vars.commitTs,
      operations: [],
    };
    let bytes = getDocumentSize(entry);
    while (
      index < operations.length &&
      entry.operations.length < MAX_OPERATIONS_PER_ENTRY &&
      (entry.operations.length === 0 ||
        bytes + sizes[index] <= MAX_BYTES_PER_ENTRY)
    ) {
      bytes += sizes[index];
      entry.operations.push(operations[index]);
      index++;
    }
    await ctx.db.insert("pendingOperations", entry);
  }
  // Only ping when `enqueueOperations` is called for the first time
  if (newestEntry) {
    return;
  }
  if (env.WORKER_SCHEDULE_PING === "true") {
    await ctx.scheduler.runAfter(0, internal.worker.pingWorker, {});
    return;
  }
  await pingBatchWorker(ctx);
}

async function pingBatchWorker(ctx: MutationCtx) {
  await ping(ctx, components.batchWorker, {
    // TODO: explore separate queues by namespace
    name: OPS_WORKER_NAME,
    workQuery: internal.worker.getBatch,
    workerMutation: internal.worker.processBatch,
  });
}

export const pingWorker = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await pingBatchWorker(ctx);
  },
});

const vBatchEntry = v.object({
  id: v.id("pendingOperations"),
  commitTs: v.int64(),
  operations: v.array(vOperation),
  stopBefore: v.optional(v.number()),
});
type BatchEntry = Infer<typeof vBatchEntry>;

const { vQueryArgs, vQueryReturns, vMutationArgs, vMutationReturns } =
  defineBatchWorkerValidators({
    batch: { entries: v.array(vBatchEntry) },
  });

export const getBatch = internalQuery({
  args: vQueryArgs,
  returns: vQueryReturns,
  handler: async (ctx, { cursor }) => {
    const maxBytes = batchMaxBytes(await ctx.meta.getTransactionMetrics());
    const rows = ctx.db
      .query("pendingOperations")
      .withIndex("by_commitTs", (q) =>
        cursor === undefined ? q : q.gte("commitTs", cursor),
      );
    const entries: BatchEntry[] = [];
    let bytes = 0;
    let operations = 0;
    for await (const row of rows) {
      if (typeof row.commitTs !== "bigint") {
        console.warn(
          `[aggregate] pendingOperations ${row._id} has an unresolved commitTs; skipping it. This should be impossible.`,
        );
        continue;
      }
      const rowBytes = getConvexSize(row);
      if (
        entries.length > 0 &&
        (bytes + rowBytes > maxBytes ||
          operations + row.operations.length > BATCH_MAX_OPERATIONS)
      ) {
        break;
      }
      entries.push({
        id: row._id,
        commitTs: row.commitTs,
        operations: row.operations,
        stopBefore: row.stopBefore,
      });
      bytes += rowBytes;
      operations += row.operations.length;
    }
    if (entries.length === 0) {
      return {
        kind: "idle" as const,
        cooldownMs: parseDuration(env.WORKER_IDLE_COOLDOWN_MS),
        pollIntervalMs: parseDuration(env.WORKER_POLL_INTERVAL_MS),
      };
    }
    return { kind: "work" as const, batch: { entries } };
  },
});

const BATCH_LIMITS = [
  "bytesRead",
  "bytesWritten",
  "databaseQueries",
  "documentsRead",
  "documentsWritten",
] as const;

export type BatchLimit = (typeof BATCH_LIMITS)[number];

// Documents, reads, or queries reserved for finishing the cycle after its last
// operation.
export const RESERVE_HEADROOM = 100;
// Bytes reserved to cover rewriting a pendingOperations row
export const RESERVE_BYTES = 2 * 1024 * 1024; // 2 MiB = twice the document size limit

export const FINISH_RESERVE: Record<BatchLimit, number> = {
  bytesRead: RESERVE_BYTES,
  bytesWritten: RESERVE_BYTES,
  databaseQueries: RESERVE_HEADROOM,
  documentsRead: RESERVE_HEADROOM,
  documentsWritten: RESERVE_HEADROOM,
};

// Whether this transaction still has room to finish the cycle, including
// pending writes that need to be flushed at the end.
export function hasHeadroomToFinish(
  metrics: TransactionMetrics,
  pendingWriteUsage: {
    documents: number;
    bytesWritten: number;
    bytesRead: number;
  },
): boolean {
  const pending: Record<BatchLimit, number> = {
    bytesRead: pendingWriteUsage.bytesRead,
    bytesWritten: pendingWriteUsage.bytesWritten,
    databaseQueries: 0,
    documentsRead: pendingWriteUsage.documents,
    documentsWritten: pendingWriteUsage.documents,
  };
  return BATCH_LIMITS.every(
    (limit) =>
      metrics[limit].remaining - pending[limit] > FINISH_RESERVE[limit],
  );
}

const OPERATION_FAILED = "OPERATION_FAILED";
const OUT_OF_ROOM = "OUT_OF_ROOM";

type OperationFailure = {
  code: typeof OPERATION_FAILED | typeof OUT_OF_ROOM;
  entryIndex: number;
  operationIndex: number;
  error: string;
};

function operationFailure(e: unknown): OperationFailure | null {
  if (!(e instanceof ConvexError)) {
    return null;
  }
  return e.data?.code === OPERATION_FAILED || e.data?.code === OUT_OF_ROOM
    ? e.data
    : null;
}

export const processBatchInner = internalMutation({
  args: { entries: v.array(vBatchEntry) },
  returns: v.int64(),
  handler: async (ctx, { entries }) => {
    const db = new NodeCachingDatabaseWriter(ctx.db);
    const hasHeadroom = async () =>
      hasHeadroomToFinish(
        await ctx.meta.getTransactionMetrics(),
        db.pendingWriteUsage(),
      );
    let cursor: bigint | null = null;
    // A failure anywhere in the cycle is pinned on the latest operation: it
    // either threw or used up the room to finish.
    let latest = { entryIndex: 0, operationIndex: 0 };
    try {
      for (const [entryIndex, entry] of entries.entries()) {
        let applied = 0;
        for (const operation of entry.operations) {
          if (applied === entry.stopBefore && (entryIndex > 0 || applied > 0)) {
            break;
          }
          latest = { entryIndex, operationIndex: applied };
          await applyOperation({ db }, operation);
          applied++;
          if (!(await hasHeadroom())) {
            break;
          }
        }
        cursor = entry.commitTs;
        if (applied < entry.operations.length) {
          await ctx.db.patch("pendingOperations", entry.id, {
            operations: entry.operations.slice(applied),
            stopBefore: undefined,
          });
          break;
        }
        await ctx.db.delete("pendingOperations", entry.id);
        if (!(await hasHeadroom())) {
          break;
        }
      }
      await db.flushPendingWrites();
    } catch (e) {
      // Out of room after other operations ran, the latest one might fit in a
      // cycle of its own; as the first, it never will.
      const metrics = await ctx.meta.getTransactionMetrics();
      const overLimit = Object.values(metrics).some((m) => m.remaining < 0);
      const first = latest.entryIndex === 0 && latest.operationIndex === 0;
      throw new ConvexError({
        code: overLimit && !first ? OUT_OF_ROOM : OPERATION_FAILED,
        ...latest,
        error: String(e),
      });
    }
    if (cursor === null) {
      throw new Error("[aggregate] a cycle made no progress on its batch");
    }
    return cursor;
  },
});

export const processBatch = internalMutation({
  args: vMutationArgs,
  returns: vMutationReturns,
  handler: async (
    ctx,
    { entries },
  ): Promise<{ cursor: bigint } | undefined> => {
    if (entries.length === 0) {
      throw new Error("[aggregate] a cycle got an empty batch");
    }
    const metrics = await ctx.meta.getTransactionMetrics();
    try {
      // Apply operations in a subtransaction so that we can rollback the
      // changes if an operation fails. Its tighter limits keep the reserve (or
      // half of a smaller budget) free for recording a failure here.
      const cursor = await ctx.runMutation(
        internal.worker.processBatchInner,
        { entries },
        {
          transactionLimits: Object.fromEntries(
            BATCH_LIMITS.map((limit) => [
              limit,
              Math.max(
                metrics[limit].remaining - FINISH_RESERVE[limit],
                metrics[limit].remaining / 2,
              ),
            ]),
          ),
        },
      );
      return { cursor };
    } catch (e) {
      const failure = operationFailure(e);
      if (!failure) {
        throw e;
      }
      const entry = entries[failure.entryIndex];
      if (failure.code === OUT_OF_ROOM) {
        await ctx.db.patch("pendingOperations", entry.id, {
          stopBefore: failure.operationIndex,
        });
        return;
      }
      const operation = entry.operations[failure.operationIndex];
      console.error(
        `[aggregate] dead-lettering a ${operation.type} operation from commitTs ${entry.commitTs}: ${failure.error}`,
      );
      await ctx.db.insert("deadLetterOperations", {
        commitTs: entry.commitTs,
        operation,
        error: failure.error,
      });
      const remaining = entry.operations.filter(
        (_, i) => i !== failure.operationIndex,
      );
      if (remaining.length > 0) {
        await ctx.db.patch("pendingOperations", entry.id, {
          operations: remaining,
        });
      } else {
        await ctx.db.delete("pendingOperations", entry.id);
      }
    }
  },
});

export async function applyOperation(
  ctx: { db: DatabaseWriter },
  op: Operation,
) {
  switch (op.type) {
    case "insert": {
      const { type: _, ...args } = op;
      await insertHandler(ctx, args);
      break;
    }
    case "delete": {
      const { type: _, ...args } = op;
      await deleteHandler(ctx, args);
      break;
    }
    case "replace": {
      const { type: _, ...args } = op;
      await replaceHandler(ctx, args);
      break;
    }
    case "deleteIfExists": {
      const { type: _, ...args } = op;
      await deleteIfExistsHandler(ctx, args);
      break;
    }
    case "replaceOrInsert": {
      const { type: _, ...args } = op;
      await replaceOrInsertHandler(ctx, args);
      break;
    }
    default:
      op satisfies never;
  }
}
