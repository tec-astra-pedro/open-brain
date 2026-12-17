// Fills thoughts.embedding / embedding_model for rows that do not have them yet.
// Re-runnable: only rows with a null embedding are processed.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... OPENROUTER_API_KEY=... \
//     deno run --allow-net --allow-env scripts/backfill_embeddings.ts --confirm-host=<host of SUPABASE_URL>
//
// --column=embedding_v2 fills that column instead (used by upgrade_instance.ts).
// Prints counts only, never thought text.

import { createClient } from "npm:@supabase/supabase-js@2.47.10";
import {
  embed,
  EMBEDDING_MODEL,
} from "../supabase/functions/open_brain_mcp/embeddings.ts";

const MAX_ROWS_PER_BATCH = 16;
const MAX_CHARS_PER_BATCH = 60_000;
const PAGE_SIZE = 64;
const MAX_ATTEMPTS = 3;

type Row = { id: string; content: string };

function requireEnv(name: string): string {
  const v = Deno.env.get(name);
  if (!v) {
    console.error(`Missing environment variable ${name}`);
    Deno.exit(1);
  }
  return v;
}

const supabaseUrl = requireEnv("SUPABASE_URL");
const serviceKey = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
const openRouterKey = requireEnv("OPENROUTER_API_KEY");

const confirmHost = Deno.args.find((a) => a.startsWith("--confirm-host="))
  ?.slice("--confirm-host=".length);
const targetHost = new URL(supabaseUrl).hostname;
if (!confirmHost || confirmHost !== targetHost) {
  console.error(
    `Refusing to run: pass --confirm-host=${targetHost} to confirm the target database.`,
  );
  Deno.exit(1);
}

const column = Deno.args.find((a) => a.startsWith("--column="))
  ?.slice("--column=".length) ?? "embedding";
if (!["embedding", "embedding_v2"].includes(column)) {
  console.error(`Unknown --column=${column}`);
  Deno.exit(1);
}

const supabase = createClient(supabaseUrl, serviceKey);

async function embedAndStore(rows: Row[]): Promise<void> {
  const vectors = await embed(
    openRouterKey,
    rows.map((r) => r.content),
    "document",
  );
  for (let i = 0; i < rows.length; i++) {
    const { error } = await supabase
      .from("thoughts")
      .update({ [column]: vectors[i], embedding_model: EMBEDDING_MODEL })
      .eq("id", rows[i].id);
    if (error) throw new Error(`update failed: ${error.message}`);
  }
}

// Splits rows into batches of at most MAX_ROWS_PER_BATCH rows and MAX_CHARS_PER_BATCH characters.
function toBatches(rows: Row[]): Row[][] {
  const batches: Row[][] = [];
  let current: Row[] = [];
  let chars = 0;
  for (const row of rows) {
    if (
      current.length > 0 &&
      (current.length >= MAX_ROWS_PER_BATCH ||
        chars + row.content.length > MAX_CHARS_PER_BATCH)
    ) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(row);
    chars += row.content.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function processBatch(batch: Row[]): Promise<string[]> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await embedAndStore(batch);
      return [];
    } catch (err) {
      console.warn(
        `Batch of ${batch.length} failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${
          (err as Error).message.slice(0, 200)
        }`,
      );
    }
  }
  const failed: string[] = [];
  for (const row of batch) {
    try {
      await embedAndStore([row]);
    } catch (err) {
      console.warn(
        `Row ${row.id} failed: ${(err as Error).message.slice(0, 200)}`,
      );
      failed.push(row.id);
    }
  }
  return failed;
}

let lastId = "";
let processed = 0;
const failedIds: string[] = [];

while (true) {
  // Keyset pagination by id so rows that keep failing are not fetched again in this run.
  let query = supabase
    .from("thoughts")
    .select("id, content")
    .is(column, null)
    .order("id", { ascending: true })
    .limit(PAGE_SIZE);
  if (lastId) query = query.gt("id", lastId);
  const { data, error } = await query;
  if (error) {
    console.error(`Failed to read rows: ${error.message}`);
    Deno.exit(1);
  }
  const rows = (data ?? []) as Row[];
  if (rows.length === 0) break;
  lastId = rows[rows.length - 1].id;

  for (const batch of toBatches(rows)) {
    failedIds.push(...await processBatch(batch));
    processed += batch.length;
    console.log(`Processed ${processed} rows (${failedIds.length} failed)`);
  }
}

console.log(
  `Done: ${processed} rows processed, ${
    processed - failedIds.length
  } embedded, ${failedIds.length} failed.`,
);
if (failedIds.length > 0) {
  console.log(`Failed row ids: ${failedIds.join(", ")}`);
  Deno.exit(1);
}
