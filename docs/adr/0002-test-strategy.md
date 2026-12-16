# ADR 0002: Two-layer test strategy (unit and integration)

- Status: Accepted
- Date: 2026-12-15

## Context

Until the `test/unit-tests` branch, Open Brain had no tests: CI ran only `deno check`. Past
regressions all passed type-checking and were found by hand: the `id` to `thought_id` mapping
(commit `7a1bc50`), drift between a tool's `outputSchema` and the `structuredContent` it
returns (the SDK does not validate this at runtime), HTTP HEAD returning 405 for Gemini, and
Claude Desktop's missing `Accept: text/event-stream` header.

The first suite (22 `deno test` tests, no network, no database) covers `embeddings.ts`, the
HTTP/auth layer and each tool's output schema. Measured coverage on 2026-12-15: 94% of lines
in `embeddings.ts`, 53% in `app.ts`, 58% overall. Almost all of the uncovered code is the
bodies of the six tool handlers and `extractMetadata`, which call Supabase and OpenRouter.

Two problems remain:

1. Handler logic is untested: which RPC is called with which parameters, the `id` to
   `thought_id` mapping in real handler output, error guidance, and the capture write path.
   `app.ts` creates its Supabase client and reads its environment variables at import time,
   so a test cannot substitute fakes.
2. Nothing automated exercises the database layer: SQL in `supabase/schema/`, PostgREST's
   handling of `halfvec(4096)`, RLS and grants, `upsert_thought` deduplication, and the full
   capture-then-search round trip. Today that is only covered by manual smoke tests.

Unit tests and integration tests answer different questions, so both are needed.

## Decision

### Layer 1: unit tests (handler logic, every PR)

- Refactor `app.ts` to export a factory, `createApp(deps)`, taking the Supabase client, the
  embedding function, the metadata extractor and the configuration (access key, citation base
  URL) as parameters. `index.ts` builds the real dependencies from the environment and calls
  `Deno.serve(createApp(deps).fetch)`. Behavior does not change.
- Test each of the six handlers with a hand-written fake Supabase client (record calls, return
  canned `{ data, error }`) and a fake embedder. Do not mock supabase-js internals.
- Cover at least: the RPC name and parameters for both search tools (including the default
  threshold and the filter), the `id` to `thought_id` mapping, `list_thoughts` filters, stats
  shaping, error and guidance paths, capture writing `embedding_v2` and `embedding_model`, and
  a too-long thought producing an error with no database write.
- Runs with `deno test --allow-env --allow-net=none` in the existing CI job.

### Layer 2: integration tests (real Postgres and edge runtime, every PR)

- A separate CI job starts a local Supabase stack (`supabase start`), applies
  `supabase/schema/1_` to `7_` in numeric order with `psql`, loads a small synthetic fixture
  set, serves the function with `supabase functions serve`, and calls the MCP endpoint over
  HTTP with JSON-RPC, as an MCP client would.
- OpenRouter is replaced by a fake server started by the test job. It serves
  `/embeddings` (fixed, deterministic 4096-dimension unit vectors keyed by input text, with a
  realistic `usage.prompt_tokens`, and an oversized input that returns the provider's 400) and
  `/chat/completions` (fixed metadata JSON). This requires one code change: the OpenRouter
  base URL becomes configurable through an environment variable, defaulting to
  `https://openrouter.ai/api/v1`, used by both `embeddings.ts` and `extractMetadata`.
- Cover at least: the upgrade files and `supabase/schema.sql` apply cleanly and produce identical
  schemas (files 1, 3, 4, 5 and 8 are one-time and are not expected to re-apply; the original
  wording here, "re-apply without error", was corrected on 2026-12-15); capture then search
  finds the captured thought; capturing the same content twice merges into one row; RLS
  denies the anon key; `halfvec(4096)` round-trips through PostgREST for both the RPC
  parameter and the column update; the backfill script fills `embedding_v2` and refuses to run
  without `--confirm-host`.
- Fixtures are synthetic only. The repository is public; no production data, dumps or real
  thoughts are ever committed or loaded in CI.

### Live check (real OpenRouter, manual)

- `scripts/live_check_openrouter.ts` checks the real provider contract with made-up text:
  the pinned providers serve the request, vectors have 4096 dimensions and are normalized,
  `usage.prompt_tokens` is present, an input over 32,767 tokens is rejected by Open Brain, and
  the `data_collection` and `zdr` filters still route. It needs `OPENROUTER_API_KEY` and is run
  by hand before changing embedding or provider settings. It is not part of CI.

### What is out of scope

- No coverage threshold gate; coverage is reported, not enforced.
- No end-to-end tests against the production project.

## Alternatives considered

- Unit tests only, with a fake Supabase client: fast, but cannot catch SQL, PostgREST type
  handling, RLS or schema-ordering mistakes, which is where the data-layer risk is.
- Calling real OpenRouter from CI: needs a key stored as a GitHub secret, costs money on every
  run, and fails when a provider is unavailable. The contract it would check changes rarely
  and is covered by the live check.
- Mocking supabase-js at the module level: brittle, ties tests to library internals, and
  gives less confidence than the real stack does in Layer 2.

## Consequences

- `app.ts` and `index.ts` change shape (dependency injection); AGENTS.md describes the new
  structure and how to run both layers locally.
- CI time grows by roughly the cost of `supabase start` (a few minutes) per PR. The new
  integration job is not a required check until it has run reliably; making it required is
  a branch-protection change for the repository owner.
- `supabase/config.toml` is now load-bearing for CI, so changes to it can break the
  integration job.
- A change to provider settings, the model or the token limit requires running the live check
  by hand.
