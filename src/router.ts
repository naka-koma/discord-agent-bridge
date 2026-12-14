// Pure routing: one inbound Discord event -> at most one agent. No I/O, no dependencies.

export interface RouterEvent {
  messageId: string;
  guildId?: string;
  /** Channel id; for a thread message this is the parent channel. */
  channelId: string;
  threadId?: string;
  authorId: string;
  authorIsBot: boolean;
  isWebhook: boolean;
  /** True for system/untrusted non-user message types. */
  isSystem: boolean;
  /** Agent targets explicitly mentioned, already extracted by the transport. */
  explicitTargets: readonly string[];
  replyToMessageId?: string;
}

export interface ChannelPolicy {
  /** Only these users may trigger routing here (default deny). */
  allowedUserIds: readonly string[];
  /** Agents permitted in this channel. */
  allowedAgentIds: readonly string[];
  /** Ambient messages go here only if set (explicit opt-in). */
  defaultAgentId?: string;
}

export interface RouterPolicy {
  /** guildId -> channelId -> policy. Anything absent is out of scope. */
  guilds: Readonly<Record<string, Readonly<Record<string, ChannelPolicy>>>>;
  /** Known agent ids. */
  knownAgentIds: readonly string[];
}

export interface RouteHints {
  /** Agent that authored the given message, and the context it was in. */
  replyTarget(messageId: string): { agentId: string; contextId: string } | undefined;
  /** Agent actively conversing with this user in this context. */
  activeRoute(contextId: string, userId: string): string | undefined;
}

export type RouteReason = "explicit" | "reply" | "active" | "default";

export type RouteDecision =
  | { kind: "route"; agentId: string; contextId: string; reason: RouteReason }
  | { kind: "ignore"; reason: string };

const ignore = (reason: string): RouteDecision => ({ kind: "ignore", reason });

export function routeMessage(
  event: RouterEvent,
  policy: RouterPolicy,
  hints: RouteHints,
): RouteDecision {
  if (event.authorIsBot) return ignore("bot-author");
  if (event.isWebhook) return ignore("webhook");
  if (event.isSystem) return ignore("system-event");
  if (!event.guildId) return ignore("out-of-scope");

  const channel = Object.hasOwn(policy.guilds, event.guildId)
    ? policy.guilds[event.guildId]
    : undefined;
  const channelPolicy =
    channel && Object.hasOwn(channel, event.channelId) ? channel[event.channelId] : undefined;
  if (!channelPolicy) return ignore("out-of-scope");
  if (!channelPolicy.allowedUserIds.includes(event.authorId)) return ignore("participant-not-allowed");

  const contextId = event.threadId ?? event.channelId;
  const permitted = (agentId: string | undefined): agentId is string =>
    agentId !== undefined &&
    policy.knownAgentIds.includes(agentId) &&
    channelPolicy.allowedAgentIds.includes(agentId);
  const route = (agentId: string, reason: RouteReason): RouteDecision => ({
    kind: "route",
    agentId,
    contextId,
    reason,
  });

  const targets = [...new Set(event.explicitTargets)];
  if (targets.length > 1) return ignore("multiple-explicit-targets");
  if (targets.length === 1) {
    const target = targets[0];
    return permitted(target) ? route(target, "explicit") : ignore("unknown-explicit-target");
  }

  if (event.replyToMessageId !== undefined) {
    const replied = hints.replyTarget(event.replyToMessageId);
    if (replied) {
      return replied.contextId === contextId && permitted(replied.agentId)
        ? route(replied.agentId, "reply")
        : ignore("reply-target-invalid");
    }
  }

  const active = hints.activeRoute(contextId, event.authorId);
  if (active !== undefined) {
    return permitted(active) ? route(active, "active") : ignore("active-route-invalid");
  }

  if (channelPolicy.defaultAgentId !== undefined) {
    return permitted(channelPolicy.defaultAgentId)
      ? route(channelPolicy.defaultAgentId, "default")
      : ignore("default-agent-invalid");
  }

  return ignore("no-route");
}
