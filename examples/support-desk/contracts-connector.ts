import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Connector } from "../../src/connectors/types.js";
import type { ConnectorFactory } from "../../src/runtime.js";

type Contract = { id: string; customer: string; readers: string[]; [property: string]: unknown };

/**
 * A complete connector for a system that is not a database: here a JSON file, in your case perhaps a SaaS API.
 * It answers three questions: which records are there, how are they linked, and may this person open this one.
 */
const factory: ConnectorFactory = ({ pack }) => {
  const all = JSON.parse(readFileSync(join(pack.dir, "contracts.json"), "utf8")) as Contract[];
  const mayOpen = (c: Contract, person: string) => c.readers.includes(person);
  const view = ({ readers, customer, id, ...properties }: Contract) => properties;
  const connector: Connector = {
    // for `sync`: ids and links only, in pages, ordered
    entities: async (_type, after, limit) => all.filter((c) => after === null || c.id > after).slice(0, limit).map((c) => ({ id: c.id })),
    links: async (_link, after, limit) => all.filter((c) => !after || c.id > after[0]).slice(0, limit).map((c) => ({ from: c.id, to: c.customer })),
    // for every question: the live record, if this person may open it
    read: async (ctx, ref) => {
      const c = all.find((x) => x.id === ref.sourceId);
      if (!c) return { ok: false, reason: "not_found" };
      return mayOpen(c, ctx.subject) ? { ok: true, properties: view(c) } : { ok: false, reason: "forbidden" };
    },
    // optional: find by name
    search: async (ctx, q) => {
      const words = q.text.toLowerCase().split(/\s+/);
      return all.filter((c) => mayOpen(c, ctx.subject) && words.every((w) => `${c.id} ${c.title}`.toLowerCase().includes(w))).slice(0, q.limit).map((c) => ({ type: "contract", sourceId: c.id }));
    },
    close: async () => {},
  };
  return connector;
};
export default factory;
