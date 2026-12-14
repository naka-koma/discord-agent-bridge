import { DurableObject } from "cloudflare:workers";
import { loadConfig, type Env as ConversationEnv, type Result } from "./conversation.ts";
import { createDiscordSession, type DiscordSession, type InboundMessage, type SocketHandlers } from "./discord-session.ts";
import { validateResumeUrl } from "./gateway.ts";
import { sendReply, isSnowflake } from "./discord-rest.ts";

export interface PilotEnv extends ConversationEnv {
  DISCORD_PILOT: DurableObjectNamespace<DiscordPilotDO>;
  PILOT_ENABLED?: string;
  PILOT_OPERATOR_TOKEN?: string;
  PILOT_GUILD_ID?: string;
  PILOT_CHANNEL_ID?: string;
  PILOT_USER_ID?: string;
  PILOT_BOT_ID?: string;
  DISCORD_BOT_TOKEN?: string;
}

const lifetimeMs = 180_000;
const command = "bridge smoke test";
const reply = "Bridge smoke test: message received.";
type PilotOutcome = "idle" | "connecting" | "ready" | "attempting" | "sent" | "rejected" | "unknown" | "stopped" | "expired" | "connection-failed";
type PilotConfig = { guildId: string; channelId: string; userId: string; botId: string; agentId: string; token: string };
type Job = { jobId: number; nonce: string; agentId: string };
type Reply = { jobId: number; agentId: string; guildId: string; channelId: string; replyToMessageId: string; content: string };

const result = (status: number, body: Record<string, unknown>): Result => ({ status, body });
const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

export function pilotConfig(env: PilotEnv): PilotConfig | null {
  const { PILOT_GUILD_ID: guildId, PILOT_CHANNEL_ID: channelId, PILOT_USER_ID: userId, PILOT_BOT_ID: botId, DISCORD_BOT_TOKEN: token } = env;
  if (env.PILOT_ENABLED !== "enabled" || env.BRIDGE_FIXTURES === "enabled") return null;
  if (!isSnowflake(guildId) || !isSnowflake(channelId) || !isSnowflake(userId) || !isSnowflake(botId)) return null;
  if (typeof token !== "string" || !/^[A-Za-z0-9._-]{20,256}$/.test(token)) return null;
  const config = loadConfig(env);
  if (!config) return null;
  const policy = config.policy.guilds[guildId]?.[channelId];
  if (!policy || policy.defaultAgentId !== undefined || policy.allowedUserIds.length !== 1 || policy.allowedUserIds[0] !== userId ||
      policy.allowedAgentIds.length !== 1 || policy.allowedAgentIds[0] !== config.adapterAgentId) return null;
  return { guildId, channelId, userId, botId, token, agentId: config.adapterAgentId };
}

/** The only outbound socket target for this bounded trial is the canonical Gateway. */
function openGateway(url: string, handlers: SocketHandlers) {
  let socket: WebSocket | null = null;
  let closed = false;
  const cleanUrl = validateResumeUrl(url);
  if (cleanUrl === null) throw new Error("invalid-gateway");
  const target = new URL(cleanUrl);
  target.protocol = "https:";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const fail = (code: number) => {
    if (closed) return;
    closed = true;
    handlers.close(code);
  };
  void fetch(target, {
    headers: { Upgrade: "websocket" }, redirect: "manual", signal: controller.signal,
  }).then((response) => {
    const offered = response.webSocket;
    if (!offered || response.status !== 101) { fail(1006); return; }
    if (closed) { offered.accept(); offered.close(1000); return; }
    socket = offered;
    socket.addEventListener("message", (event) => { if (!closed) handlers.message(event.data); });
    socket.addEventListener("close", (event) => fail(event.code));
    socket.addEventListener("error", () => {
      try { socket?.close(4000); } catch { /* socket may already be closed */ }
      fail(1006);
    });
    socket.accept();
    handlers.open();
  }).catch(() => fail(1006)).finally(() => clearTimeout(timeout));
  return {
    send(data: string) {
      if (socket === null || closed || socket.readyState !== WebSocket.OPEN) throw new Error("socket-not-open");
      socket.send(data);
    },
    close(code: number) {
      if (closed) return;
      closed = true;
      controller.abort();
      try { socket?.close(code); } finally { handlers.close(code); }
    },
  };
}

export class DiscordPilotDO extends DurableObject<PilotEnv> {
  private session: DiscordSession | null = null;
  private generation = 0;
  private outcome: PilotOutcome = "idle";
  private expiry = 0;
  private attempted = false;

  private async updateOutcome(outcome: PilotOutcome) {
    this.outcome = outcome;
    await this.ctx.storage.put("last-outcome", outcome);
  }

  async start(): Promise<Result> {
    const config = pilotConfig(this.env);
    if (!config) return result(503, { error: "pilot-not-configured" });
    if (this.session && Date.now() < this.expiry) return result(409, { error: "pilot-already-running" });
    // Prevent overlapping passes and accidental repeats across isolate recreation.
    const now = Date.now();
    const permitted = await this.ctx.storage.transaction(async (tx) => {
      const until = await tx.get<number>("expiry");
      if (until !== undefined && until > now) return false;
      await tx.put("expiry", now + lifetimeMs);
      return true;
    });
    if (!permitted) return result(409, { error: "pilot-already-running" });
    this.expiry = now + lifetimeMs;
    this.attempted = false;
    const generation = ++this.generation;
    await this.ctx.storage.setAlarm(this.expiry);
    await this.updateOutcome("connecting");
    try {
      const response = await fetch("https://discord.com/api/v10/users/@me", {
        headers: { Authorization: "Bot " + config.token },
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      const identity = response.ok ? record(await response.json()) : undefined;
      if (identity?.id !== config.botId || identity.bot !== true) {
        await this.finish("rejected", generation);
        return result(403, { error: "bot-identity-unverified" });
      }
    } catch {
      await this.finish("connection-failed", generation);
      return result(503, { error: "bot-identity-unavailable" });
    }
    if (generation !== this.generation || Date.now() >= this.expiry) return result(409, { error: "pilot-stopped" });

    this.session = createDiscordSession({
      token: config.token,
      // GUILDS and GUILD_MESSAGES. Direct bot mentions do not require MESSAGE_CONTENT.
      intents: 1 | 512,
      gateway: { retryBudget: 2, backoffMs: (attempt) => 5000 * (attempt + 1), heartbeatJitter: Math.random() },
      policy: { guilds: { [config.guildId]: { [config.channelId]: { allowedUserIds: [config.userId] } } },
        botMentionIds: { [config.botId]: config.agentId } },
      connect: openGateway,
      setTimer: (callback, delay) => setTimeout(() => {
        if (generation === this.generation && Date.now() < this.expiry) callback();
      }, delay),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      onMessage: async (message) => {
        if (generation === this.generation) await this.onMessage(config, message);
      },
      onStatus: (status) => {
        if (generation !== this.generation || this.attempted || Date.now() >= this.expiry) return;
        if (status.type === "ready") this.ctx.waitUntil(this.updateOutcome("ready"));
        if (status.type === "fatal" || status.type === "give_up" || status.type === "halted") {
          this.ctx.waitUntil(this.finish("connection-failed", generation));
        }
      },
    });
    try { await this.session.start(); } catch { await this.finish("connection-failed", generation); }
    return result(202, { status: this.outcome, expiresInSeconds: 180 });
  }

  async status(): Promise<Result> {
    const stored = await this.ctx.storage.get<PilotOutcome>("last-outcome");
    const expiry = await this.ctx.storage.get<number>("expiry");
    // A recreated instance has no socket; don't report the dead in-memory connection as ready.
    const reported = this.session ? this.outcome : (
      stored === "ready" || stored === "connecting" || stored === "attempting"
        ? (stored === "attempting" ? "unknown" : "connection-failed")
        : stored ?? "idle"
    );
    return result(200, { status: reported, active: this.session !== null && (expiry ?? 0) > Date.now() });
  }

  async stop(): Promise<Result> {
    await this.finish(this.attempted && this.outcome === "attempting" ? "unknown" : "stopped", this.generation);
    return result(200, { status: this.outcome });
  }

  async alarm(): Promise<void> {
    const expiry = await this.ctx.storage.get<number>("expiry");
    if (expiry === undefined || expiry > Date.now()) return;
    const prior = await this.ctx.storage.get<PilotOutcome>("last-outcome");
    await this.finish(prior === "attempting" ? "unknown" : "expired", this.generation);
  }

  private async finish(outcome: PilotOutcome, generation: number) {
    if (generation !== this.generation) return;
    ++this.generation;
    const session = this.session;
    this.session = null;
    session?.stop();
    this.expiry = 0;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete("expiry");
    await this.updateOutcome(outcome);
  }

  private async onMessage(config: PilotConfig, message: InboundMessage): Promise<void> {
    const generation = this.generation;
    if (this.attempted || Date.now() >= this.expiry || message.channelId !== config.channelId ||
        message.guildId !== config.guildId || message.authorId !== config.userId ||
        message.explicitTargets.length !== 1 || message.explicitTargets[0] !== config.agentId) return;
    const expected = new RegExp("^<@!?" + config.botId + ">\\s+" + command + "$", "i");
    if (!expected.test(message.content.trim())) return;
    this.attempted = true;
    await this.updateOutcome("attempting");
    const inbox = this.env.CONVERSATION.get(this.env.CONVERSATION.idFromName("discord-pilot"));
    try {
      const added = (await inbox.ingest({ ...message, content: command })) as unknown as Result;
      if (added.status !== 202 || typeof added.body.jobId !== "number") {
        await this.finish(added.body.status === "duplicate" ? "unknown" : "rejected", generation);
        return;
      }
      const claimed = (await inbox.claim()) as unknown as Result;
      const rawJob = record(claimed.body.job);
      if (!rawJob || rawJob.jobId !== added.body.jobId || typeof rawJob.nonce !== "string" || rawJob.agentId !== config.agentId) {
        await this.finish("unknown", generation);
        return;
      }
      const job = rawJob as unknown as Job;
      const done = (await inbox.complete({ jobId: job.jobId, nonce: job.nonce, text: reply })) as unknown as Result;
      if (done.status !== 200 || done.body.status !== "completed" || generation !== this.generation || Date.now() >= this.expiry) {
        await this.finish("unknown", generation);
        return;
      }
      const stored = (await inbox.replyForJob(job.jobId)) as unknown as Result;
      const origin = record(stored.body.reply) as unknown as Reply | undefined;
      if (!origin || origin.jobId !== job.jobId || origin.agentId !== config.agentId ||
          origin.guildId !== config.guildId || origin.channelId !== config.channelId ||
          origin.replyToMessageId !== message.messageId || origin.content !== reply) {
        await this.finish("unknown", generation);
        return;
      }
      // The single send happens only after durable idempotency checks. Never retry it.
      const send = await sendReply({ fetch: (url, init) => fetch(url, init), token: config.token }, {
        channelId: origin.channelId, originMessageId: origin.replyToMessageId, content: origin.content, nonce: job.jobId,
      });
      await this.finish(send.kind === "sent" ? "sent" : send.kind === "ambiguous" ? "unknown" : "rejected", generation);
    } catch {
      await this.finish("unknown", generation);
    }
  }
}
