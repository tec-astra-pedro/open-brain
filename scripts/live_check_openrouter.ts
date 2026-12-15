// Manual check of the real OpenRouter embeddings contract, using made-up text.
// Run by hand before changing the embedding model, provider settings or token limit.
// Not part of CI. Sends a few small requests and one oversized request that the
// provider rejects.
//
//   deno run --allow-net --allow-env --env-file=<file with OPENROUTER_API_KEY> \
//     scripts/live_check_openrouter.ts

import {
  embed,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingTooLongError,
  MAX_EMBEDDING_TOKENS,
  openRouterBaseUrl,
  PROVIDER,
} from "../supabase/functions/open_brain_mcp/embeddings.ts";

const apiKey = Deno.env.get("OPENROUTER_API_KEY");
if (!apiKey) {
  console.error("Missing environment variable OPENROUTER_API_KEY");
  Deno.exit(1);
}

let failures = 0;
function report(name: string, ok: boolean, detail = ""): void {
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`,
  );
  if (!ok) failures++;
}

const SAMPLE = "The lighthouse keeper catalogued seashells every Sunday.";

// 1. Raw request with the pinned provider block: routes, returns usage and a provider name.
const raw = await fetch(`${openRouterBaseUrl()}/embeddings`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    model: EMBEDDING_MODEL,
    input: [SAMPLE],
    provider: PROVIDER,
  }),
});
if (raw.status === 401) {
  console.error("OpenRouter rejected the key (401): it is invalid or expired.");
  Deno.exit(1);
}
const rawBody = await raw.json().catch(() => ({}));
report(
  "pinned providers serve the request (data_collection=deny, zdr=true)",
  raw.ok,
  raw.ok
    ? `provider: ${rawBody.provider ?? "unreported"}`
    : `HTTP ${raw.status}`,
);
if (raw.ok) {
  const vec: number[] = rawBody.data?.[0]?.embedding ?? [];
  report(
    `vector has ${EMBEDDING_DIMENSIONS} dimensions`,
    vec.length === EMBEDDING_DIMENSIONS,
    `got ${vec.length}`,
  );
  const norm = Math.sqrt(vec.reduce((n, x) => n + x * x, 0));
  report(
    "vector is normalized",
    Math.abs(norm - 1) < 1e-3,
    `norm ${norm.toFixed(5)}`,
  );
  const tokens = rawBody.usage?.prompt_tokens;
  report(
    "usage.prompt_tokens is present",
    typeof tokens === "number",
    `${tokens}`,
  );
}

// 2. Through Open Brain's own helper: query and document kinds both work.
try {
  const [doc] = await embed(apiKey, [SAMPLE], "document");
  const [qry] = await embed(apiKey, [SAMPLE], "query");
  const cos = doc.reduce((n, x, i) => n + x * qry[i], 0);
  report(
    "embed() works for document and query kinds",
    true,
    `cosine ${cos.toFixed(3)}`,
  );
} catch (err) {
  report(
    "embed() works for document and query kinds",
    false,
    (err as Error).message.slice(0, 200),
  );
}

// 3. An input over the limit is rejected as too long (retried on provider rate limits).
{
  const name = `input over ${MAX_EMBEDDING_TOKENS} tokens is rejected`;
  // About one token per repetition, just above the limit.
  const tooLong = "seashell ".repeat(MAX_EMBEDDING_TOKENS / 2 + 500);
  let ok = false;
  let detail = "no attempt";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await embed(apiKey, [tooLong], "document");
      detail = "no error";
      break;
    } catch (err) {
      if (err instanceof EmbeddingTooLongError) {
        ok = true;
        detail = `${err.tokens} tokens`;
        break;
      }
      const msg = (err as Error).message;
      detail = msg.slice(0, 200);
      if (!msg.includes(" 429 ")) break;
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  report(name, ok, detail);
}

console.log(
  failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`,
);
Deno.exit(failures === 0 ? 0 : 1);
