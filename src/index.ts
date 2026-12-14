// Fixture-only Worker entry. Every endpoint is off unless BRIDGE_FIXTURES=enabled and
// three distinct, well-formed role tokens are configured. No outbound requests.
import { loadConfig, type Env, type Result } from "./conversation";
import { pilotConfig, type PilotEnv } from "./discord-pilot.ts";

export { ConversationDO } from "./conversation";
export { DiscordPilotDO } from "./discord-pilot.ts";

const MAX_BODY_BYTES = 16 * 1024;
const TOKEN_FORMAT = /^[\x21-\x7E]{32,256}$/;

type Role = "ingest" | "adapter" | "transport";
const ROUTES: Record<string, { method: "POST" | "GET"; role: Role }> = {
  "/v1/ingest": { method: "POST", role: "ingest" },
  "/v1/claim": { method: "POST", role: "adapter" },
  "/v1/complete": { method: "POST", role: "adapter" },
  "/v1/replies": { method: "GET", role: "transport" },
};

const json = (status: number, body: Record<string, unknown>, extra?: HeadersInit): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
const send = (r: Result): Response => json(r.status, r.body);

async function digest(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}

async function tokenMatches(header: string | null, expected: string): Promise<boolean> {
  const m = header === null ? null : /^Bearer ([\x21-\x7E]+)$/.exec(header);
  if (!m) return false;
  const [a, b] = await Promise.all([digest(m[1]!), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/** Returns role tokens only when all three are valid and pairwise distinct. */
function loadTokens(env: Env): Record<Role, string> | undefined {
  const { INGEST_TOKEN: i, ADAPTER_TOKEN: a, TRANSPORT_TOKEN: t } = env;
  if (typeof i !== "string" || typeof a !== "string" || typeof t !== "string") return undefined;
  if (![i, a, t].every((v) => TOKEN_FORMAT.test(v))) return undefined;
  if (new Set([i, a, t]).size !== 3) return undefined;
  return { ingest: i, adapter: a, transport: t };
}

/** Read at most MAX_BODY_BYTES; returns undefined if too large, non-JSON, or wrong content type. */
async function readJson(request: Request): Promise<{ value: unknown } | undefined> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return undefined;
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY_BYTES)) return undefined;
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

export default {
  async fetch(request: Request, env: PilotEnv): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/v1/pilot/")) {
        if (env.PILOT_ENABLED !== "enabled") return json(404, { error: "not-found" });
        const action = url.pathname.substring("/v1/pilot/".length);
        if (action !== "start" && action !== "stop" && action !== "status") return json(404, { error: "not-found" });
        const token = env.PILOT_OPERATOR_TOKEN;
        if (typeof token !== "string" || !TOKEN_FORMAT.test(token) ||
          [env.DISCORD_BOT_TOKEN, env.INGEST_TOKEN, env.ADAPTER_TOKEN, env.TRANSPORT_TOKEN].includes(token)) {
          return json(503, { error: "pilot-not-configured" });
        }
        if (!(await tokenMatches(request.headers.get("authorization"), token))) return json(401, { error: "unauthorized" });
        const method = action === "status" ? "GET" : "POST";
        if (request.method !== method) return json(405, { error: "method-not-allowed" }, { allow: method });
        if (action === "start" && !pilotConfig(env)) return json(503, { error: "pilot-not-configured" });
        const pilot = env.DISCORD_PILOT.get(env.DISCORD_PILOT.idFromName("bounded-smoke"));
        if (action === "start") return send(await pilot.start());
        if (action === "stop") return send(await pilot.stop());
        return send(await pilot.status());
      }
      if (env.BRIDGE_FIXTURES !== "enabled") return json(404, { error: "not-found" });
      const route = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : undefined;
      if (!route) return json(404, { error: "not-found" });
      if (request.method !== route.method) {
        return json(405, { error: "method-not-allowed" }, { allow: route.method });
      }

      const tokens = loadTokens(env);
      if (!tokens || !loadConfig(env)) return json(503, { error: "misconfigured" });
      if (!(await tokenMatches(request.headers.get("authorization"), tokens[route.role]))) {
        return json(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      }

      const stub = env.CONVERSATION.get(env.CONVERSATION.idFromName("fixture"));

      if (url.pathname === "/v1/replies") {
        const num = (k: string): number | undefined | null => {
          const v = url.searchParams.get(k);
          if (v === null) return undefined;
          return /^\d{1,15}$/.test(v) ? Number(v) : null;
        };
        const after = num("after");
        const limit = num("limit");
        if (after === null || limit === null) return json(400, { error: "invalid-request" });
        return send(await stub.replies(after, limit));
      }

      const body = await readJson(request);
      if (!body) return json(400, { error: "invalid-request" });

      switch (url.pathname) {
        case "/v1/ingest":
          return send(await stub.ingest(body.value));
        case "/v1/claim":
          return send(await stub.claim());
        default:
          return send(await stub.complete(body.value));
      }
    } catch {
      return json(500, { error: "internal" });
    }
  },
} satisfies ExportedHandler<PilotEnv>;
