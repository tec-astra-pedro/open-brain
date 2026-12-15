import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { harness, tooLong, VECTOR } from "./helpers.ts";
import { DEFAULT_MATCH_THRESHOLD, EMBEDDING_MODEL } from "../embeddings.ts";

const row = {
  id: "row-1",
  content: "Plan the offsite with Ana",
  metadata: {
    type: "task",
    topics: ["offsite"],
    people: ["Ana"],
    action_items: ["book venue"],
  },
  similarity: 0.77,
  created_at: "2026-01-02T03:04:05Z",
};

// --- search ---

Deno.test("search: embeds as a query, calls match_thoughts_v2 with defaults, maps id to thought_id", async () => {
  const h = harness();
  h.db.rpcResults.match_thoughts_v2 = { data: [row] };
  const out = await h.callTool("search", { query: "offsite" });

  assertEquals(h.embedder.calls, [{ texts: ["offsite"], kind: "query" }]);
  assertEquals(h.db.rpcCalls.length, 1);
  assertEquals(h.db.rpcCalls[0].name, "match_thoughts_v2");
  assertEquals(h.db.rpcCalls[0].args, {
    query_embedding: VECTOR,
    match_threshold: DEFAULT_MATCH_THRESHOLD,
    match_count: 10,
    filter: {},
  });
  assertEquals(out.results.length, 1);
  assertEquals(out.results[0].thought_id, "row-1");
  assertEquals(out.results[0].url, "https://cite.test/thoughts/row-1");
  assertStringIncludes(out.results[0].title, "Plan the offsite with Ana");
  assertEquals("id" in out.results[0], false);
});

Deno.test("search: RPC error returns empty results with guidance", async () => {
  const h = harness();
  h.db.rpcResults.match_thoughts_v2 = { error: { message: "db down" } };
  const out = await h.callTool("search", { query: "x" });
  assertEquals(out.results, []);
  assertEquals(out.error, "Search error: db down");
  assert(out.guidance);
});

Deno.test("search: embedder failure is reported, not thrown", async () => {
  const h = harness();
  h.embedder.failWith = new Error("provider down");
  const out = await h.callTool("search", { query: "x" });
  assertEquals(out.results, []);
  assertEquals(out.error, "Error: provider down");
  assertEquals(h.db.rpcCalls.length, 0);
});

Deno.test("search: null data yields empty results", async () => {
  const h = harness();
  h.db.rpcResults.match_thoughts_v2 = { data: null };
  assertEquals((await h.callTool("search", { query: "x" })).results, []);
});

// --- fetch ---

Deno.test("fetch: selects by id, merges timestamps into metadata", async () => {
  const h = harness();
  h.db.queryResult = {
    data: {
      id: "row-1",
      content: "Hello",
      metadata: { topics: ["a"] },
      created_at: "2026-01-02T00:00:00Z",
      updated_at: null,
    },
  };
  const out = await h.callTool("fetch", { thought_id: "row-1" });
  assertEquals(h.db.calls("from"), [["thoughts"]]);
  assertEquals(h.db.calls("eq"), [["id", "row-1"]]);
  assertEquals(out.thought_id, "row-1");
  assertEquals(out.text, "Hello");
  assertEquals(out.url, "https://cite.test/thoughts/row-1");
  assertEquals(out.metadata, {
    topics: ["a"],
    created_at: "2026-01-02T00:00:00Z",
    updated_at: null,
  });
});

Deno.test("fetch: error returns guidance", async () => {
  const h = harness();
  h.db.queryResult = { data: null, error: { message: "not found" } };
  const out = await h.callTool("fetch", { thought_id: "nope" });
  assertEquals(out.error, "Fetch error: not found");
  assert(out.guidance);
});

// --- search_thoughts ---

Deno.test("search_thoughts: defaults limit 10 and the default threshold", async () => {
  const h = harness();
  h.db.rpcResults.match_thoughts_v2 = { data: [row] };
  const out = await h.callTool("search_thoughts", { query: "offsite" });
  assertEquals(h.embedder.calls[0].kind, "query");
  assertEquals(h.db.rpcCalls[0].args, {
    query_embedding: VECTOR,
    match_threshold: DEFAULT_MATCH_THRESHOLD,
    match_count: 10,
    filter: {},
  });
  assertEquals(out.thoughts, [{
    thought_id: "row-1",
    content: row.content,
    similarity: 0.77,
    type: "task",
    topics: ["offsite"],
    people: ["Ana"],
    action_items: ["book venue"],
    created_at: row.created_at,
  }]);
});

Deno.test("search_thoughts: explicit limit and threshold are passed through", async () => {
  const h = harness();
  h.db.rpcResults.match_thoughts_v2 = { data: [] };
  const out = await h.callTool("search_thoughts", {
    query: "q",
    limit: 3,
    threshold: 0.6,
  });
  assertEquals(h.db.rpcCalls[0].args.match_count, 3);
  assertEquals(h.db.rpcCalls[0].args.match_threshold, 0.6);
  assertEquals(out.thoughts, []);
});

Deno.test("search_thoughts: RPC error and embedder failure paths", async () => {
  const h = harness();
  h.db.rpcResults.match_thoughts_v2 = { error: { message: "boom" } };
  const out = await h.callTool("search_thoughts", { query: "q" });
  assertEquals(out.error, "Search error: boom");
  assert(out.guidance);

  const h2 = harness();
  h2.embedder.failWith = new Error("nope");
  const out2 = await h2.callTool("search_thoughts", { query: "q" });
  assertEquals(out2.error, "Error: nope");
  assertEquals(out2.thoughts, []);
});

// --- list_thoughts ---

Deno.test("list_thoughts: no filters orders newest first with limit 10", async () => {
  const h = harness();
  h.db.queryResult = { data: [{ ...row }] };
  const out = await h.callTool("list_thoughts", {});
  assertEquals(h.db.calls("order"), [["created_at", { ascending: false }]]);
  assertEquals(h.db.calls("limit"), [[10]]);
  assertEquals(h.db.calls("contains"), []);
  assertEquals(h.db.calls("gte"), []);
  assertEquals(out.thoughts[0].thought_id, "row-1");
});

Deno.test("list_thoughts: type, topic and person filters use JSONB containment", async () => {
  const h = harness();
  await h.callTool("list_thoughts", {
    limit: 4,
    type: "task",
    topic: "offsite",
    person: "Ana",
  });
  assertEquals(h.db.calls("limit"), [[4]]);
  assertEquals(h.db.calls("contains"), [
    ["metadata", { type: "task" }],
    ["metadata", { topics: ["offsite"] }],
    ["metadata", { people: ["Ana"] }],
  ]);
});

Deno.test("list_thoughts: days filter sends an ISO lower bound about N days ago", async () => {
  const h = harness();
  const before = Date.now();
  await h.callTool("list_thoughts", { days: 7 });
  const [[col, since]] = h.db.calls("gte") as [[string, string]];
  assertEquals(col, "created_at");
  const ageDays = (before - new Date(since).getTime()) / 86_400_000;
  assert(ageDays > 6.9 && ageDays < 7.1, `age was ${ageDays}`);
});

Deno.test("list_thoughts: empty and error results", async () => {
  const h = harness();
  h.db.queryResult = { data: [] };
  assertEquals((await h.callTool("list_thoughts", {})).thoughts, []);

  h.db.queryResult = { data: null, error: { message: "bad" } };
  const out = await h.callTool("list_thoughts", {});
  assertEquals(out.error, "Error: bad");
  assert(out.guidance);
});

// --- thought_stats ---

Deno.test("thought_stats: shapes the RPC payload and formats the date range", async () => {
  const h = harness();
  h.db.rpcResults.get_thought_stats = {
    data: {
      total: 5,
      oldest: "2026-01-01T12:00:00Z",
      newest: "2026-02-01T12:00:00Z",
      types: { idea: 3, task: 2 },
      topics: { alpha: 4 },
      people: { Ana: 1 },
    },
  };
  const out = await h.callTool("thought_stats");
  assertEquals(h.db.rpcCalls[0].name, "get_thought_stats");
  assertEquals(out.total, 5);
  assertStringIncludes(out.date_range, " → ");
  assertEquals(out.types, { idea: 3, task: 2 });
  assertEquals(out.topics, { alpha: 4 });
  assertEquals(out.people, { Ana: 1 });
});

Deno.test("thought_stats: missing dates give N/A; RPC error gives guidance", async () => {
  const h = harness();
  h.db.rpcResults.get_thought_stats = {
    data: { total: 0, types: {}, topics: {}, people: {} },
  };
  assertEquals((await h.callTool("thought_stats")).date_range, "N/A");

  h.db.rpcResults.get_thought_stats = { error: { message: "x" } };
  const out = await h.callTool("thought_stats");
  assertEquals(out.error, "Error: x");
  assert(out.guidance);
});

// --- capture_thought ---

Deno.test("capture_thought: upserts with source tag, then writes embedding_v2 and model", async () => {
  const h = harness();
  h.db.rpcResults.upsert_thought = { data: { id: "new-1" } };
  const out = await h.callTool("capture_thought", {
    content: "A brand new idea",
  });

  assertEquals(h.embedder.calls, [{
    texts: ["A brand new idea"],
    kind: "document",
  }]);
  assertEquals(h.metadataCalls, ["A brand new idea"]);
  assertEquals(h.db.rpcCalls[0].name, "upsert_thought");
  assertEquals(h.db.rpcCalls[0].args, {
    p_content: "A brand new idea",
    p_payload: {
      metadata: {
        type: "idea",
        topics: ["alpha"],
        people: ["Ana"],
        action_items: [],
        source: "mcp",
      },
    },
  });
  assertEquals(h.db.calls("update"), [[{
    embedding_v2: VECTOR,
    embedding_model: EMBEDDING_MODEL,
  }]]);
  assertEquals(h.db.calls("eq"), [["id", "new-1"]]);
  assertEquals(out, {
    thought_id: "new-1",
    type: "idea",
    topics: ["alpha"],
    people: ["Ana"],
    action_items: [],
  });
});

Deno.test("capture_thought: too-long thought reports an error and writes nothing", async () => {
  const h = harness();
  h.embedder.failWith = tooLong(40000);
  const out = await h.callTool("capture_thought", { content: "huge" });
  assertStringIncludes(out.error, "Thought NOT saved");
  assertStringIncludes(out.error, "40000");
  assertStringIncludes(out.error, "32,767");
  assert(out.guidance);
  assertEquals(h.db.rpcCalls, []);
  assertEquals(h.db.chain, []);
});

Deno.test("capture_thought: upsert error stops before the embedding write", async () => {
  const h = harness();
  h.db.rpcResults.upsert_thought = { error: { message: "db broke" } };
  const out = await h.callTool("capture_thought", { content: "x" });
  assertEquals(out.error, "Failed to capture: db broke");
  assertEquals(h.db.calls("update"), []);
});

Deno.test("capture_thought: embedding write error says the thought was captured", async () => {
  const h = harness();
  h.db.rpcResults.upsert_thought = { data: { id: "new-1" } };
  h.db.queryResult = { error: { message: "vector fail" } };
  const out = await h.callTool("capture_thought", { content: "x" });
  assertEquals(out.error, "Failed to save embedding: vector fail");
  assertStringIncludes(out.guidance, "captured");
});

Deno.test("capture_thought: unexpected failure is reported generically", async () => {
  const h = harness();
  h.embedder.failWith = new Error("kaput");
  const out = await h.callTool("capture_thought", { content: "x" });
  assertEquals(out.error, "Error: kaput");
  assertEquals(h.db.rpcCalls, []);
});
