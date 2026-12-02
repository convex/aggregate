import type {
  NamedTableInfo,
  QueryInitializer,
  TableNamesInDataModel,
  WithOptionalSystemFields,
  WithoutSystemFields,
} from "convex/server";
import type { DatabaseWriter } from "./_generated/server.js";
import type { DataModel, Doc, Id } from "./_generated/dataModel.js";

type TableName = TableNamesInDataModel<DataModel>;

/**
 * Wraps `db` to keep B-tree nodes in memory once read, for a batch of writes
 * where consecutive operations on a tree keep re-reading its root and internal
 * nodes. Node writes go to the database and update the cached copy. Other
 * tables pass straight through.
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
  private readonly nodes = new Map<Id<"btreeNode">, Doc<"btreeNode"> | null>();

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
      return await this.getNode(id as Id<"btreeNode">);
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
    await this.db.patch(
      table as TableName,
      id as Id<TableName>,
      value as Partial<Doc<TableName>>,
    );
    if (table === "btreeNode") {
      const cached = this.nodes.get(id as Id<"btreeNode">);
      if (cached) {
        this.nodes.set(
          id as Id<"btreeNode">,
          patched(
            cached,
            value as Partial<WithoutSystemFields<Doc<"btreeNode">>>,
          ),
        );
      }
    }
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
      this.nodes.set(id as Id<"btreeNode">, null);
    }
  }

  private async getNode(id: Id<"btreeNode">): Promise<Doc<"btreeNode"> | null> {
    const cached = this.nodes.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const doc = await this.db.get("btreeNode", id);
    this.nodes.set(id, doc);
    return doc;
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
