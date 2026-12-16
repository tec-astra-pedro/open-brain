# ADR 0001: Switch embeddings to Qwen3-Embedding-8B

- Status: Accepted
- Date: 2026-12-15

## Context

Open Brain embedded thoughts with `openai/text-embedding-3-small` (1536 dimensions), stored as
`vector(1536)` with an HNSW index, and searched with a cosine threshold of 0.2.

Two goals drive the change:

1. Larger thoughts. text-embedding-3-small accepts at most 8,191 tokens per input.
2. One embedding model across Pedro's systems. A self-hosted Qwen3-Embedding-8B runs on his AMD
   Halo, and a planned personal RAG system will use the same model. Stored vectors are only
   interchangeable if every system uses the same model and settings.

Measured before deciding (2026-12-15):

- Corpus: 1,170 thoughts, median 1,046 characters, longest about 9k tokens.
- Retrieval evaluation, 20 known-item and 5 negative queries, exact cosine over the whole corpus:

  | Metric | text-embedding-3-small | qwen3-embedding-8b |
  |---|---|---|
  | hit@1 | 80% | 75% |
  | hit@5 / hit@10 | 100% / 100% | 100% / 100% |
  | MRR | 0.879 | 0.839 |
  | weakest true match | 0.352 | 0.414 |
  | strongest negative | 0.302 | 0.342 |

  Qwen is on par for retrieval: the hit@1 gap is one query in 20. The change is justified by
  the goals above, not by better search quality.
- OpenRouter live tests: vectors are 4,096 dimensions and already L2-normalized;
  `usage.prompt_tokens` is returned and counts the appended end-of-text token; Nebius and
  PrimeIntellect (both bf16) agree to cosine 0.99992, the same as one provider's run-to-run
  noise; rounding to 16-bit floats changes cosine by less than 1e-6.

## Decision

- Model: `qwen/qwen3-embedding-8b` via OpenRouter, with the provider block
  `{"order": ["Nebius", "PrimeIntellect"], "allow_fallbacks": false, "quantizations": ["bf16"],
  "data_collection": "deny", "zdr": true}`.
- Documents are embedded raw. Queries are prefixed with
  `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: `.
- Store the full 4096 dimensions as `halfvec(4096)` in a new column `embedding_v2`, next to the
  old `embedding`, with no vector index: search is an exact scan through `match_thoughts_v2`.
- Record the producing model per row in `embedding_model`.
- Maximum input: 32,767 tokens, the limit of the Halo deployment. Open Brain enforces it from
  `usage.prompt_tokens`, because some providers accept more (Nebius allows 40,960).
- Default search threshold: 0.35.
- The embedding settings live in one module, `supabase/functions/open_brain_mcp/embeddings.ts`,
  shared by the server and the backfill script.

## Alternatives considered

- Shortening vectors to 1024 or 2048 dimensions to fit an HNSW index: no provider supports a
  `dimensions` parameter, and an index is not needed at this size.
- Binary quantization (HNSW over `binary_quantize(embedding)::bit(4096)` plus re-ranking):
  deferred. It adds a two-step query, candidate-count tuning and filtered-search under-return,
  for speed that is not needed until tens of thousands of rows. It can be added later as one
  migration without re-embedding.
- `vector(4096)`: twice the storage of `halfvec` for no measurable accuracy gain.
- Altering the existing column in place: would leave search broken during the backfill and
  make rollback a database restore.

## Consequences

- Exact scan of about 1,200 rows of 8 KB vectors: milliseconds today; revisit indexing (binary
  quantization) if search latency becomes noticeable.
- A thought over 32,767 tokens is rejected and not saved; the client gets an error giving the
  token count.
- Rollback: redeploy the previous function version. Thoughts captured after cutover have no
  OpenAI embedding until re-embedded with the old model.
- The old `embedding` column, its HNSW index and `match_thoughts` are dropped in a later
  migration once the new path has run cleanly for a week.
- Update, 2026-12-15: migration `8_drop_openai_embeddings.sql` was brought forward to the day of
  the cutover, so a second instance could start from a clean schema (`supabase/schema.sql`).
  It drops the OpenAI path and renames `embedding_v2` to `embedding` and `match_thoughts_v2` to
  `match_thoughts`. From then on, rollback means restoring a backup.
- Thought text is now sent to Nebius or PrimeIntellect, which OpenRouter classifies as no
  training and zero data retention, instead of OpenAI.
- Any future embedding source (the Halo, the RAG system) must produce matching vectors before
  its output is mixed with these; that check is out of scope here.

## Local verification

Run on a local Supabase stack restored from a production dump taken 2026-12-15 (production was only read).

- Restore: 1,171 rows remotely and locally; all 1,171 had a 1536-dim embedding; `match_thoughts` returned a row's own embedding first with similarity 1.00000.
- Migration `7_qwen3_embeddings.sql`: applied twice without errors; `embedding_v2 halfvec(4096)` and `embedding_model` present; the old column, index and `match_thoughts` unchanged.
- Backfill: refused to run without `--confirm-host` (exit 1); the run against the local stack embedded 1,171 of 1,171 rows with 0 failures in about 168 s; 0 rows left with a null `embedding_v2`; the second run processed 0 rows. PostgREST accepted `number[]` for `halfvec(4096)` updates and RPC parameters.
- End-to-end via `supabase functions serve` and JSON-RPC: `tools/list` returned the 6 tools; `search_thoughts`, `search` and `fetch` returned results whose `structuredContent` matched their output schemas (top similarity 0.69 for a query taken from a stored thought).
- `capture_thought` with a short sentence stored `embedding_v2` (4096 dims) and `embedding_model = qwen/qwen3-embedding-8b`, with the old `embedding` NULL.
- `capture_thought` with texts of 33,891, 38,891 and 40,961 tokens was rejected with the token count and the 32,767 limit; the row count stayed unchanged each time. Above 40,960 tokens the provider itself rejects the input with an HTTP 400; that case is mapped to the same error.
- OpenRouter usage for the whole key at the end of the run: $0.016.
