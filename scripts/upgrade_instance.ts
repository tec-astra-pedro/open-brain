// Upgrades an existing Open Brain (OpenAI embeddings) to the current schema,
// embeddings and edge function. Interactive; see docs/upgrading.md.
//
//   deno run -A scripts/upgrade_instance.ts --project=<ref> --check   (read-only)
//   deno run -A scripts/upgrade_instance.ts --project=<ref>
//
// Safe to run again after a failure: it looks at the database and resumes.
// The old version keeps working until the cutover step.
// Prints counts and object names only, never thought text or keys.

import { createClient } from "npm:@supabase/supabase-js@2.47.10";
import {
  embed,
  EMBEDDING_MODEL,
} from "../supabase/functions/open_brain_mcp/embeddings.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const FUNCTION_SOURCE = `${ROOT}supabase/functions/open_brain_mcp`;
const KNOWN_SLUGS = ["open-brain-mcp", "open_brain_mcp"];
const NO_ROW = "00000000-0000-0000-0000-000000000000";

function fail(message: string): never {
  console.error(`\nSTOPPED: ${message}`);
  Deno.exit(1);
}

function arg(name: string): string | undefined {
  return Deno.args.find((a) => a.startsWith(`--${name}=`))?.slice(
    name.length + 3,
  );
}

const ref = arg("project");
const checkOnly = Deno.args.includes("--check");
// Integration tests only: run against a local stack, without prompts or deploy.
const localWorkdir = arg("local-workdir");

if (!localWorkdir && !/^[a-z]{20}$/.test(ref ?? "")) {
  fail(
    "pass --project=<ref>, the 20-letter id in the project's dashboard URL.",
  );
}

const target = localWorkdir ? ["--workdir", localWorkdir] : [`--remote=${ref}`];
let accessToken = Deno.env.get("SUPABASE_ACCESS_TOKEN") ?? "";

// --- Prompts ---

function confirm(question: string, expected = "yes"): void {
  if (localWorkdir) return;
  const answer = prompt(`${question}\nType "${expected}" to continue:`);
  if (answer?.trim() !== expected) {
    fail("not confirmed; nothing more was done.");
  }
}

async function promptHidden(label: string): Promise<string> {
  await Deno.stdout.write(new TextEncoder().encode(`${label}: `));
  const chunk = new Uint8Array(4096);
  let value = "";
  Deno.stdin.setRaw(true);
  try {
    while (true) {
      const n = await Deno.stdin.read(chunk);
      if (n === null) return value.trim();
      for (const ch of new TextDecoder().decode(chunk.subarray(0, n))) {
        if (ch === "\r" || ch === "\n") return value.trim();
        if (ch === "\u0003") fail("cancelled.");
        if (ch === "\u007f") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    }
  } finally {
    Deno.stdin.setRaw(false);
    console.log();
  }
}

// --- Supabase CLI ---

async function supabase(args: string[]) {
  const out = await new Deno.Command("supabase", {
    args: [...args, "--agent", "no"],
    env: accessToken ? { SUPABASE_ACCESS_TOKEN: accessToken } : {},
    stdin: "null",
  }).output().catch(() => fail("the Supabase CLI is not installed."));
  return {
    ok: out.success,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr).trim(),
  };
}

async function supabaseOrFail(what: string, args: string[]): Promise<string> {
  const r = await supabase(args);
  if (!r.ok) fail(`${what} failed.\n${r.stderr}`);
  return r.stdout;
}

// deno-lint-ignore no-explicit-any
async function query(sql: string): Promise<any[]> {
  const readOnly = localWorkdir ? [] : ["--read-only"];
  return JSON.parse(
    await supabaseOrFail("Reading the database", [
      "db",
      "query",
      sql,
      ...target,
      ...readOnly,
      "-o",
      "json",
    ]),
  );
}

async function applySql(what: string, sql: string): Promise<void> {
  if (localWorkdir) {
    // The CLI runs multi-statement files on hosted projects but not locally.
    const out = await new Deno.Command("psql", {
      args: [Deno.env.get("IT_DB_URL")!, "-v", "ON_ERROR_STOP=1", "-qc", sql],
    }).output();
    if (!out.success) {
      fail(`${what} failed.\n${new TextDecoder().decode(out.stderr)}`);
    }
    return;
  }
  const file = await Deno.makeTempFile({ suffix: ".sql" });
  try {
    await Deno.writeTextFile(file, sql);
    await supabaseOrFail(what, ["db", "query", ...target, "--yes", "-f", file]);
  } finally {
    await Deno.remove(file);
  }
}

const schemaFile = (name: string) =>
  Deno.readTextFile(`${ROOT}supabase/schema/${name}.sql`);

// --- Inspecting the database ---

type State = {
  embedding: string | null;
  v2: boolean;
  fingerprint: boolean;
  upsert: boolean;
  halfvec: boolean;
  total: number;
  match_signatures: string[];
  other_objects: string[];
};

async function readState(): Promise<State> {
  const [table] = await query(
    "select to_regclass('public.thoughts') is not null as found",
  );
  if (!table.found) fail("this project has no public.thoughts table.");
  const [state] = await query(`
    with cols as (
      select attname, replace(format_type(atttypid, atttypmod), 'extensions.', '') as type
      from pg_attribute
      where attrelid = 'public.thoughts'::regclass and attnum > 0 and not attisdropped
    ), fns as (
      select proname, prosrc,
             replace(pg_get_function_identity_arguments(oid), 'extensions.', '') as args
      from pg_proc where pronamespace = 'public'::regnamespace
        and prokind = 'f'
        and not exists (select 1 from pg_depend d where d.objid = pg_proc.oid and d.deptype = 'e')
    )
    select
      (select type from cols where attname = 'embedding') as embedding,
      exists (select 1 from cols where attname = 'embedding_v2') as v2,
      exists (select 1 from cols where attname = 'content_fingerprint') as fingerprint,
      exists (select 1 from fns where proname = 'upsert_thought') as upsert,
      exists (select 1 from pg_type where typname = 'halfvec') as halfvec,
      (select count(*)::int from public.thoughts) as total,
      (select coalesce(json_agg(args), '[]') from fns where proname = 'match_thoughts') as match_signatures,
      (select coalesce(json_agg(item order by item), '[]') from (
        select 'database function ' || proname as item from fns
        where proname not in ('match_thoughts', 'match_thoughts_v2', 'upsert_thought',
                              'get_thought_stats', 'update_updated_at')
          and prosrc ~* 'thoughts'
        union all
        select 'view ' || viewname from pg_views
        where schemaname = 'public' and definition ~* 'thoughts'
        union all
        select 'access policy "' || policyname || '" on thoughts' from pg_policies
        where schemaname = 'public' and tablename = 'thoughts'
          and policyname <> 'Service role full access'
        union all
        select 'trigger ' || tgname || ' on thoughts' from pg_trigger
        where tgrelid = 'public.thoughts'::regclass and not tgisinternal
          and tgname <> 'thoughts_updated_at'
      ) o) as other_objects`);
  return state;
}

function schemaStage(s: State): "old" | "current" {
  if (s.embedding === "halfvec(4096)" && !s.v2) return "current";
  if (s.embedding !== "vector(1536)") {
    fail(
      `thoughts.embedding is ${
        s.embedding ?? "missing"
      }; expected vector(1536).`,
    );
  }
  if (!s.halfvec) {
    fail("pgvector is older than 0.7 (no halfvec type); upgrade it first.");
  }
  if (s.fingerprint !== s.upsert) {
    fail("content_fingerprint and upsert_thought must both exist, or neither.");
  }
  const expected =
    "query_embedding vector, match_threshold double precision, match_count integer, filter jsonb";
  if (s.match_signatures.length !== 1 || s.match_signatures[0] !== expected) {
    fail(
      `match_thoughts has been customized: ${
        s.match_signatures.join(" | ") || "not found"
      }`,
    );
  }
  return "old";
}

// --- 1. Check ---

console.log("\n1. Checking the instance (read-only)");
let slug = "";
let projectName = "local test stack";
let otherFunctions: string[] = [];
if (!localWorkdir) {
  if (!accessToken) {
    accessToken = await promptHidden(
      "Supabase access token of the project's owner (Enter = use your own CLI login)",
    );
  }
  const projects = JSON.parse(
    await supabaseOrFail("Signing in", ["projects", "list", "-o", "json"]),
  ) as { ref?: string; id: string; name: string }[];
  const project = projects.find((p) => (p.ref ?? p.id) === ref);
  if (!project) fail(`this Supabase login cannot see project ${ref}.`);
  projectName = project.name;

  const slugs = (JSON.parse(
    await supabaseOrFail("Listing functions", [
      "functions",
      "list",
      ...target,
      "-o",
      "json",
    ]),
  ) as { slug: string }[]).map((f) => f.slug);
  const candidates = arg("function")
    ? slugs.filter((s) => s === arg("function"))
    : slugs.filter((s) => KNOWN_SLUGS.includes(s));
  if (candidates.length !== 1) {
    fail(
      `cannot tell which function is Open Brain (found: ${
        slugs.join(", ") || "none"
      }). Pass --function=<name>.`,
    );
  }
  slug = candidates[0];
  otherFunctions = slugs.filter((s) => s !== slug).map((s) =>
    `edge function ${s}`
  );

  const secrets = (JSON.parse(
    await supabaseOrFail("Listing secret names", [
      "secrets",
      "list",
      ...target,
      "-o",
      "json",
    ]),
  ) as { name: string }[]).map((s) => s.name);
  for (const name of ["MCP_ACCESS_KEY", "OPENROUTER_API_KEY"]) {
    if (!secrets.includes(name)) fail(`function secret ${name} is not set.`);
  }
}

const state = await readState();
const stage = schemaStage(state);
const custom = [...otherFunctions, ...state.other_objects];
console.log(`   Project:    ${projectName} ${ref ?? ""}`);
if (slug) {
  console.log(`   Function:   ${slug} (the name and URL stay the same)`);
}
console.log(`   Thoughts:   ${state.total}`);
console.log(
  `   Schema:     ${
    stage === "old" ? "old (OpenAI embeddings), needs the upgrade" : "current"
  }`,
);
if (custom.length > 0) {
  console.log("   Not part of the standard Open Brain:");
  for (const item of custom) console.log(`     - ${item}`);
  console.log(
    "   Anything here that reads or writes thoughts.embedding, or calls\n" +
      "   match_thoughts, will break after the upgrade until it is updated.",
  );
}
if (checkOnly) {
  console.log("\nCheck finished. Nothing was changed.");
  Deno.exit(0);
}

if (!localWorkdir) {
  const dirty = await new Deno.Command("git", {
    args: ["-C", ROOT, "status", "--porcelain", "--", "supabase", "scripts"],
  }).output();
  if (!dirty.success || dirty.stdout.length > 0) {
    fail("this checkout has uncommitted changes; they would be deployed.");
  }
}
if (custom.length > 0) confirm("Have you checked the items listed above?");
confirm(`Upgrade "${projectName}"?`, ref);

// --- 2. Keys ---

console.log("\n2. Keys");
let supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
let serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
let openRouterKey = Deno.env.get("OPENROUTER_API_KEY") ?? "";
if (!localWorkdir) {
  supabaseUrl = `https://${ref}.supabase.co`;
  const keys = JSON.parse(
    await supabaseOrFail("Reading the project's API keys", [
      "projects",
      "api-keys",
      ...target,
      "--reveal",
      "-o",
      "json",
    ]),
  ) as { name: string; type: string; api_key?: string }[];
  serviceKey = (keys.find((k) => k.name === "service_role") ??
    keys.find((k) => k.type === "secret"))?.api_key ?? "";
  if (!serviceKey) fail("no service_role or secret key found for the project.");
  openRouterKey = await promptHidden("The owner's OpenRouter API key");
}
await embed(openRouterKey, ["connection test"], "document").catch((e) =>
  fail(`the OpenRouter key does not work for ${EMBEDDING_MODEL}.\n${e.message}`)
);
const db = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false },
});
console.log("   OpenRouter and Supabase keys found; nothing is stored.");

// --- Steps ---

async function backup(): Promise<string> {
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "");
  const base = localWorkdir ?? `${Deno.env.get("HOME")}/open-brain-upgrades`;
  const dir = `${base}/${ref ?? "local"}-${stamp}`;
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  for (
    const [file, flags] of [
      ["schema.sql", []],
      ["data.sql", ["--data-only"]],
    ] as [string, string[]][]
  ) {
    const path = `${dir}/${file}`;
    await supabaseOrFail(`Backing up ${file} (is Docker running?)`, [
      "db",
      "dump",
      ...target,
      ...flags,
      "-f",
      path,
    ]);
    await Deno.chmod(path, 0o600);
    const text = await Deno.readTextFile(path);
    if (state.total > 0 && !text.includes('"thoughts"')) {
      fail(`the backup file ${path} does not contain the thoughts table.`);
    }
  }
  if (!localWorkdir) {
    // The old function source is needed, with the dump, to go back.
    await Deno.mkdir(`${dir}/supabase`);
    await supabaseOrFail("Saving the current function", [
      "functions",
      "download",
      slug,
      ...target,
      "--use-api",
      "--workdir",
      dir,
    ]);
  }
  return dir;
}

// The REST API caches the schema; wait until it sees the column (and, after the
// cutover, the new match_thoughts) before anything uses it.
async function waitForApi(column: string, rpc: boolean): Promise<void> {
  let last = "";
  for (let i = 0; i < 60; i++) {
    const write = await db.from("thoughts").update({ [column]: null })
      .eq("id", NO_ROW);
    const search = rpc
      ? await db.rpc("match_thoughts", {
        query_embedding: [1, ...new Array(4095).fill(0)],
        match_count: 1,
      })
      : { error: null };
    last = (write.error ?? search.error)?.message ?? "";
    if (!last) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail(`the API has not picked up the new schema: ${last}`);
}

async function backfill(column: string): Promise<void> {
  const { success } = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-net",
      "--allow-env",
      `${ROOT}scripts/backfill_embeddings.ts`,
      `--confirm-host=${new URL(supabaseUrl).hostname}`,
      `--column=${column}`,
    ],
    env: {
      SUPABASE_URL: supabaseUrl,
      SUPABASE_SERVICE_ROLE_KEY: serviceKey,
      OPENROUTER_API_KEY: openRouterKey,
    },
    stdin: "null",
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!success) fail("some thoughts were not embedded. Run this script again.");
}

async function deploy(): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    const dest = `${dir}/supabase/functions/${slug}`;
    await Deno.mkdir(dest, { recursive: true });
    for await (const entry of Deno.readDir(FUNCTION_SOURCE)) {
      if (entry.isFile) {
        await Deno.copyFile(
          `${FUNCTION_SOURCE}/${entry.name}`,
          `${dest}/${entry.name}`,
        );
      }
    }
    await supabaseOrFail(
      "Deploying the function (search and capture are down: run this script again now)",
      [
        "functions",
        "deploy",
        slug,
        ...target,
        "--no-verify-jwt",
        "--import-map",
        `${dest}/deno.json`,
        "--workdir",
        dir,
        "--yes",
      ],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

if (stage === "old") {
  console.log("\n3. Backing up");
  const dir = await backup();
  console.log(
    `   Saved to ${dir}\n   It contains all of the owner's thoughts.`,
  );

  console.log("\n4. Adding the new columns (the old version keeps working)");
  const files = [
    ...(state.fingerprint ? [] : ["5_deduplication"]),
    "6_get_thought_stats_function",
    "7_qwen3_embeddings",
  ];
  const sql = await Promise.all(files.map(schemaFile));
  await applySql(
    "Adding the new columns",
    ["begin;", "set local search_path = public, extensions;", ...sql, "commit;"]
      .join("\n"),
  );
  await waitForApi("embedding_v2", false);

  console.log(
    "\n5. Re-embedding every thought (the old version keeps working)",
  );
  await backfill("embedding_v2");

  console.log("\n6. Cutover");
  confirm(
    "Search and capture will be down for under a minute. After this, going back\n" +
      "means restoring the backup.",
  );
  await applySql(
    "The cutover (it was rolled back; the old version still works)",
    await schemaFile("8_drop_openai_embeddings"),
  );
} else {
  console.log(
    "\nThe schema is already current; finishing the remaining steps.",
  );
}

if (!localWorkdir) {
  await deploy();
  console.log(`   Deployed ${slug}.`);
}
await waitForApi("embedding", true);

console.log("\n7. Catching up on thoughts captured during the upgrade");
await backfill("embedding");

// --- Verify ---

console.log("\n8. Verifying");
const after = await readState();
const [counts] = await query(`
  select count(*) filter (where embedding is null)::int as missing,
         count(*) filter (where embedding_model is distinct from '${EMBEDDING_MODEL}')::int as wrong_model
  from public.thoughts`);
const problems: string[] = [];
if (schemaStage(after) !== "current") {
  problems.push("the schema is not current");
}
if (after.total < state.total) {
  problems.push(`${state.total} thoughts before, ${after.total} now`);
}
if (counts.missing) problems.push(`${counts.missing} without an embedding`);
if (counts.wrong_model) {
  problems.push(`${counts.wrong_model} with another model`);
}
if (after.match_signatures.length !== 1) {
  problems.push(`${after.match_signatures.length} versions of match_thoughts`);
}
if (!localWorkdir) {
  const res = await fetch(`${supabaseUrl}/functions/v1/${slug}`, {
    method: "HEAD",
  });
  if (res.status !== 200) problems.push(`the function answers ${res.status}`);
}
if (problems.length > 0) fail(`problems found: ${problems.join("; ")}`);
console.log(
  `   ${after.total} thoughts, all embedded with ${EMBEDDING_MODEL}.`,
);
console.log(
  "\nDone. Now ask their AI app to search for something, and to save a test thought.",
);
Deno.exit(0);
