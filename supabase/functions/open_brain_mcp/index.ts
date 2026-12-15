import { createClient } from "@supabase/supabase-js";
import { createApp, extractMetadata } from "./app.ts";
import { embed } from "./embeddings.ts";

// ! assertions intentionally throw at startup if any required var is absent.
const openRouterKey = Deno.env.get("OPENROUTER_API_KEY")!;

Deno.serve(
  createApp({
    supabase: createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    ),
    embed: (texts, kind) => embed(openRouterKey, texts, kind),
    extractMetadata: (text) => extractMetadata(openRouterKey, text),
    accessKey: Deno.env.get("MCP_ACCESS_KEY")!,
    // Falls back to a non-functional placeholder so the server starts in
    // environments that haven't set the var yet; citations simply won't resolve.
    citationBaseUrl: Deno.env.get("OPEN_BRAIN_CITATION_BASE_URL") ||
      "https://openbrain.local/thoughts",
  }).fetch,
);
