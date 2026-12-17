# AGENTS.md (also CLAUDE.md)

This file provides guidance to coding agents (Claude Code, Codex, etc.) when working with code in this repository.

## Development Commands

The whole project is one Deno module: `supabase/functions/open_brain_mcp/` (dependencies pinned in its `deno.json`, no `node_modules`).

### Build and Run
- **Type-check**: `cd supabase/functions/open_brain_mcp && deno check index.ts` — run `deno check` from the repo root against the full path and it silently fails to find `deno.json`, reporting every import (`hono`, `zod`, `@supabase/supabase-js`, etc.) as "not a dependency"; `deno run` doesn't have this quirk, but `cd`-ing first works for both and is the form CI uses.
- **Run locally**: `deno run --allow-net --allow-env supabase/functions/open_brain_mcp/index.ts` (needs the env vars below)
- **Serve via Supabase CLI** (matches the production edge runtime exactly): `supabase functions serve open_brain_mcp`
- **Deploy**: `supabase functions deploy open_brain_mcp`
- **Apply schema**: applied by hand in the Supabase SQL editor (or with `psql`); the remote has no migration history, so `supabase db push` does not apply them. A **new project** runs `supabase/schema.sql` once. An **existing project** is upgraded by running the numbered files in `supabase/schema/` it has not had yet, in order. Each file sets its own `search_path` to include `extensions` (where pgvector lives on hosted Supabase); a file applied with the CLI (`supabase db query --remote -f`) needs that, because the CLI's role does not have `extensions` on its path.

Required env vars (Supabase function secrets, or a local `--env-file`): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `OPENROUTER_API_KEY`, `MCP_ACCESS_KEY`, and optionally `OPEN_BRAIN_CITATION_BASE_URL` and `OPENROUTER_BASE_URL`.

### Testing
There is no linter. Testing has two layers plus a manual check (see [ADR 0002](docs/adr/0002-test-strategy.md)); none of them touch a remote Supabase project.

- **Unit tests** (every PR, in the `type-check` CI job after `deno check`): `cd supabase/functions/open_brain_mcp && deno test --allow-env --allow-net=none`. No network or database. Handlers are tested through `createApp(deps)` with a hand-written fake Supabase client and fake embedder (`tests/helpers.ts`); `embeddings.ts` and the HTTP/auth layer are tested with `globalThis.fetch` stubbed. Add `--coverage=<dir>` then `deno coverage <dir>` for per-file line coverage.
- **Integration tests** (separate CI job `integration`, not a required check): `./scripts/run_integration_tests.sh`. Needs Docker, the Supabase CLI and `psql`. It starts a throwaway local stack (project id `open-brain-it`, ports 553xx, so your own local stack and its data are untouched), enables pgvector, applies the numbered upgrade files, snapshots the schema, resets, applies `supabase/schema.sql`, and fails unless the two snapshots are identical (`tests/integration/schema_snapshot.sql`); `tests/integration/upgrade.integration.ts` then runs `scripts/upgrade_instance.ts` on old-schema databases, and the remaining tests run against the fresh-install schema. It serves the function with `supabase functions serve`, runs `tests/integration/mcp.integration.ts` against a fake OpenRouter (`tests/integration/fake_openrouter.ts`, reached from the edge runtime at `host.docker.internal`), then stops and deletes the stack. Fixtures are synthetic; never load real thoughts. Integration files are named `*.integration.ts` so the unit-test command does not pick them up.
- **Live check** (manual, not in CI): `deno run --allow-net --allow-env --allow-read --env-file=<file with OPENROUTER_API_KEY> scripts/live_check_openrouter.ts` calls the real OpenRouter with made-up text and verifies the provider contract (pinned providers route, 4096-dimension normalized vectors, `usage.prompt_tokens`, over-limit rejection). Run it before changing the embedding model, provider settings or token limit. It makes a few paid requests.

`OPENROUTER_BASE_URL` (optional, default `https://openrouter.ai/api/v1`) points `embeddings.ts` and the metadata extractor at another endpoint; tests use it for the fake server.

Tests don't replace a manual check — after any change to `app.ts`, also exercise the affected tool via `supabase functions serve` plus an MCP client (or curl with `x-brain-key`) before considering the change done.

## Code Architecture

This is a single Supabase Edge Function implementing an MCP server for a shared, semantic-searchable AI memory ("thoughts"). See [docs/architecture.md](docs/architecture.md) for the full data-flow diagrams; the essentials:

### Structure
- `supabase/functions/open_brain_mcp/index.ts` — the edge runtime entry: reads the environment, builds the real dependencies (Supabase client, embedder, metadata extractor, access key, citation base URL) and calls `Deno.serve(createApp(deps).fetch)`. Keep configuration reading here so tests can build the app with fakes.
- `supabase/functions/open_brain_mcp/app.ts` — `createApp(deps)` / `createServer(deps)`: type defs, the metadata-extraction helper, all 6 MCP tool registrations, and the Hono app/auth/CORS layer. No module-level state or environment access.
- `supabase/functions/open_brain_mcp/tests/` — unit tests; `tests/integration/` — integration tests and the fake OpenRouter.
- `supabase/functions/open_brain_mcp/embeddings.ts` — embedding model, provider pin, query prefix, token limit and default match threshold; shared by `app.ts` and the backfill script.
- `scripts/run_integration_tests.sh` — local/CI runner for the integration layer. `scripts/live_check_openrouter.ts` — manual real-provider check.
- `scripts/backfill_embeddings.ts` — re-runnable, host-confirmed backfill of `embedding` (`--confirm-host=<host of SUPABASE_URL>`).
- `scripts/upgrade_instance.ts` — guided, resumable upgrade of someone's old-schema instance (check, backup, migrations 5-8, backfill, deploy under the existing function name, verify). See [docs/upgrading.md](docs/upgrading.md). A future schema change that existing instances need must be added to it.
- `docs/adr/` — architecture decision records.
- `supabase/schema.sql` — the complete current schema, for a new project: `thoughts` (`embedding halfvec(4096)`, `embedding_model`, `content_fingerprint`), the `match_thoughts`, `upsert_thought` and `get_thought_stats` RPCs, RLS, and grants limited to `service_role`.
- `supabase/schema/*.sql` — the upgrade log for existing projects, numbered, applied in order: `1_thoughts_table` … `7_qwen3_embeddings` (history), `8_drop_openai_embeddings` (drops the OpenAI column, index and RPC, renames `embedding_v2`/`match_thoughts_v2` to `embedding`/`match_thoughts`, and revokes `anon`/`authenticated` access). Files 1, 3, 4, 5 and 8 are one-time and fail if applied twice. A schema change is a new numbered file **plus** the same change in `supabase/schema.sql`; the integration runner fails if they disagree.
- `docs/architecture.md` — the authoritative architecture writeup (component diagram, capture/search data flows, operational principles). Read it before making structural changes.

### Key Technologies
- **Runtime**: Deno, deployed as a Supabase Edge Function
- **Web framework**: Hono, via `@hono/mcp`'s `StreamableHTTPTransport` for the MCP protocol layer
- **MCP SDK**: `@modelcontextprotocol/sdk` (pinned `1.24.3` in `deno.json`)
- **Validation**: `zod` (pinned `4.1.13`)
- **DB client**: `@supabase/supabase-js`, using the service-role key — RLS restricts all table access to `service_role` (`supabase/schema/3_row_level_security.sql`), so the function is the only writer/reader
- **LLM/embeddings**: OpenRouter — `qwen/qwen3-embedding-8b` for embeddings (4096 dims, stored as `halfvec`), `openai/gpt-4o-mini` (JSON mode) for metadata extraction

### Request lifecycle
One shared `McpServer` instance lives for the life of the function; a new `StreamableHTTPTransport` is created per request (`app.all("*", ...)` in `app.ts`) since the transport is stateful per-connection but the server registration isn't. Every request must carry `x-brain-key` (header or `?key=` query param) matching `MCP_ACCESS_KEY`, checked before the transport is created.

### The 6 registered tools
- `search` / `fetch` — read-only pair with the exact tool shape ChatGPT connectors/deep research expect. Don't rename their fields (`thought_id`/`title`/`url` for search results) without checking that compatibility contract.
- `search_thoughts`, `list_thoughts`, `thought_stats` — richer read tools for other MCP clients (Claude, etc.).
- `capture_thought` — the only write path.

### Capture flow
`capture_thought` runs embedding generation and metadata extraction in parallel (`Promise.all`), then calls the `upsert_thought` Postgres RPC — which fingerprints content via SHA256 and either inserts or merges metadata into an existing row keyed by `content_fingerprint`. The embedding is written back with a **separate** `update` call afterward, because `upsert_thought` can't accept a `vector` parameter directly. This means a thought can briefly exist with content/metadata but no embedding (unsearchable) if the process dies between the two calls — this is intentional (see "safe-capture" below), not a bug to "fix" by merging the calls.

### Search flow
Query text → embedding (OpenRouter) → `match_thoughts` RPC (pgvector cosine similarity over `embedding` by exact scan, no vector index, with an optional JSONB `@>` containment filter). `match_thoughts` returns a column named `id`; the tool handlers map that to the client-facing `thought_id` field — don't rename the RPC's `id` column or the mapping breaks silently (this regressed once, see commit `7a1bc50`).

### Operational principles (from docs/architecture.md)
- **Append-only integrity**: updates merge/refine rather than overwrite; don't add destructive update paths.
- **Safe-capture pattern**: embedding and metadata extraction run before `upsert_thought`, so an OpenRouter failure means the thought is not saved and the client gets an error. Only a failure between the upsert and the embedding update leaves a saved row without an embedding.
- **Security through isolation**: all external access goes through the edge function's `service_role`; clients never get direct Postgres credentials.

## Git Workflow

`main` is branch-protected: direct pushes are rejected, and merging requires the `type-check` CI check (`.github/workflows/ci.yml`, runs `deno check`) to pass. For any change beyond a one-line doc fix: create a feature branch, commit there, push it, and open a PR into `main`. There's no way around the PR step — plan for the branch+PR up front.

## MCP SDK Notes
- If a tool declares `outputSchema`, the handler must build a matching `structuredContent` object itself — the SDK does not auto-populate or validate `structuredContent` against `outputSchema`/`content` at runtime. Every tool here funnels through `toToolResult<T>()` to keep the two in sync; use it rather than constructing `CallToolResult` by hand.
- `inputSchema` takes a plain Zod raw shape (object of fields), not a `z.object(...)` — the SDK wraps it internally. `outputSchema` is the opposite: a full `z.object(...)`.
- A zero-argument tool (`thought_stats`) still needs `inputSchema: {}` — omitting it is invalid for this SDK version.
- Auth/protocol failures are returned as JSON-RPC error envelopes over HTTP 200, not bare 4xx — strict MCP hosts (Claude Code, Codex CLI) treat a transport-level 4xx as a fatal connection error rather than an application error, so `unauthorizedResponse()` in `app.ts` deliberately stays inside the JSON-RPC envelope.
- Claude Desktop's connector client omits the `Accept: text/event-stream` header `StreamableHTTPTransport` expects; `app.ts` patches the request headers before handing off to the transport if it's missing. Don't remove this without confirming Claude Desktop connectors still work (see the linked issue in the code comment).
