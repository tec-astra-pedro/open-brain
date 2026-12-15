// Embedding settings shared by the MCP server and the backfill script.
// Stored vectors are only comparable when produced with the same model and settings.

export const EMBEDDING_MODEL = "qwen/qwen3-embedding-8b";
export const EMBEDDING_DIMENSIONS = 4096;
// Inputs above this many tokens (as counted by the provider) are rejected.
export const MAX_EMBEDDING_TOKENS = 32767;
export const DEFAULT_MATCH_THRESHOLD = 0.35;

export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

// OPENROUTER_BASE_URL overrides the provider endpoint (used to point tests at a
// fake server). Read on each call so it can change without a restart.
export function openRouterBaseUrl(): string {
  return (Deno.env.get("OPENROUTER_BASE_URL") || DEFAULT_OPENROUTER_BASE_URL)
    .replace(/\/$/, "");
}

// Queries (not documents) are embedded with this instruction prefix.
const QUERY_INSTRUCTION =
  "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ";

// Only bf16 providers that do not train on or retain data; no fallback to other providers.
export const PROVIDER = {
  order: ["Nebius", "PrimeIntellect"],
  allow_fallbacks: false,
  quantizations: ["bf16"],
  data_collection: "deny",
  zdr: true,
};

export class EmbeddingTooLongError extends Error {
  constructor(readonly tokens: number) {
    super(`Input is ${tokens} tokens; the limit is ${MAX_EMBEDDING_TOKENS}.`);
    this.name = "EmbeddingTooLongError";
  }
}

type EmbeddingsResponse = {
  data: Array<{ index?: number; embedding: number[] }>;
  usage?: { prompt_tokens?: number };
};

// Returns one 4096-dimension, already-normalized vector per input text, in input order.
export async function embed(
  apiKey: string,
  texts: string[],
  kind: "query" | "document",
): Promise<number[][]> {
  const input = kind === "query"
    ? texts.map((t) => QUERY_INSTRUCTION + t)
    : texts;

  const r = await fetch(`${openRouterBaseUrl()}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: EMBEDDING_MODEL, input, provider: PROVIDER }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    // Inputs beyond the provider's own context window are rejected with a 400 that
    // states the token count; report them the same way as inputs over our limit.
    const overflow = r.status === 400
      ? body.match(/contains at least (\d+) input tokens/)
      : null;
    if (overflow && texts.length === 1) {
      throw new EmbeddingTooLongError(Number(overflow[1]));
    }
    throw new Error(`OpenRouter embeddings failed: ${r.status} ${body}`);
  }

  const d = await r.json() as EmbeddingsResponse;
  if (!Array.isArray(d.data) || d.data.length !== texts.length) {
    throw new Error(
      `OpenRouter embeddings returned ${
        d.data?.length ?? 0
      } vectors for ${texts.length} inputs`,
    );
  }
  const vectors = [...d.data]
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((x) => x.embedding);
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding has ${v?.length} dimensions; expected ${EMBEDDING_DIMENSIONS}`,
      );
    }
  }

  if (texts.length === 1) {
    const tokens = d.usage?.prompt_tokens;
    if (tokens === undefined) {
      console.warn("OpenRouter embeddings response has no usage.prompt_tokens");
    } else if (tokens > MAX_EMBEDDING_TOKENS) {
      throw new EmbeddingTooLongError(tokens);
    }
  }
  return vectors;
}
