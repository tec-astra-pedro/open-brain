# Upgrading an existing Open Brain

`scripts/upgrade_instance.ts` takes an Open Brain set up from the OB1 guide or from an earlier
version of this repo (OpenAI embeddings, `vector(1536)`) to the current schema, Qwen3 embeddings
and current edge function. For a new project, run `supabase/schema.sql` instead.

## Before the session

On the computer running it: Docker running, the Supabase CLI, Deno, and this repo on an
up-to-date `main` with no local changes.

From the owner:

- The project ref: the 20 letters in `https://supabase.com/dashboard/project/<ref>`.
- A Supabase access token from <https://supabase.com/dashboard/account/tokens>, unless your own
  CLI login can already see the project. Delete it afterwards.
- Their OpenRouter API key, with a little credit (about one cent per 1,000 thoughts).
- Their agreement that thoughts will be embedded by Nebius or PrimeIntellect through OpenRouter
  (no training, zero data retention) instead of OpenAI, and that you will hold a backup of their
  thoughts until you delete it.

The script asks for the token and key with hidden input and does not store them.

## Run it

First a read-only check, which can be done days ahead:

```bash
deno run -A scripts/upgrade_instance.ts --project=<ref> --check
```

Then the upgrade:

```bash
deno run -A scripts/upgrade_instance.ts --project=<ref>
```

It keeps the function's existing name, so the URL and access key in their AI apps do not change.

| Step | Effect on the owner |
|---|---|
| 1-2. Check the instance and keys | None |
| 3. Back up the database and current function to `~/open-brain-upgrades/` | None |
| 4. Add the new columns | None |
| 5. Re-embed every thought (about 3 minutes per 1,000) | None |
| 6. Cutover: migration 8, then deploy | Search and capture down for under a minute |
| 7-8. Catch up on new thoughts, verify | None |

Afterwards, have them search and save a test thought from their AI app.

## If it stops

- **Before step 6**, the old version is still working. Fix the cause and run it again; it
  resumes, skipping thoughts that are already embedded.
- **During or after step 6**, run it again straight away; it finishes the deploy.
- **"Not part of the standard Open Brain"** lists extra functions, views, policies or triggers.
  Anything that uses `thoughts.embedding` or `match_thoughts` (for example a separate
  Slack capture function) must be updated too, or it will break.
- **"match_thoughts has been customized"** or an unexpected column type: the script will not
  guess. Compare the database with `supabase/schema/` by hand.

Going back after step 6 means restoring the backup and redeploying the saved function by hand.

The upgrade sets `updated_at` to the time of the upgrade on every thought; `created_at` is kept.
