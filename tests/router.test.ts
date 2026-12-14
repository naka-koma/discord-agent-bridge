import { test } from "node:test";
import assert from "node:assert/strict";
import { routeMessage } from "../src/router.ts";
import type { RouteHints, RouterEvent, RouterPolicy } from "../src/router.ts";

const policy: RouterPolicy = {
  knownAgentIds: ["agent-a", "agent-b"],
  guilds: {
    "guild-1": {
      "chan-1": { allowedUserIds: ["user-1"], allowedAgentIds: ["agent-a", "agent-b"] },
      "chan-2": {
        allowedUserIds: ["user-1"],
        allowedAgentIds: ["agent-a", "agent-b"],
        defaultAgentId: "agent-b",
      },
    },
  },
};

const noHints: RouteHints = { replyTarget: () => undefined, activeRoute: () => undefined };

const base: RouterEvent = {
  messageId: "m-1",
  guildId: "guild-1",
  channelId: "chan-1",
  authorId: "user-1",
  authorIsBot: false,
  isWebhook: false,
  isSystem: false,
  explicitTargets: [],
};

const ev = (o: Partial<RouterEvent>): RouterEvent => ({ ...base, ...o });

test("explicit mention routes to that agent", () => {
  const d = routeMessage(ev({ explicitTargets: ["agent-a"] }), policy, noHints);
  assert.deepEqual(d, { kind: "route", agentId: "agent-a", contextId: "chan-1", reason: "explicit" });
});

test("unknown explicit target and two agent mentions fail closed", () => {
  const hints: RouteHints = { ...noHints, activeRoute: () => "agent-a" };
  assert.equal(routeMessage(ev({ explicitTargets: ["ghost"] }), policy, hints).kind, "ignore");
  assert.equal(
    routeMessage(ev({ explicitTargets: ["agent-a", "agent-b"] }), policy, hints).kind,
    "ignore",
  );
});

test("reply to an agent routes only in the same context", () => {
  const hints: RouteHints = {
    ...noHints,
    replyTarget: () => ({ agentId: "agent-b", contextId: "thread-1" }),
  };
  const ok = routeMessage(ev({ threadId: "thread-1", replyToMessageId: "m-0" }), policy, hints);
  assert.deepEqual(ok, { kind: "route", agentId: "agent-b", contextId: "thread-1", reason: "reply" });
  assert.equal(routeMessage(ev({ replyToMessageId: "m-0" }), policy, hints).kind, "ignore");
});

test("active participant route continues; ambient is ignored without opt-in", () => {
  const hints: RouteHints = {
    ...noHints,
    activeRoute: (ctx, user) => (ctx === "thread-1" && user === "user-1" ? "agent-a" : undefined),
  };
  const d = routeMessage(ev({ threadId: "thread-1" }), policy, hints);
  assert.equal(d.kind === "route" && d.reason, "active");
  assert.equal(routeMessage(ev({}), policy, noHints).kind, "ignore");
});

test("explicitly opted-in default agent handles ambient messages", () => {
  const d = routeMessage(ev({ channelId: "chan-2" }), policy, noHints);
  assert.deepEqual(d, { kind: "route", agentId: "agent-b", contextId: "chan-2", reason: "default" });
});

test("bot, webhook, system, out-of-scope and non-allowed users are ignored", () => {
  const mention = { explicitTargets: ["agent-a"] };
  for (const o of [
    { authorIsBot: true },
    { isWebhook: true },
    { isSystem: true },
    { guildId: "guild-x" },
    { guildId: undefined },
    { channelId: "chan-x" },
    { authorId: "user-9" },
  ]) {
    assert.equal(routeMessage(ev({ ...mention, ...o }), policy, noHints).kind, "ignore");
  }
});
