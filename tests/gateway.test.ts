import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_GATEWAY_URL,
  FATAL_CLOSE_CODES,
  createState,
  parseCheckpoint,
  reduce,
  serializeCheckpoint,
  validateResumeUrl,
  type GatewayAction,
  type GatewayConfig,
  type GatewayEvent,
  type GatewayState,
} from "../src/gateway.ts";

const config: GatewayConfig = {
  retryBudget: 3,
  backoffMs: (attempt) => 100 * 2 ** attempt,
  heartbeatJitter: 0.5,
};

const checkpoint = {
  sessionId: "session-example",
  resumeUrl: DEFAULT_GATEWAY_URL,
  seq: 7,
};

function run(state: GatewayState, ...events: GatewayEvent[]) {
  const actions: GatewayAction[] = [];
  let current = state;
  for (const event of events) {
    const result = reduce(current, event, config);
    current = result.state;
    actions.push(...result.actions);
  }
  return { state: current, actions };
}

const hello = (ms = 1000): GatewayEvent => ({ type: "message", op: 10, d: { heartbeat_interval: ms } });
const ack: GatewayEvent = { type: "message", op: 11 };
const beat: GatewayEvent = { type: "timer", name: "heartbeat" };
const ready = (s = 1): GatewayEvent => ({
  type: "message",
  op: 0,
  t: "READY",
  s,
  d: { session_id: "session-example", resume_gateway_url: "wss://gateway.discord.gg" },
});

function connected(cp?: unknown) {
  return run(createState(), { type: "start", checkpoint: cp }, { type: "socket_open" }, hello());
}

test("fresh start: HELLO schedules jittered heartbeat then IDENTIFY", () => {
  const { state, actions } = run(createState(), { type: "start" }, { type: "socket_open" }, hello(1000));
  assert.deepEqual(actions, [
    { type: "connect", url: DEFAULT_GATEWAY_URL },
    { type: "set_timer", name: "heartbeat", delayMs: 500 },
    { type: "send_identify" },
  ]);
  assert.equal(state.phase, "handshaking");
});

test("valid checkpoint: connects to resume url and sends RESUME", () => {
  const { actions } = connected(checkpoint);
  assert.deepEqual(actions.at(-1), { type: "send_resume", sessionId: "session-example", seq: 7 });
  assert.equal(actions.some((a) => a.type === "send_identify"), false);
});

test("invalid checkpoint falls back to IDENTIFY; extra fields are dropped", () => {
  for (const bad of [null, "x", {}, { ...checkpoint, seq: 0 }, { ...checkpoint, sessionId: "" },
    { ...checkpoint, resumeUrl: "wss://example.invalid/" }]) {
    const { actions } = connected(bad);
    assert.deepEqual(actions.at(-1), { type: "send_identify" });
  }
  const parsed = parseCheckpoint({ ...checkpoint, token: "synthetic-secret", intents: 1 });
  assert.deepEqual(parsed, checkpoint);
  const text = serializeCheckpoint({ ...(parsed as object), token: "synthetic-secret" } as never);
  assert.equal(text.includes("synthetic-secret"), false);
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["resumeUrl", "seq", "sessionId"]);
});

test("resume url must be exactly wss on the gateway host", () => {
  for (const ok of ["wss://gateway.discord.gg", "wss://gateway.discord.gg/", "wss://gateway.discord.gg/?v=10&encoding=json"]) {
    assert.equal(validateResumeUrl(ok), DEFAULT_GATEWAY_URL);
  }
  for (const bad of [
    "ws://gateway.discord.gg",
    "https://gateway.discord.gg",
    "wss://gateway.discord.gg:8443",
    "wss://user@gateway.discord.gg",
    "wss://gateway.discord.gg@host.example",
    "wss://gateway.discord.gg.example",
    "wss://evil-gateway.discord.gg",
    "wss://sub.gateway.discord.gg",
    "wss://GATEWAY.discord.gg",
    "wss://gateway.discord.gg/other",
    "wss://gateway.discord.gg/#frag",
    "wss://gateway.discord.gg\\@host.example",
    " wss://gateway.discord.gg",
    "",
    42,
    null,
  ]) {
    assert.equal(validateResumeUrl(bad), null, String(bad));
  }
});

test("heartbeat tick sends current seq, re-arms, and ACK clears pending state", () => {
  let r = run(connected().state, ready(3));
  r = run(r.state, beat);
  assert.deepEqual(r.actions, [
    { type: "send_heartbeat", seq: 3 },
    { type: "set_timer", name: "heartbeat", delayMs: 1000 },
  ]);
  assert.equal(r.state.awaitingAck, true);
  r = run(r.state, ack, beat);
  assert.equal(r.actions[0]?.type, "send_heartbeat");
});

test("missing ACK before next heartbeat closes resumably and reconnects with checkpoint", () => {
  let r = run(connected().state, ready(2), beat, beat);
  assert.deepEqual(r.actions.slice(-2), [
    { type: "clear_timer", name: "heartbeat" },
    { type: "close_socket", code: 4000 },
  ]);
  r = run(r.state, { type: "socket_closed", code: 4000 });
  assert.equal(r.state.phase, "backoff");
  assert.equal(r.state.checkpoint?.seq, 2);
  r = run(r.state, { type: "timer", name: "reconnect" });
  assert.deepEqual(r.actions, [{ type: "connect", url: DEFAULT_GATEWAY_URL }]);
});

test("dispatch tracks seq monotonically; READY/RESUMED mark ready", () => {
  let r = run(connected().state, ready(1));
  assert.equal(r.state.phase, "ready");
  assert.deepEqual(r.state.checkpoint, { sessionId: "session-example", resumeUrl: DEFAULT_GATEWAY_URL, seq: 1 });
  r = run(r.state,
    { type: "message", op: 0, t: "MESSAGE_CREATE", s: 5 },
    { type: "message", op: 0, t: "MESSAGE_CREATE", s: 4 },
    { type: "message", op: 0, t: "MESSAGE_CREATE", s: "9" as never },
  );
  assert.equal(r.state.seq, 5);
  assert.equal(r.state.checkpoint?.seq, 5);

  const resumed = run(connected(checkpoint).state, { type: "message", op: 0, t: "RESUMED", s: 8, d: {} });
  assert.equal(resumed.state.phase, "ready");
  assert.equal(resumed.state.checkpoint?.seq, 8);
});

test("READY with untrusted resume url yields no checkpoint", () => {
  const r = run(connected().state, {
    type: "message", op: 0, t: "READY", s: 1,
    d: { session_id: "session-example", resume_gateway_url: "wss://host.example" },
  });
  assert.equal(r.state.phase, "ready");
  assert.equal(r.state.checkpoint, null);
});

test("opcode 7 closes resumably and keeps the checkpoint", () => {
  let r = run(connected().state, ready(4), { type: "message", op: 7 });
  assert.deepEqual(r.actions.at(-1), { type: "close_socket", code: 4000 });
  r = run(r.state, { type: "socket_closed", code: 4000 }, { type: "timer", name: "reconnect" },
    { type: "socket_open" }, hello());
  assert.deepEqual(r.actions.at(-1), { type: "send_resume", sessionId: "session-example", seq: 4 });
});

test("opcode 9 honours the resumable boolean", () => {
  const base = run(connected().state, ready(4)).state;
  const keep = run(base, { type: "message", op: 9, d: true });
  assert.notEqual(keep.state.checkpoint, null);
  const drop = run(base, { type: "message", op: 9, d: false });
  assert.equal(drop.state.checkpoint, null);
  const after = run(drop.state, { type: "socket_closed", code: 4000 }, { type: "timer", name: "reconnect" },
    { type: "socket_open" }, hello());
  assert.deepEqual(after.actions.at(-1), { type: "send_identify" });
  const nonBool = run(base, { type: "message", op: 9, d: "true" });
  assert.equal(nonBool.state.checkpoint, null);
});

test("fatal close codes stop without retry", () => {
  for (const code of FATAL_CLOSE_CODES) {
    const r = run(connected(checkpoint).state, { type: "socket_closed", code });
    assert.equal(r.state.phase, "fatal");
    assert.equal(r.state.checkpoint, null);
    assert.equal(r.actions.some((a) => a.type === "set_timer"), false);
    assert.equal(r.actions.at(-1)?.type, "fatal");
    assert.equal(run(r.state, { type: "timer", name: "reconnect" }).actions.length, 0);
  }
});

test("session-lost close codes force IDENTIFY; other codes keep resume", () => {
  for (const code of [4007, 4009, 1000]) {
    const r = run(connected(checkpoint).state, { type: "socket_closed", code });
    assert.equal(r.state.checkpoint, null, String(code));
  }
  for (const code of [1006, 4000, 4001, 4002, 4003, 4005, 4008]) {
    const r = run(connected(checkpoint).state, { type: "socket_closed", code });
    assert.notEqual(r.state.checkpoint, null, String(code));
    assert.equal(r.state.phase, "backoff");
  }
});

test("backoff comes from config, budget is enforced, READY resets it", () => {
  let r = run(connected().state);
  const delays: number[] = [];
  for (let i = 0; i < 3; i++) {
    r = run(r.state, { type: "socket_closed", code: 1006 });
    const t = r.actions.find((a) => a.type === "set_timer" && a.name === "reconnect");
    delays.push(t && t.type === "set_timer" ? t.delayMs : -1);
    r = run(r.state, { type: "timer", name: "reconnect" }, { type: "socket_open" });
  }
  assert.deepEqual(delays, [100, 200, 400]);
  r = run(r.state, { type: "socket_closed", code: 1006 });
  assert.equal(r.state.phase, "failed");
  assert.equal(r.actions.at(-1)?.type, "give_up");

  let ok = run(connected().state, { type: "socket_closed", code: 1006 });
  ok = run(ok.state, { type: "timer", name: "reconnect" }, { type: "socket_open" }, hello(), ready(1));
  assert.equal(ok.state.attempts, 0);
});

test("invalid HELLO interval is rejected; stray events are ignored", () => {
  const r = run(createState(), { type: "start" }, { type: "socket_open" }, hello(0));
  assert.deepEqual(r.actions.at(-1), { type: "close_socket", code: 4000 });
  const idle = run(createState(), beat, hello(), ready(), { type: "socket_open" });
  assert.equal(idle.actions.length, 0);
  assert.equal(idle.state.phase, "idle");
});

test("stop clears timers, closes normally, and drops the session", () => {
  const r = run(connected(checkpoint).state, { type: "stop" });
  assert.equal(r.state.phase, "stopped");
  assert.equal(r.state.checkpoint, null);
  assert.deepEqual(r.actions, [
    { type: "clear_timer", name: "heartbeat" },
    { type: "clear_timer", name: "reconnect" },
    { type: "close_socket", code: 1000 },
  ]);
});
