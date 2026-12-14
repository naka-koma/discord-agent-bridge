import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_GATEWAY_URL } from "../src/gateway.ts";
import {
  createDiscordSession,
  type InboundMessage,
  type SessionDeps,
  type SessionStatus,
  type SocketHandlers,
} from "../src/discord-session.ts";

const TOKEN = "token-example";
const GUILD = "100";
const CHANNEL = "200";
const USER = "300";
const BOT = "400";

class FakeSocket {
  sent: any[] = [];
  closed: number[] = [];
  readonly url: string;
  readonly h: SocketHandlers;
  constructor(url: string, h: SocketHandlers) { this.url = url; this.h = h; }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code: number) {
    this.closed.push(code);
  }
  frame(f: unknown) {
    this.h.message(JSON.stringify(f));
  }
  hello() {
    this.h.open();
    this.frame({ op: 10, d: { heartbeat_interval: 1000 } });
  }
}

function harness(over: Partial<SessionDeps> = {}) {
  const sockets: FakeSocket[] = [];
  const timers: { ms: number; cb: () => void; live: boolean }[] = [];
  const messages: InboundMessage[] = [];
  const stored: string[] = [];
  const statuses: SessionStatus[] = [];
  const deps: SessionDeps = {
    token: TOKEN,
    intents: 513,
    gateway: { retryBudget: 3, backoffMs: () => 100, heartbeatJitter: 0.5 },
    policy: {
      guilds: { [GUILD]: { [CHANNEL]: { allowedUserIds: [USER] } } },
      botMentionIds: { [BOT]: "agent-example" },
    },
    connect: (url, h) => {
      const s = new FakeSocket(url, h);
      sockets.push(s);
      return s;
    },
    setTimer: (cb, ms) => {
      const t = { ms, cb, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { live: boolean }).live = false;
    },
    onMessage: async (m) => {
      messages.push(m);
    },
    onStatus: (s) => statuses.push(s),
    storeCheckpoint: async (s) => {
      stored.push(s);
    },
    ...over,
  };
  const fire = (ms: number) => {
    const t = timers.filter((x) => x.live && x.ms === ms).at(-1);
    assert.ok(t, `no live timer for ${ms}`);
    t.live = false;
    t.cb();
  };
  return { deps, sockets, timers, messages, stored, statuses, fire, session: createDiscordSession(deps) };
}

const ready = (s = 1) => ({
  op: 0,
  t: "READY",
  s,
  d: { session_id: "session-example", resume_gateway_url: DEFAULT_GATEWAY_URL },
});

const create = (s: number, d: Record<string, unknown> = {}) => ({
  op: 0,
  t: "MESSAGE_CREATE",
  s,
  d: {
    id: String(1000 + s),
    channel_id: CHANNEL,
    guild_id: GUILD,
    author: { id: USER },
    content: "hello",
    type: 0,
    mentions: [{ id: BOT }],
    ...d,
  },
});

async function connected(over: Partial<SessionDeps> = {}) {
  const h = harness(over);
  await h.session.start();
  h.sockets[0]!.hello();
  h.sockets[0]!.frame(ready());
  await h.session.drain();
  return h;
}

test("HELLO sends IDENTIFY with supplied intents, arms heartbeat, READY checkpoints", async () => {
  const h = await connected();
  assert.deepEqual(h.sockets[0]!.sent[0].d.intents, 513);
  assert.equal(h.sockets[0]!.sent[0].op, 2);
  assert.equal(h.sockets[0]!.sent[0].d.token, TOKEN);
  assert.ok(h.timers.some((t) => t.live && t.ms === 500));
  assert.deepEqual(h.statuses, [{ type: "ready" }]);
  assert.equal(h.stored.length, 1);
  assert.ok(!h.stored[0]!.includes(TOKEN));
  assert.deepEqual(JSON.parse(h.stored[0]!), {
    sessionId: "session-example",
    resumeUrl: DEFAULT_GATEWAY_URL,
    seq: 1,
  });
});

test("authorized mention is normalized, delivered, then checkpointed", async () => {
  const h = await connected();
  h.sockets[0]!.frame(create(2, { message_reference: { message_id: "999", channel_id: CHANNEL } }));
  await h.session.drain();
  assert.deepEqual(h.messages, [
    {
      messageId: "1002",
      guildId: GUILD,
      channelId: CHANNEL,
      authorId: USER,
      authorIsBot: false,
      isWebhook: false,
      isSystem: false,
      explicitTargets: ["agent-example"],
      replyToMessageId: "999",
      content: "hello",
    },
  ]);
  assert.equal(JSON.parse(h.stored.at(-1)!).seq, 2);
});

test("unconfigured mentions are not targets", async () => {
  const h = await connected();
  h.sockets[0]!.frame(create(2, { mentions: [{ id: "555" }] }));
  await h.session.drain();
  assert.deepEqual(h.messages[0]!.explicitTargets, []);
});

test("unauthenticated, out-of-scope, and malformed events never reach onMessage but advance the checkpoint", async () => {
  const h = await connected();
  const bad: Record<string, unknown>[] = [
    { author: { id: USER, bot: true } },
    { webhook_id: "777" },
    { type: 7 },
    { guild_id: undefined },
    { guild_id: "101" },
    { channel_id: "201" },
    { author: { id: "301" } },
    { thread: { id: "900" } },
    { id: "not-a-snowflake" },
    { content: 5 },
    { mentions: "x" },
    { message_reference: { message_id: "9", channel_id: "201" } },
    { message_reference: "x" },
  ];
  let seq = 2;
  for (const patch of bad) h.sockets[0]!.frame(create(seq++, patch));
  h.sockets[0]!.frame({ op: 0, t: "MESSAGE_CREATE", s: seq, d: null });
  await h.session.drain();
  assert.deepEqual(h.messages, []);
  assert.equal(JSON.parse(h.stored.at(-1)!).seq, seq);
});

test("dispatches are processed one at a time in order", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const order: string[] = [];
  const h = await connected({
    onMessage: async (m) => {
      order.push(`start:${m.messageId}`);
      if (m.messageId === "1002") await gate;
      order.push(`end:${m.messageId}`);
    },
  });
  h.sockets[0]!.frame(create(2));
  h.sockets[0]!.frame(create(3));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["start:1002"]);
  assert.equal(JSON.parse(h.stored.at(-1)!).seq, 1);
  release();
  await h.session.drain();
  assert.deepEqual(order, ["start:1002", "end:1002", "start:1003", "end:1003"]);
  assert.equal(JSON.parse(h.stored.at(-1)!).seq, 3);
});

test("failed acceptance halts, drops the queue, and keeps the checkpoint before it", async () => {
  const h = await connected({
    onMessage: async () => {
      throw new Error("boom");
    },
  });
  h.sockets[0]!.frame(create(2));
  h.sockets[0]!.frame(create(3));
  await h.session.drain();
  assert.deepEqual(h.statuses.at(-1), { type: "halted", reason: "accept-failed" });
  assert.equal(JSON.parse(h.stored.at(-1)!).seq, 1);
  assert.deepEqual(h.sockets[0]!.closed, [1000]);
  assert.equal(h.session.state.phase, "stopped");
  // Late frames from the dropped socket are ignored.
  h.sockets[0]!.frame(create(4));
  await h.session.drain();
  assert.equal(h.stored.length, 1);
});

test("start resumes from a stored checkpoint, including after a halt", async () => {
  const saved = JSON.stringify({ sessionId: "session-example", resumeUrl: DEFAULT_GATEWAY_URL, seq: 5 });
  const h = harness({ loadCheckpoint: async () => saved });
  await h.session.start();
  assert.equal(h.sockets[0]!.url, DEFAULT_GATEWAY_URL);
  h.sockets[0]!.hello();
  assert.deepEqual(h.sockets[0]!.sent[0], {
    op: 6,
    d: { token: TOKEN, session_id: "session-example", seq: 5 },
  });
  // Replayed/older sequence numbers are not redelivered.
  h.sockets[0]!.frame(create(5));
  h.sockets[0]!.frame({ op: 0, t: "RESUMED", s: 6, d: {} });
  h.sockets[0]!.frame(create(7));
  await h.session.drain();
  assert.deepEqual(h.messages.map((m) => m.messageId), ["1007"]);
});

test("heartbeat, missed ack, reconnect with RESUME, and stale socket events", async () => {
  const h = await connected();
  const first = h.sockets[0]!;
  h.fire(500);
  assert.deepEqual(first.sent.at(-1), { op: 1, d: 1 });
  h.fire(1000); // no ACK received: zombie
  assert.deepEqual(first.closed, [4000]);
  assert.equal(h.session.state.phase, "backoff");
  h.fire(100);
  const second = h.sockets[1]!;
  assert.equal(second.url, DEFAULT_GATEWAY_URL);
  second.hello();
  assert.deepEqual(second.sent[0], {
    op: 6,
    d: { token: TOKEN, session_id: "session-example", seq: 1 },
  });
  // Old socket delivers a message and a close after being replaced.
  first.frame(create(2));
  first.h.close(1006);
  await h.session.drain();
  assert.deepEqual(h.messages, []);
  assert.equal(h.session.state.phase, "handshaking");
  second.frame({ op: 0, t: "RESUMED", s: 2, d: {} });
  assert.equal(h.statuses.filter((s) => s.type === "ready").length, 2);
});

test("server close reconnects; fatal close code stops without reconnecting", async () => {
  const h = await connected();
  h.sockets[0]!.h.close(1006);
  assert.equal(h.session.state.phase, "backoff");
  h.fire(100);
  assert.equal(h.sockets.length, 2);
  h.sockets[1]!.h.close(4004);
  assert.equal(h.session.state.phase, "fatal");
  assert.deepEqual(h.statuses.at(-1), { type: "fatal", reason: "fatal close code 4004" });
  assert.ok(h.timers.every((t) => !t.live));
  assert.equal(h.sockets.length, 2);
});

test("connect failure and send failure schedule a reconnect", async () => {
  let fail = true;
  const h = harness();
  const real = h.deps.connect;
  h.deps.connect = (url, handlers) => {
    if (fail) throw new Error("no network");
    return real(url, handlers);
  };
  await h.session.start();
  assert.equal(h.session.state.phase, "backoff");
  fail = false;
  h.fire(100);
  h.sockets[0]!.send = () => {
    throw new Error("broken");
  };
  h.sockets[0]!.hello();
  assert.equal(h.session.state.phase, "backoff");
});

test("stop closes normally, clears timers, and ignores later events", async () => {
  const h = await connected();
  h.session.stop();
  assert.deepEqual(h.sockets[0]!.closed, [1000]);
  assert.ok(h.timers.every((t) => !t.live));
  h.sockets[0]!.frame(create(2));
  await h.session.drain();
  assert.deepEqual(h.messages, []);
});

test("invalid frames are ignored", async () => {
  const h = harness();
  await h.session.start();
  const s = h.sockets[0]!;
  s.h.open();
  s.h.message("{not json");
  s.h.message(42);
  s.h.message(JSON.stringify({ op: "x" }));
  assert.equal(h.session.state.phase, "awaiting_hello");
  assert.equal(s.sent.length, 0);
});
