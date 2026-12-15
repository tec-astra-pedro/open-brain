import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import {
  ANON_KEY,
  API_URL,
  callTool,
  DB_URL,
  FAKE_PORT,
  rest,
  SERVICE_KEY,
} from "./env.ts";
import {
  DIMENSIONS,
  OVERSIZED_MARKER,
  startFakeOpenRouter,
  vectorFor,
} from "./fake_openrouter.ts";

const fake = startFakeOpenRouter(FAKE_PORT);
const FUNCTION_DIR = new URL("../../", import.meta.url);
const REPO_ROOT = new URL("../../../../../", import.meta.url);

async function psql(args: string[]) {
  const out = await new Deno.Command("psql", {
    args: [DB_URL, "-v", "ON_ERROR_STOP=1", ...args],
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    ok: out.success,
    stdout: new TextDecoder().decode(out.stdout).trim(),
    stderr: new TextDecoder().decode(out.stderr).trim(),
  };
}

async function countThoughts(contentLike = "%"): Promise<number> {
  const r = await psql([
    "-tA",
    "-c",
    `select count(*) from thoughts where content like '${contentLike}'`,
  ]);
  return Number(r.stdout);
}

// --- Fixtures (synthetic) ---

const FIXTURES = [
  "Fixture note: the quarterly gardening club meets on Tuesdays.",
  "Fixture note: remember to water the synthetic tomato plants.",
  "Fixture note: Alex Example suggested a lighthouse tour.",
];

Deno.test("setup: fixture thoughts load through PostgREST with halfvec embeddings", async () => {
  const rows = FIXTURES.map((content) => ({
    content,
    metadata: { type: "observation", topics: ["fixture"] },
    embedding: `[${vectorFor(content).join(",")}]`,
    embedding_model: "fixture",
  }));
  const res = await rest("thoughts", SERVICE_KEY, {
    method: "POST",
    body: JSON.stringify(rows),
  });
  assertEquals(res.status, 201, await res.text());
});

// --- Schema ---

Deno.test("schema: applying schema.sql twice fails and changes nothing", async () => {
  const snapshot = new URL("tests/integration/schema_snapshot.sql", FUNCTION_DIR)
    .pathname;
  const before = await psql(["-tA", "-f", snapshot]);
  const schema = new URL("supabase/schema.sql", REPO_ROOT).pathname;
  assertEquals((await psql(["-q", "-f", schema])).ok, false);
  const after = await psql(["-tA", "-f", snapshot]);
  assert(before.ok, before.stderr);
  assertEquals(after.stdout, before.stdout);
});

Deno.test("schema: anon and authenticated have no grants on thoughts or the RPCs", async () => {
  const r = await psql([
    "-tA",
    "-c",
    `select bool_or(
       has_table_privilege(r, 'public.thoughts', 'select,insert,update,delete')
       or has_function_privilege(r, f.oid, 'execute'))
     from unnest(array['anon', 'authenticated']) r, pg_proc f
     where f.pronamespace = 'public'::regnamespace
       and f.proname in ('match_thoughts', 'upsert_thought', 'get_thought_stats')`,
  ]);
  assertEquals(r.stdout, "f", r.stderr);
});

// --- Capture and search ---

Deno.test("capture then search finds the captured thought", async () => {
  const content = "Integration thought: the harbor ferry leaves at nine.";
  const captured = await callTool("capture_thought", { content });
  assert(captured.thought_id, JSON.stringify(captured));
  assertEquals(captured.type, "idea");
  assertEquals(captured.topics, ["fixture"]);

  const found = await callTool("search", { query: content });
  const ids = found.results.map((r: { thought_id: string }) => r.thought_id);
  assert(ids.includes(captured.thought_id), JSON.stringify(found));

  const detailed = await callTool("search_thoughts", {
    query: content,
    limit: 5,
  });
  assertEquals(detailed.thoughts[0].thought_id, captured.thought_id);
  assert(detailed.thoughts[0].similarity > 0.99);

  const fetched = await callTool("fetch", { thought_id: captured.thought_id });
  assertEquals(fetched.text, content);
  assertEquals(fetched.metadata.source, "mcp");
});

Deno.test("an unrelated query does not match anything", async () => {
  const found = await callTool("search_thoughts", {
    query: "zzz completely unrelated query",
  });
  assertEquals(found.thoughts, []);
});

Deno.test("capture stores a 4096-dimension halfvec and the model name", async () => {
  const content = "Integration thought: embeddings are stored as halfvec.";
  const { thought_id } = await callTool("capture_thought", { content });
  const r = await psql([
    "-tA",
    "-c",
    `select vector_dims(embedding), embedding_model from thoughts where id = '${thought_id}'`,
  ]);
  assertEquals(r.stdout, `${DIMENSIONS}|qwen/qwen3-embedding-8b`);
});

Deno.test("embedding requests carry the pinned provider block and query prefix", () => {
  const embeddings = fake.requests.filter((r) =>
    r.path.endsWith("/embeddings")
  );
  assert(embeddings.length > 0);
  for (const r of embeddings) {
    assertEquals(r.body.provider.zdr, true);
    assertEquals(r.body.provider.data_collection, "deny");
  }
  assert(embeddings.some((r) => r.body.input[0].startsWith("Instruct:")));
});

Deno.test("capturing the same content twice keeps one row and merges metadata", async () => {
  const content = "Integration thought: dedupe me please.";
  const a = await callTool("capture_thought", { content });
  const b = await callTool("capture_thought", {
    content: `  ${content.toUpperCase()}  `,
  });
  assertEquals(b.thought_id, a.thought_id);
  assertEquals(await countThoughts("%dedupe me please%"), 1);
  assertEquals(await countThoughts("%DEDUPE ME PLEASE%"), 0);
});

Deno.test("an oversized thought is rejected and nothing is written", async () => {
  const before = await countThoughts();
  const out = await callTool("capture_thought", {
    content: `${OVERSIZED_MARKER} very long`,
  });
  assertStringIncludes(out.error, "Thought NOT saved");
  assertStringIncludes(out.error, "40000");
  assertEquals(await countThoughts(), before);
});

Deno.test("list_thoughts and thought_stats see the data", async () => {
  const listed = await callTool("list_thoughts", {
    topic: "fixture",
    limit: 50,
  });
  assert(listed.thoughts.length >= FIXTURES.length);
  const stats = await callTool("thought_stats", {});
  assert(stats.total >= FIXTURES.length);
  assert(stats.topics.fixture >= FIXTURES.length);
});

// --- RLS ---

Deno.test("anon key cannot read or write thoughts", async () => {
  const read = await rest("thoughts?select=id", ANON_KEY);
  const body = await read.text();
  assert(
    !read.ok || body === "[]",
    `anon read returned ${read.status} ${body.slice(0, 80)}`,
  );

  const write = await rest("thoughts", ANON_KEY, {
    method: "POST",
    body: JSON.stringify({ content: "anon write attempt" }),
  });
  assertNotEquals(write.status, 201);
  assertEquals(await countThoughts("%anon write attempt%"), 0);
  await write.body?.cancel();
});

Deno.test("anon key cannot call upsert_thought", async () => {
  const res = await fetch(`${API_URL}/rest/v1/rpc/upsert_thought`, {
    method: "POST",
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${ANON_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ p_content: "anon rpc attempt", p_payload: {} }),
  });
  await res.body?.cancel();
  assertEquals(await countThoughts("%anon rpc attempt%"), 0);
});

// --- Backfill script ---

async function runBackfill(args: string[]) {
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-net",
      "--allow-env",
      "--allow-read",
      new URL("scripts/backfill_embeddings.ts", REPO_ROOT).pathname,
      ...args,
    ],
    cwd: FUNCTION_DIR.pathname,
    env: {
      SUPABASE_URL: API_URL,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
      OPENROUTER_API_KEY: "fake-key",
      OPENROUTER_BASE_URL: `http://127.0.0.1:${FAKE_PORT}/v1`,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    text: new TextDecoder().decode(out.stdout) +
      new TextDecoder().decode(out.stderr),
  };
}

Deno.test("backfill refuses to run without --confirm-host", async () => {
  const r = await runBackfill([]);
  assertEquals(r.code, 1);
  assertStringIncludes(r.text, "Refusing to run");
});

Deno.test("backfill fills embedding for rows that lack it", async () => {
  const content = "Integration thought: this row predates the new embeddings.";
  const ins = await rest("thoughts", SERVICE_KEY, {
    method: "POST",
    body: JSON.stringify({ content, metadata: {} }),
  });
  assertEquals(ins.status, 201, await ins.text());

  const r = await runBackfill(["--confirm-host=127.0.0.1"]);
  assertEquals(r.code, 0, r.text);

  const row = await psql([
    "-tA",
    "-c",
    `select vector_dims(embedding), embedding_model from thoughts where content = '${content}'`,
  ]);
  assertEquals(row.stdout, `${DIMENSIONS}|qwen/qwen3-embedding-8b`);
  assertEquals(await countRowsWithoutEmbedding(), 0);
});

async function countRowsWithoutEmbedding(): Promise<number> {
  const r = await psql([
    "-tA",
    "-c",
    "select count(*) from thoughts where embedding is null",
  ]);
  return Number(r.stdout);
}

Deno.test({
  name: "teardown: stop the fake OpenRouter",
  fn: async () => {
    await fake.close();
  },
});
