import type {
  NamedTableInfo,
  QueryInitializer,
  TableNamesInDataModel,
  WithOptionalSystemFields,
  WithoutSystemFields,
} from "convex/server";
import { getDocumentSize } from "convex/values";
import type { DatabaseWriter } from "./_generated/server.js";
import type { DataModel, Doc, Id } from "./_generated/dataModel.js";

type TableName = TableNamesInDataModel<DataModel>;

// https://docs.convex.dev/production/state/limits#documents
const MAX_DOCUMENT_SIZE = 1 << 20;

type CachedNode =
  | { node: null }
  | {
      node: Doc<"btreeNode">;
      // Encoded size of the node currently stored in the database. We keep
      // track of this because `flushPendingWrites` will read back the stored
      // node when replacing it.
      storedSize: number;
      // Encoded size of `node` when it has a pending write.
      pendingSize?: number;
    };

/**
 * Wraps `db` to keep B-tree nodes in memory once read, for a batch of writes
 * where consecutive operations on a tree keep re-reading its root and internal
 * nodes. Node patches are kept in memory as pending writes until
 * `flushPendingWrites`, which writes each changed node once; node inserts and
 * deletes go to the database right away. Other tables pass straight through.
 *
 * Cached documents are replaced rather than mutated, so callers holding an
 * earlier copy of a node keep seeing that snapshot, as with `db.get`.
 *
 * Every call must name its table, and `btreeNode` can't be queried or
 * replaced, since the cache wouldn't see it.
 */
export class NodeCachingDatabaseWriter implements DatabaseWriter {
  readonly system: DatabaseWriter["system"];
  readonly vars: DatabaseWriter["vars"];
  private readonly nodes = new Map<Id<"btreeNode">, CachedNode>();
  private pendingDocuments = 0;
  private pendingWriteBytes = 0;
  private pendingReadBytes = 0;

  constructor(private readonly db: DatabaseWriter) {
    this.system = db.system;
    this.vars = db.vars;
  }

  normalizeId<T extends TableName>(table: T, id: string): Id<T> | null {
    return this.db.normalizeId(table, id);
  }

  query<T extends TableName>(
    table: T,
  ): QueryInitializer<NamedTableInfo<DataModel, T>> {
    if (table === "btreeNode") {
      throw new Error(
        "[aggregate] btreeNode can't be queried through the node cache",
      );
    }
    return this.db.query(table);
  }

  get<T extends TableName>(table: T, id: Id<T>): Promise<Doc<T> | null>;
  get(id: Id<TableName>): Promise<never>;
  async get(
    table: TableName | Id<TableName>,
    id?: Id<TableName>,
  ): Promise<Doc<TableName> | null> {
    if (id === undefined) {
      throw missingTable();
    }
    if (table === "btreeNode") {
      return (await this.getEntry(id as Id<"btreeNode">)).node;
    }
    return await this.db.get(table as TableName, id);
  }

  async insert<T extends TableName>(
    table: T,
    value: WithoutSystemFields<Doc<T>>,
  ): Promise<Id<T>> {
    return await this.db.insert(table, value);
  }

  patch<T extends TableName>(
    table: T,
    id: Id<T>,
    value: Partial<Doc<T>>,
  ): Promise<void>;
  patch(id: Id<TableName>, value: unknown): Promise<never>;
  async patch(
    table: TableName | Id<TableName>,
    id: Id<TableName> | unknown,
    value?: unknown,
  ): Promise<void> {
    if (value === undefined) {
      throw missingTable();
    }
    if (table === "btreeNode") {
      await this.patchNode(
        id as Id<"btreeNode">,
        value as Partial<WithoutSystemFields<Doc<"btreeNode">>>,
      );
      return;
    }
    await this.db.patch(
      table as TableName,
      id as Id<TableName>,
      value as Partial<Doc<TableName>>,
    );
  }

  replace<T extends TableName>(
    table: T,
    id: Id<T>,
    value: WithOptionalSystemFields<Doc<T>>,
  ): Promise<void>;
  replace(id: Id<TableName>, value: unknown): Promise<never>;
  async replace(
    table: TableName | Id<TableName>,
    id: Id<TableName> | unknown,
    value?: unknown,
  ): Promise<void> {
    if (value === undefined) {
      throw missingTable();
    }
    if (table === "btreeNode") {
      throw new Error(
        "[aggregate] btreeNode can't be replaced through the node cache",
      );
    }
    await this.db.replace(
      table as TableName,
      id as Id<TableName>,
      value as WithOptionalSystemFields<Doc<TableName>>,
    );
  }

  delete<T extends TableName>(table: T, id: Id<T>): Promise<void>;
  delete(id: Id<TableName>): Promise<never>;
  async delete(
    table: TableName | Id<TableName>,
    id?: Id<TableName>,
  ): Promise<void> {
    if (id === undefined) {
      throw missingTable();
    }
    await this.db.delete(table as TableName, id);
    if (table === "btreeNode") {
      const entry = this.nodes.get(id as Id<"btreeNode">);
      if (entry?.node && entry.pendingSize !== undefined) {
        // Since we directly delete the node from the database, the usage has
        // already been charged, and we no longer need to flush the node.
        this.pendingDocuments--;
        this.pendingWriteBytes -= entry.pendingSize;
        this.pendingReadBytes -= entry.storedSize;
      }
      this.nodes.set(id as Id<"btreeNode">, { node: null });
    }
  }

  async flushPendingWrites(): Promise<void> {
    for (const [id, entry] of this.nodes) {
      if (!entry.node || entry.pendingSize === undefined) {
        continue;
      }
      const { _id, _creationTime, ...fields } = entry.node;
      await this.db.replace("btreeNode", _id, fields);
      this.nodes.set(id, { node: entry.node, storedSize: entry.pendingSize });
    }
    this.pendingDocuments = 0;
    this.pendingWriteBytes = 0;
    this.pendingReadBytes = 0;
  }

  pendingWriteUsage(): {
    documents: number;
    bytesWritten: number;
    bytesRead: number;
  } {
    return {
      documents: this.pendingDocuments,
      bytesWritten: this.pendingWriteBytes,
      bytesRead: this.pendingReadBytes,
    };
  }

  private async getEntry(id: Id<"btreeNode">): Promise<CachedNode> {
    const cached = this.nodes.get(id);
    if (cached) {
      return cached;
    }
    const doc = await this.db.get("btreeNode", id);
    const entry: CachedNode = doc
      ? { node: doc, storedSize: getDocumentSize(doc) }
      : { node: null };
    this.nodes.set(id, entry);
    return entry;
  }

  private async patchNode(
    id: Id<"btreeNode">,
    fields: Partial<WithoutSystemFields<Doc<"btreeNode">>>,
  ): Promise<void> {
    const entry = await this.getEntry(id);
    if (!entry.node) {
      // Let the database report the missing node.
      await this.db.patch("btreeNode", id, fields);
      return;
    }
    const node = patched(entry.node, fields);
    const pendingSize = getDocumentSize(node);
    // The database would only reject an oversized node at flush, after the
    // operation that grew it, so reject it here instead.
    if (pendingSize > MAX_DOCUMENT_SIZE) {
      throw new Error(
        `[aggregate] B-tree node ${id} would be ${pendingSize} bytes, over the ${MAX_DOCUMENT_SIZE}-byte document limit`,
      );
    }
    if (entry.pendingSize === undefined) {
      this.pendingDocuments++;
      this.pendingReadBytes += entry.storedSize;
    }
    this.pendingWriteBytes += pendingSize - (entry.pendingSize ?? 0);
    this.nodes.set(id, { node, storedSize: entry.storedSize, pendingSize });
  }
}

function missingTable(): Error {
  return new Error("[aggregate] pass the table name to the node cache");
}

/**
 * Returns a copy of `doc` with `fields` applied the way `db.patch` applies them:
 * each field is set, and a field set to `undefined` is removed. `doc` itself
 * is left unchanged.
 */
function patched(
  doc: Doc<"btreeNode">,
  fields: Partial<WithoutSystemFields<Doc<"btreeNode">>>,
): Doc<"btreeNode"> {
  const updated: Record<string, unknown> = { ...doc };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      delete updated[key];
    } else {
      updated[key] = value;
    }
  }
  return updated as Doc<"btreeNode">;
}
