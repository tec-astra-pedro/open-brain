// Fake OpenRouter for integration tests. Serves /embeddings and /chat/completions
// with deterministic, synthetic responses.

export const DIMENSIONS = 4096;
export const OVERSIZED_MARKER = "OVERSIZED_INPUT_MARKER";
const QUERY_PREFIX_END = "\nQuery: ";

// Deterministic unit vector derived from the text (xorshift seeded by an FNV hash).
// The query instruction prefix is stripped, so a query vector equals the document
// vector of the same text (cosine similarity 1) and unrelated texts are near 0.
export function vectorFor(input: string): number[] {
  const cut = input.indexOf(QUERY_PREFIX_END);
  const text = input.startsWith("Instruct:") && cut >= 0
    ? input.slice(cut + QUERY_PREFIX_END.length)
    : input;
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let x = h || 1;
  const v = new Array<number>(DIMENSIONS);
  let norm = 0;
  for (let i = 0; i < DIMENSIONS; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    const f = x / 0xffffffff - 0.5;
    v[i] = f;
    norm += f * f;
  }
  norm = Math.sqrt(norm);
  return v.map((f) => f / norm);
}

export type RecordedRequest = { path: string; body: any };

export type FakeOpenRouter = {
  requests: RecordedRequest[];
  close(): Promise<void>;
};

export function startFakeOpenRouter(port: number): FakeOpenRouter {
  const requests: RecordedRequest[] = [];
  const server = Deno.serve(
    { hostname: "0.0.0.0", port, onListen: () => {} },
    async (req) => {
      const path = new URL(req.url).pathname;
      const body = await req.json().catch(() => ({}));
      requests.push({ path, body });

      if (path.endsWith("/embeddings")) {
        const input: string[] = body.input;
        if (input.some((t) => t.includes(OVERSIZED_MARKER))) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "This model's maximum context length is 32768 tokens. Your input contains at least 40000 input tokens.",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return Response.json({
          data: input.map((t, index) => ({
            index,
            embedding: vectorFor(t),
          })),
          // Rough token estimate: about one token per four characters.
          usage: {
            prompt_tokens: input.reduce(
              (n, t) => n + Math.ceil(t.length / 4),
              0,
            ),
          },
        });
      }

      if (path.endsWith("/chat/completions")) {
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                people: [],
                action_items: [],
                dates_mentioned: [],
                topics: ["fixture"],
                type: "idea",
              }),
            },
          }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  );
  return { requests, close: () => server.shutdown() };
}
