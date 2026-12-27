import type { Ctx, ModuleAdapter, SearchableAdapter } from "../adapter.js";
import type { Where } from "../walk.js";

/**
 * What the gateway needs from a source system. Implement this once and the rest of the gateway (walks, permissions,
 * ledger, context, MCP) works with it unchanged. Only `read`, `entities` and `links` are required.
 *
 * Two rules every connector must keep:
 *   1. It never writes to the source.
 *   2. It decides access. read/readMany/search/query answer for `ctx.subject`, and a record that person may not open
 *      comes back as `forbidden`, never as data.
 */
export interface Connector extends ModuleAdapter, Partial<SearchableAdapter> {
  /** Ids of every record of a type, in pages ordered by id. No properties: the gateway does not copy records. */
  entities(type: string, after: string | null, limit: number): Promise<EntityRow[]>;
  /** The two ends of every link, in pages ordered by (from, to). */
  links(link: string, after: [string, string] | null, limit: number): Promise<{ from: string; to: string }[]>;
  /** Filter, count, group and sort where the data lives. Without it the gateway reads records and does this itself. */
  query?(ctx: Ctx, q: RecordQuery): Promise<RecordQueryResult>;
  /** A governed number for one record. */
  metric?(ctx: Ctx, id: string, recordId: string): Promise<{ value: number; asOf: string }>;
  /** Text of documents kept in the source, for the knowledge tree. */
  documents?(name: string): Promise<SourceDocument[]>;
  /** The same connector with access rules off. Used only by indexing jobs, never to answer a person. */
  asIndexer?(): ModuleAdapter;
  /** Describes the source so a pack can be drafted from it. */
  introspect?(o?: { schemas?: string[] }): Promise<Catalog>;
  close(): Promise<void>;
}

export type EntityRow = { id: string; cluster?: string | null };
export type RecordQuery = { type: string; where?: Where; groupBy?: string; orderBy?: { prop: string; dir: "asc" | "desc" }; limit: number };
/** `total` counts what the person may open; `withheld` counts matching records they may not. */
export type RecordQueryResult = { total: number; withheld: number; groups?: Record<string, number>; rows: { sourceId: string; properties: Record<string, unknown> }[] };
export type SourceDocument = { id: string; title: string; text: string; subject?: string | null };

export type CatalogColumn = {
  name: string; type: "text" | "number" | "boolean" | "date" | "timestamp" | "other"; dbType: string; nullable: boolean; comment?: string;
  /** The few distinct values of a column that looks like a category. */
  values?: string[]; avgLength?: number;
};
export type CatalogFk = { table: string; column: string; refTable: string; refColumn: string; declared: boolean; evidence: string };
export type CatalogTable = { name: string; schema: string; table: string; comment?: string; key: string[]; columns: CatalogColumn[]; rows: number };
export type Catalog = { tables: CatalogTable[]; fks: CatalogFk[]; unlinked: { table: string; column: string; why: string }[] };
