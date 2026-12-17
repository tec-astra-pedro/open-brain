// Runs scripts/upgrade_instance.ts against old-schema databases on the local
// stack. Deploying and the hosted-only checks are skipped in local mode.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { API_URL, DB_URL, FAKE_PORT, SERVICE_KEY } from "./env.ts";
import { OVERSIZED_MARKER, startFakeOpenRouter } from "./fake_openrouter.ts";

const REPO_ROOT = new URL("../../../../../", import.meta.url).pathname;
const SNAPSHOT =
  `${REPO_ROOT}supabase/functions/open_brain_mcp/tests/integration/schema_snapshot.sql`;
const WORKDIR = Deno.env.get("IT_WORKDIR")!;
const FRESH = (await Deno.readTextFile(Deno.env.get("IT_FRESH_SNAPSHOT")!))
  .trim();

async function psql(...args: string[]): Promise<string> {
  const out = await new Deno.Command("psql", {
    args: [DB_URL, "-v", "ON_ERROR_STOP=1", "-qtA", ...args],
    env: { PGOPTIONS: "-c search_path=public,extensions" },
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout).trim();
}

const snapshot = () => psql("-f", SNAPSHOT);

// The schema from the OB1 guide: files 1-4, and 5 if its dedup step was done.
async function oldInstance(lastFile: 4 | 5, rows: string[]): Promise<void> {
  await psql("-f", `${REPO_ROOT}scripts/lib/reset_local_schema.sql`);
  const files = [
    "1_thoughts_table",
    "2_semantic_search_function",
    "3_row_level_security",
    "4_grant_service_role_access",
    "5_deduplication",
  ].slice(0, lastFile);
  for (const f of files) {
    await psql("-f", `${REPO_ROOT}supabase/schema/${f}.sql`);
  }
  for (const content of rows) {
    await psql(
      "-c",
      `insert into thoughts (content, embedding, metadata)
       values ('${content}', array_fill(0.1, array[1536])::vector, '{"type":"idea"}')`,
    );
  }
}

async function upgrade(...extra: string[]) {
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      `${REPO_ROOT}scripts/upgrade_instance.ts`,
      `--local-workdir=${WORKDIR}`,
      ...extra,
    ],
    env: {
      SUPABASE_URL: API_URL,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
      OPENROUTER_API_KEY: "fake-key",
      OPENROUTER_BASE_URL: `http://127.0.0.1:${FAKE_PORT}/v1`,
    },
  }).output();
  return {
    code: out.code,
    text: new TextDecoder().decode(out.stdout) +
      new TextDecoder().decode(out.stderr),
  };
}

const ROWS = ["Synthetic one.", "Synthetic two.", "Synthetic three."];
const CONTENT =
  "select string_agg(content, '|' order by content) from thoughts";
const EMBEDDED =
  "select count(*) from thoughts where vector_dims(embedding) = 4096 and embedding_model = 'qwen/qwen3-embedding-8b'";

const fake = startFakeOpenRouter(FAKE_PORT);

for (const lastFile of [4, 5] as const) {
  Deno.test(`upgrade: guide schema up to file ${lastFile} ends identical to schema.sql`, async () => {
    await oldInstance(lastFile, ROWS);
    const content = await psql("-c", CONTENT);
    const r = await upgrade();
    assertEquals(r.code, 0, r.text);
    assertEquals(await snapshot(), FRESH);
    assertEquals(await psql("-c", CONTENT), content);
    assertEquals(await psql("-c", EMBEDDED), "3");
    assert(!r.text.includes("Synthetic"), "thought text was printed");
  });
}

Deno.test("upgrade: running it again on an upgraded instance changes nothing", async () => {
  const r = await upgrade();
  assertEquals(r.code, 0, r.text);
  assertStringIncludes(r.text, "already current");
  assertEquals(await snapshot(), FRESH);
  assertEquals(await psql("-c", EMBEDDED), "3");
});

Deno.test("upgrade: finishes thoughts captured by the old function around the cutover", async () => {
  await psql("-c", "insert into thoughts (content) values ('Synthetic late.')");
  const r = await upgrade();
  assertEquals(r.code, 0, r.text);
  assertEquals(await psql("-c", EMBEDDED), "4");
});

Deno.test("upgrade: --check changes nothing", async () => {
  await oldInstance(5, ROWS);
  const before = await snapshot();
  const r = await upgrade("--check");
  assertEquals(r.code, 0, r.text);
  assertStringIncludes(r.text, "needs the upgrade");
  assertEquals(await snapshot(), before);
});

Deno.test("upgrade: a customized match_thoughts stops it before any change", async () => {
  await oldInstance(5, ROWS);
  await psql(
    "-c",
    "create function match_thoughts(q text) returns int language sql as 'select 1'",
  );
  const before = await snapshot();
  const r = await upgrade();
  assertEquals(r.code, 1);
  assertStringIncludes(r.text, "match_thoughts has been customized");
  assertEquals(await snapshot(), before);
});

Deno.test("upgrade: a failed embedding stops it before the cutover, and it resumes", async () => {
  await oldInstance(5, [...ROWS, `${OVERSIZED_MARKER} text`]);
  const r = await upgrade();
  assertEquals(r.code, 1, r.text);
  assertStringIncludes(r.text, "Run this script again");
  // The old search path still works.
  assertEquals(
    await psql(
      "-c",
      "select count(*) from match_thoughts(array_fill(0.1, array[1536])::vector, 0.5)",
    ),
    "4",
  );
  await psql(
    "-c",
    "update thoughts set content = 'Fixed.' where content like 'OVER%'",
  );
  const again = await upgrade();
  assertEquals(again.code, 0, again.text);
  assertEquals(await snapshot(), FRESH);
  assertEquals(await psql("-c", EMBEDDED), "4");
});

Deno.test("upgrade: a view on the old column is reported and the cutover rolls back", async () => {
  await oldInstance(5, ROWS);
  await psql("-c", "create view my_view as select id, embedding from thoughts");
  const r = await upgrade();
  assertEquals(r.code, 1, r.text);
  assertStringIncludes(r.text, "view my_view");
  assertStringIncludes(r.text, "rolled back");
  assertEquals(
    await psql(
      "-c",
      "select count(*) from match_thoughts(array_fill(0.1, array[1536])::vector, 0.5)",
    ),
    "3",
  );
});

Deno.test({
  name: "teardown: stop the fake OpenRouter",
  fn: () => fake.close(),
});
