import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MIN_RETRY_AFTER_MS,
  sendReply,
  type FetchLike,
  type ReplyRequest,
} from "../src/discord-rest.ts";

const TOKEN = "synthetic-token-value-0001";
const REQ: ReplyRequest = {
  channelId: "123",
  originMessageId: "456",
  content: "hello",
  nonce: 42,
};

interface Call {
  url: string;
  init: RequestInit;
}

function fake(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  };
  return { calls, config: { fetch, token: TOKEN, timeoutMs: 1000 } };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

describe("sendReply", () => {
  it("maps a verified success to sent and builds a safe request", async () => {
    const { calls, config } = fake(() =>
      json(200, { id: "789", channel_id: "123", message_reference: { message_id: "456" } }),
    );
    const out = await sendReply(config, REQ);
    assert.deepEqual(out, { kind: "sent", messageId: "789" });
    assert.equal(calls.length, 1);
    const { url, init } = calls[0]!;
    assert.equal(url, "https://discord.com/api/v10/channels/123/messages");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.deepEqual(Object.keys(init.headers as object).sort(), ["Authorization", "Content-Type"]);
    assert.equal((init.headers as Record<string, string>).Authorization, `Bot ${TOKEN}`);
    assert.deepEqual(JSON.parse(init.body as string), {
      content: "hello",
      allowed_mentions: { parse: [], replied_user: false },
      message_reference: { message_id: "456", fail_if_not_exists: true },
      nonce: 42,
      enforce_nonce: true,
    });
  });

  it("rejects invalid input without calling fetch", async () => {
    const bad: Partial<ReplyRequest>[] = [
      { channelId: "12a" },
      { channelId: "" },
      { channelId: "1".repeat(21) },
      { channelId: "123/../x" },
      { originMessageId: "-1" },
      { originMessageId: "4 5" },
      { content: "" },
      { content: "x".repeat(2001) },
      { nonce: 1.5 },
      { nonce: -1 },
      { nonce: Number.NaN },
    ];
    for (const patch of bad) {
      const { calls, config } = fake(() => json(200, {}));
      const out = await sendReply(config, { ...REQ, ...patch });
      assert.deepEqual(out, { kind: "refused", reason: "invalid_request" });
      assert.equal(calls.length, 0);
    }
    const { calls, config } = fake(() => json(200, {}));
    const out = await sendReply({ ...config, token: "bad token\r\nX: y" }, REQ);
    assert.deepEqual(out, { kind: "refused", reason: "invalid_credentials" });
    assert.equal(calls.length, 0);
  });

  it("treats a success naming another channel or origin as ambiguous", async () => {
    for (const body of [
      { id: "789", channel_id: "999" },
      { id: "789", channel_id: "123" },
      { id: "789", channel_id: "123", message_reference: { message_id: "111" } },
      { id: "abc", channel_id: "123" },
      { channel_id: "123" },
    ]) {
      const { config } = fake(() => json(200, body));
      const out = await sendReply(config, REQ);
      assert.deepEqual(out, { kind: "ambiguous", reason: "malformed_response", status: 200 });
    }
    const { config } = fake(() => new Response("not json", { status: 200 }));
    assert.equal((await sendReply(config, REQ)).kind, "ambiguous");
  });

  it("maps auth and client errors to refused without leaking the token", async () => {
    const cases: [number, string][] = [
      [400, "rejected"],
      [401, "unauthorized"],
      [403, "forbidden"],
      [404, "not_found"],
    ];
    for (const [status, reason] of cases) {
      const { config } = fake(() => json(status, { code: 50013, message: `echo ${TOKEN}` }));
      const out = await sendReply(config, REQ);
      assert.deepEqual(out, { kind: "refused", reason, status, discordCode: 50013 });
      assert.ok(!JSON.stringify(out).includes(TOKEN));
    }
  });

  it("maps 429 to rate_limited with a bounded delay and does not retry", async () => {
    const run = async (res: () => Response) => {
      const { calls, config } = fake(res);
      const out = await sendReply(config, REQ);
      assert.equal(calls.length, 1);
      return out;
    };
    assert.deepEqual(await run(() => json(429, { retry_after: 1.5 })), {
      kind: "rate_limited",
      retryAfterMs: 1500,
    });
    assert.deepEqual(await run(() => json(429, {}, { "retry-after": "2" })), {
      kind: "rate_limited",
      retryAfterMs: 2000,
    });
    assert.deepEqual(await run(() => json(429, { retry_after: 99999 })), {
      kind: "rate_limited",
      retryAfterMs: null,
    });
    assert.deepEqual(await run(() => json(429, { retry_after: 0 })), {
      kind: "rate_limited",
      retryAfterMs: MIN_RETRY_AFTER_MS,
    });
    assert.equal(((await run(() => new Response("x", { status: 429 }))) as { retryAfterMs: number }).retryAfterMs, 1000);
  });

  it("bounds the deadline even after response headers are received", async () => {
    const blockedBody = new ReadableStream<Uint8Array>({ start() {} });
    const { config } = fake(() => new Response(blockedBody, { status: 200 }));
    assert.deepEqual(await sendReply(config, REQ), { kind: "ambiguous", reason: "timeout" });
  });

  it("maps 5xx, network errors, redirects and timeouts to ambiguous", async () => {
    let r = fake(() => json(502, {}));
    assert.deepEqual(await sendReply(r.config, REQ), {
      kind: "ambiguous",
      reason: "server_error",
      status: 502,
    });
    assert.equal(r.calls.length, 1);

    r = fake(() => {
      throw new TypeError(`boom ${TOKEN}`);
    });
    const net = await sendReply(r.config, REQ);
    assert.deepEqual(net, { kind: "ambiguous", reason: "network" });
    assert.equal(r.calls.length, 1);

    r = fake(() => json(302, {}));
    assert.equal((await sendReply(r.config, REQ)).kind, "ambiguous");

    const hang = fake(() => new Promise<Response>(() => {}));
    const out = await sendReply({ ...hang.config, timeoutMs: 1000 }, REQ);
    assert.deepEqual(out, { kind: "ambiguous", reason: "timeout" });
    assert.equal((hang.calls[0]!.init.signal as AbortSignal).aborted, true);
    assert.equal(hang.calls.length, 1);
  });
});
