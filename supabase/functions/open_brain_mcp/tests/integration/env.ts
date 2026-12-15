// Connection details exported by scripts/run_integration_tests.sh.
function need(name: string): string {
  const v = Deno.env.get(name);
  if (!v) {
    throw new Error(
      `Missing ${name}; run via scripts/run_integration_tests.sh`,
    );
  }
  return v;
}

export const API_URL = need("IT_API_URL");
export const ANON_KEY = need("IT_ANON_KEY");
export const SERVICE_KEY = need("IT_SERVICE_ROLE_KEY");
export const DB_URL = need("IT_DB_URL");
export const MCP_URL = need("IT_MCP_URL");
export const MCP_KEY = need("IT_MCP_ACCESS_KEY");
export const FAKE_PORT = Number(need("IT_FAKE_OPENROUTER_PORT"));

// Anon/service-role requests to PostgREST.
export function rest(
  path: string,
  key: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${API_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
}

let nextId = 0;

// Calls one MCP tool over HTTP JSON-RPC and returns its structuredContent.
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
): Promise<any> {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "x-brain-key": MCP_KEY,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++nextId,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const line = text.startsWith("{")
    ? text
    : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  const payload = JSON.parse(line);
  if (!payload.result) throw new Error(`No result: ${text}`);
  return payload.result.structuredContent;
}
