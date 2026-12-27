import type pg from "pg";
import type { GraphOp } from "../sync.js";
import type { Neighbours } from "../walk.js";
import { ageStore } from "./age.js";
import { graphStore as neo4jStore } from "./neo4j.js";

/** What the gateway needs from a graph projection. Both engines (Apache AGE, Neo4j) satisfy it. */
export interface GraphStore {
  close(): Promise<void>;
  project(c: pg.PoolClient, tenant: string, batch?: number): Promise<{ nodes: number; rels: number }>;
  version(tenant: string): Promise<number | null>;
  apply(tenant: string, ops: GraphOp[], version: number): Promise<void>;
  counts(tenant: string): Promise<{ nodes: number; rels: number }>;
  neighbours(tenant: string): Neighbours;
}

export type GraphEngine = "age" | "neo4j";
export const graphEngine = (): GraphEngine => (process.env.GRAPH_ENGINE ?? "age") === "neo4j" ? "neo4j" : "age";

/** Opens the graph projection chosen by GRAPH_ENGINE (default: Apache AGE). */
export function openGraph(engine: GraphEngine = graphEngine()): GraphStore {
  return engine === "neo4j" ? neo4jStore() : ageStore();
}
