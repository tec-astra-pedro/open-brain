import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import {
  createApp,
  createServer,
  type Deps,
  extractMetadata,
  toToolResult,
} from "../app.ts";
import { embed } from "../embeddings.ts";

// supabase-js captures globalThis.fetch when the client is created, so install
// a swappable stub first and let tests set the handler.
type FetchFn = (input: string | URL | Request) => Promise<Response>;
let fetchHandler: FetchFn = (input) =>
  Promise.reject(new Error(`unexpected fetch: ${String(input)}`));
globalThis.fetch =
  ((input: string | URL | Request) => fetchHandler(input)) as typeof fetch;

const deps: Deps = {
  supabase: createClient("http://supabase.test", "service-key"),
  embed: (texts, kind) => embed("or-key", texts, kind),
  extractMetadata: (text) => extractMetadata("or-key", text),
  accessKey: "good-key",
  citationBaseUrl: "https://cite.test/thoughts",
};
const app = createApp(deps);
const server = createServer(deps);

const INIT = {
  jsonrpc: "2.0",
  id: 7,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  },
};

const post = (headers: Record<string, string>, body: unknown = INIT) =>
  app.fetch(
    new Request("http://localhost/", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );

// The transport answers with plain JSON or an SSE frame depending on version.
async function rpcResult(res: Response) {
  const text = await res.text();
  const line = text.startsWith("{")
    ? text
    : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return JSON.parse(line);
}

// --- Auth / HTTP layer ---

for (
  const [name, headers] of [
    ["missing key", {}],
    ["wrong key", { "x-brain-key": "nope" }],
  ] as const
) {
  Deno.test(`${name}: HTTP 200 with JSON-RPC -32001 envelope echoing id`, async () => {
    const res = await post(headers);
    assertEquals(res.status, 200);
    assertEquals(await res.json(), {
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Unauthorized: missing or invalid authentication.",
      },
      id: 7,
    });
  });
}

Deno.test("key may be supplied as ?key= query param", async () => {
  const res = await app.fetch(
    new Request("http://localhost/?key=good-key", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(INIT),
    }),
  );
  assertEquals(res.status, 200);
  assert((await rpcResult(res)).result);
});

Deno.test("HEAD returns 200 (Gemini probe), even without a key", async () => {
  const res = await app.fetch(
    new Request("http://localhost/", { method: "HEAD" }),
  );
  assertEquals(res.status, 200);
});

Deno.test("authorized request without Accept: text/event-stream still reaches the transport", async () => {
  const res = await post({ "x-brain-key": "good-key" });
  assertEquals(res.status, 200);
  const text = await res.text();
  // Transport answers with either plain JSON or an SSE frame; both carry the result.
  assert(text.includes('"serverInfo"'), text);
  assert(text.includes('"open-brain"'), text);
});

// --- Output-schema conformance ---

// deno-lint-ignore no-explicit-any
const registered = (server as any)._registeredTools as Record<
  string,
  { outputSchema?: z.ZodType }
>;

const thought = {
  thought_id: "11111111-1111-1111-1111-111111111111",
  content: "Met Ana about the launch",
  similarity: 0.9,
  type: "observation",
  topics: ["launch"],
  people: ["Ana"],
  action_items: ["email Ana"],
  created_at: "2026-01-01T00:00:00Z",
};
const { similarity: _s, ...listed } = thought;

const samples: Record<string, object> = {
  search: {
    results: [{
      thought_id: "abc",
      title: "t",
      url: "https://cite.test/thoughts/abc",
    }],
  },
  fetch: {
    thought_id: "abc",
    title: "t",
    text: "body",
    url: "https://cite.test/thoughts/abc",
    metadata: {
      topics: ["a"],
      type: "idea",
      created_at: "x",
      updated_at: null,
    },
  },
  search_thoughts: { thoughts: [thought] },
  list_thoughts: { thoughts: [listed] },
  thought_stats: {
    total: 3,
    date_range: "a to b",
    types: { idea: 3 },
    topics: { a: 1 },
    people: { Ana: 1 },
  },
  capture_thought: {
    thought_id: "abc",
    type: "idea",
    topics: ["a"],
    people: [],
    action_items: [],
  },
};

for (const name of Object.keys(samples)) {
  Deno.test(`toToolResult(${name}) conforms to its outputSchema`, () => {
    const schema = registered[name]?.outputSchema;
    assert(schema, `tool ${name} has no outputSchema`);
    const result = toToolResult(samples[name]);
    assertEquals(
      JSON.parse((result.content[0] as { text: string }).text),
      samples[name],
    );
    const parsed = schema.safeParse(result.structuredContent);
    assert(parsed.success, JSON.stringify(parsed.error?.issues));
  });
}

Deno.test("every registered tool has a conformance sample", () => {
  assertEquals(Object.keys(registered).sort(), Object.keys(samples).sort());
});

Deno.test("search maps RPC `id` to `thought_id` end to end (stubbed network)", async () => {
  fetchHandler = (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("openrouter.ai")) {
      return Promise.resolve(
        new Response(JSON.stringify({
          data: [{ index: 0, embedding: new Array(4096).fill(0) }],
          usage: { prompt_tokens: 3 },
        })),
      );
    }
    if (url.includes("/rest/v1/rpc/match_thoughts_v2")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([{
            id: "row-1",
            content: "hello world",
            metadata: {},
            similarity: 0.8,
            created_at: "2026-01-01T00:00:00Z",
          }]),
          { headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  };
  try {
    const res = await post(
      {
        "x-brain-key": "good-key",
        Accept: "application/json, text/event-stream",
      },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search", arguments: { query: "hi" } },
      },
    );
    const payload = await rpcResult(res);
    const structured = payload.result.structuredContent;
    assertEquals(structured.results.length, 1, JSON.stringify(structured));
    assertEquals(structured.results[0].thought_id, "row-1");
    assertEquals(structured.results[0].url, "https://cite.test/thoughts/row-1");
    assert(registered.search.outputSchema!.safeParse(structured).success);
  } finally {
    fetchHandler = () => Promise.reject(new Error("fetch not stubbed"));
  }
});
