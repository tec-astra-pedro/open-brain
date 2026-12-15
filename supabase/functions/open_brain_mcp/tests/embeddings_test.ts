import { assertEquals, assertRejects } from "@std/assert";
import {
  embed,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingTooLongError,
  MAX_EMBEDDING_TOKENS,
} from "../embeddings.ts";

const QUERY_PREFIX =
  "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ";

const vec = (fill = 0) => new Array(EMBEDDING_DIMENSIONS).fill(fill);

type Captured = { url: string; init: RequestInit; body: any };

// Replaces globalThis.fetch for the duration of fn; returns the captured request.
async function withFetch(
  respond: () => Response,
  fn: (captured: Captured[]) => Promise<void>,
) {
  const original = globalThis.fetch;
  const captured: Captured[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(input),
      init: init!,
      body: JSON.parse(String(init!.body)),
    });
    return Promise.resolve(respond());
  };
  try {
    await fn(captured);
  } finally {
    globalThis.fetch = original;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

Deno.test("query kind adds the instruction prefix", async () => {
  await withFetch(
    () =>
      json({
        data: [{ index: 0, embedding: vec() }],
        usage: { prompt_tokens: 5 },
      }),
    async (c) => {
      await embed("k", ["hello"], "query");
      assertEquals(c[0].body.input, [QUERY_PREFIX + "hello"]);
    },
  );
});

Deno.test("document kind sends texts unchanged", async () => {
  await withFetch(
    () =>
      json({
        data: [{ index: 0, embedding: vec() }],
        usage: { prompt_tokens: 5 },
      }),
    async (c) => {
      await embed("k", ["hello"], "document");
      assertEquals(c[0].body.input, ["hello"]);
    },
  );
});

Deno.test("request sends model, auth and the exact provider block", async () => {
  await withFetch(
    () =>
      json({
        data: [{ index: 0, embedding: vec() }],
        usage: { prompt_tokens: 5 },
      }),
    async (c) => {
      await embed("secret", ["x"], "document");
      assertEquals(c[0].url, "https://openrouter.ai/api/v1/embeddings");
      assertEquals(c[0].body.model, EMBEDDING_MODEL);
      assertEquals(c[0].body.provider, {
        order: ["Nebius", "PrimeIntellect"],
        allow_fallbacks: false,
        quantizations: ["bf16"],
        data_collection: "deny",
        zdr: true,
      });
      assertEquals(
        (c[0].init.headers as Record<string, string>).Authorization,
        "Bearer secret",
      );
    },
  );
});

Deno.test("throws EmbeddingTooLongError when usage exceeds the limit", async () => {
  await withFetch(
    () =>
      json({
        data: [{ index: 0, embedding: vec() }],
        usage: { prompt_tokens: MAX_EMBEDDING_TOKENS + 1 },
      }),
    async () => {
      const err = await assertRejects(
        () => embed("k", ["x"], "document"),
        EmbeddingTooLongError,
      );
      assertEquals(err.tokens, MAX_EMBEDDING_TOKENS + 1);
    },
  );
});

Deno.test("exactly the limit is accepted", async () => {
  await withFetch(
    () =>
      json({
        data: [{ index: 0, embedding: vec() }],
        usage: { prompt_tokens: MAX_EMBEDDING_TOKENS },
      }),
    async () => {
      assertEquals((await embed("k", ["x"], "document")).length, 1);
    },
  );
});

Deno.test("provider 400 'contains at least N input tokens' maps to EmbeddingTooLongError", async () => {
  await withFetch(
    () =>
      new Response(
        "This model's context is exceeded: your input contains at least 40000 input tokens.",
        { status: 400 },
      ),
    async () => {
      const err = await assertRejects(
        () => embed("k", ["x"], "document"),
        EmbeddingTooLongError,
      );
      assertEquals(err.tokens, 40000);
    },
  );
});

Deno.test("other provider errors throw a generic Error", async () => {
  await withFetch(
    () => new Response("boom", { status: 500 }),
    async () => {
      const err = await assertRejects(
        () => embed("k", ["x"], "document"),
        Error,
      );
      assertEquals(err instanceof EmbeddingTooLongError, false);
    },
  );
});

Deno.test("a vector that is not 4096-dimensional throws", async () => {
  await withFetch(
    () =>
      json({
        data: [{ index: 0, embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 1 },
      }),
    async () => {
      await assertRejects(
        () => embed("k", ["x"], "document"),
        Error,
        `expected ${EMBEDDING_DIMENSIONS}`,
      );
    },
  );
});

Deno.test("results are returned in input order regardless of response order", async () => {
  await withFetch(
    () =>
      json({
        data: [
          { index: 2, embedding: vec(3) },
          { index: 0, embedding: vec(1) },
          { index: 1, embedding: vec(2) },
        ],
      }),
    async () => {
      const out = await embed("k", ["a", "b", "c"], "document");
      assertEquals(out.map((v) => v[0]), [1, 2, 3]);
    },
  );
});

Deno.test("OPENROUTER_BASE_URL overrides the endpoint for embeddings and metadata extraction", async () => {
  Deno.env.set("OPENROUTER_BASE_URL", "http://fake.test:9999/v1/");
  try {
    await withFetch(
      () =>
        json({
          data: [{ index: 0, embedding: vec() }],
          usage: { prompt_tokens: 1 },
        }),
      async (c) => {
        await embed("k", ["x"], "document");
        assertEquals(c[0].url, "http://fake.test:9999/v1/embeddings");
      },
    );
    await withFetch(
      () =>
        json({
          choices: [{ message: { content: '{"topics":["t"],"type":"idea"}' } }],
        }),
      async (c) => {
        const { extractMetadata } = await import("../app.ts");
        assertEquals(await extractMetadata("k", "hello"), {
          topics: ["t"],
          type: "idea",
        });
        assertEquals(c[0].url, "http://fake.test:9999/v1/chat/completions");
      },
    );
  } finally {
    Deno.env.delete("OPENROUTER_BASE_URL");
  }
});

Deno.test("endpoint defaults to openrouter.ai when OPENROUTER_BASE_URL is unset", async () => {
  await withFetch(
    () =>
      json({
        data: [{ index: 0, embedding: vec() }],
        usage: { prompt_tokens: 1 },
      }),
    async (c) => {
      await embed("k", ["x"], "document");
      assertEquals(c[0].url, "https://openrouter.ai/api/v1/embeddings");
    },
  );
});
