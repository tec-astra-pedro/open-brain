import { createApp, type Db, type Deps } from "../app.ts";
import { EmbeddingTooLongError } from "../embeddings.ts";

export type DbResult = { data?: unknown; error?: { message: string } | null };

export type Call = { method: string; args: unknown[] };

// Hand-written stand-in for the Supabase client. Records every call and
// returns canned `{ data, error }` results.
export class FakeDb {
  // rpc name -> result
  rpcResults: Record<string, DbResult> = {};
  // result for any `from("thoughts")` query chain once awaited
  queryResult: DbResult = { data: [] };
  rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  // every builder call on from(): table, select, order, limit, contains, gte, update, eq
  chain: Call[] = [];

  rpc = (name: string, args?: Record<string, unknown>) => {
    this.rpcCalls.push({ name, args: args ?? {} });
    const r = this.rpcResults[name] ?? { data: null };
    return Promise.resolve({ error: null, ...r });
  };

  from = (table: string) => {
    this.chain.push({ method: "from", args: [table] });
    // deno-lint-ignore no-this-alias
    const self = this;
    const builder: Record<string, unknown> = {};
    for (
      const m of [
        "select",
        "order",
        "limit",
        "contains",
        "gte",
        "update",
        "eq",
        "single",
      ]
    ) {
      builder[m] = (...args: unknown[]) => {
        self.chain.push({ method: m, args });
        return builder;
      };
    }
    builder.then = (
      resolve: (v: unknown) => unknown,
      reject: (e: unknown) => unknown,
    ) =>
      Promise.resolve({ error: null, ...self.queryResult }).then(
        resolve,
        reject,
      );
    return builder;
  };

  calls(method: string): unknown[][] {
    return this.chain.filter((c) => c.method === method).map((c) => c.args);
  }
}

export const VECTOR = new Array(4096).fill(0.5);

export type FakeEmbedder = {
  fn: Deps["embed"];
  calls: Array<{ texts: string[]; kind: string }>;
  failWith?: Error;
};

export function fakeEmbedder(): FakeEmbedder {
  const e: FakeEmbedder = {
    calls: [],
    fn: (texts, kind) => {
      e.calls.push({ texts, kind });
      if (e.failWith) return Promise.reject(e.failWith);
      return Promise.resolve(texts.map(() => VECTOR));
    },
  };
  return e;
}

export const tooLong = (tokens: number) => new EmbeddingTooLongError(tokens);

export const CITE = "https://cite.test/thoughts/";

export function harness(overrides: Partial<Deps> = {}) {
  const db = new FakeDb();
  const embedder = fakeEmbedder();
  const metadataCalls: string[] = [];
  const deps: Deps = {
    supabase: db as unknown as Db,
    embed: embedder.fn,
    extractMetadata: (text) => {
      metadataCalls.push(text);
      return Promise.resolve({
        type: "idea",
        topics: ["alpha"],
        people: ["Ana"],
        action_items: [],
      });
    },
    accessKey: "k",
    citationBaseUrl: "https://cite.test/thoughts/",
    ...overrides,
  };
  const app = createApp(deps);
  let id = 0;

  // Calls one tool through the full HTTP + JSON-RPC path and returns its structuredContent.
  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await app.fetch(
      new Request("http://localhost/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "x-brain-key": "k",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    const text = await res.text();
    const line = text.startsWith("{")
      ? text
      : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
    const payload = JSON.parse(line);
    // deno-lint-ignore no-explicit-any
    return (payload.result?.structuredContent ?? payload) as any;
  }

  return { db, embedder, metadataCalls, callTool };
}
