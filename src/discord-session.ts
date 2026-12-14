/**
 * Injected Discord Gateway session driver.
 *
 * Bridges the pure reducer in gateway.ts to an injected socket and timers. It
 * performs no I/O of its own: no network, no logging, no environment access.
 * The host supplies the token and intents; they only appear in the IDENTIFY
 * frame handed to the socket and never in checkpoints or status events.
 *
 * Scope: one guild text-channel trial. Thread events are not supported and are
 * ignored (a thread message carries the thread id as its channel id, which is
 * never configured, and any payload that announces a thread is rejected
 * explicitly rather than guessing a parent).
 *
 * Acceptance contract: MESSAGE_CREATE events are handled strictly in order.
 * The checkpoint is stored only after `onMessage` resolved or the event was
 * deliberately ignored. If `onMessage` fails, the session halts: the socket is
 * closed, queued events are dropped, and the stored checkpoint still points
 * before the failed event, so the next `start()` resumes from there. Delivery
 * is therefore at-least-once; `onMessage` must deduplicate by message id.
 */

import {
  createState,
  reduce,
  serializeCheckpoint,
  NORMAL_CLOSE_CODE,
  type GatewayAction,
  type GatewayConfig,
  type GatewayEvent,
  type GatewayState,
} from "./gateway.ts";
import type { ChannelPolicy, RouterEvent } from "./router.ts";

export interface SessionSocket {
  send(data: string): void;
  close(code: number): void;
}

export interface SocketHandlers {
  open(): void;
  message(data: unknown): void;
  close(code: number): void;
}

export interface SessionPolicy {
  /** guildId -> channelId -> policy. Only allowedUserIds is used here. */
  guilds: Readonly<Record<string, Readonly<Record<string, Pick<ChannelPolicy, "allowedUserIds">>>>>;
  /** Bot user id -> agent id. Mentions of any other user are not targets. */
  botMentionIds: Readonly<Record<string, string>>;
}

/** Router-ready event plus the text the adapter needs. */
export interface InboundMessage extends RouterEvent {
  content: string;
}

export type SessionStatus =
  | { type: "ready" }
  | { type: "fatal"; reason: string }
  | { type: "give_up"; reason: string }
  | { type: "halted"; reason: "accept-failed" }
  | { type: "checkpoint-store-failed" };

export interface SessionDeps {
  /** Secret supplied by the host; used only to build IDENTIFY. */
  token: string;
  /** Minimal intents bitfield chosen by the host. */
  intents: number;
  gateway: GatewayConfig;
  policy: SessionPolicy;
  connect(url: string, handlers: SocketHandlers): SessionSocket;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** Must resolve only once the message is durably accepted. Must be idempotent per message id. */
  onMessage(message: InboundMessage): Promise<void>;
  onStatus?(status: SessionStatus): void;
  loadCheckpoint?(): Promise<string | null>;
  storeCheckpoint?(serialized: string): Promise<void>;
}

export interface DiscordSession {
  start(): Promise<void>;
  stop(): void;
  /** Resolves when all dispatches received so far are processed. */
  drain(): Promise<void>;
  readonly state: GatewayState;
}

const SNOWFLAKE = /^[0-9]{1,20}$/;
const MAX_FRAME_CHARS = 1_000_000;
const MAX_CONTENT_CHARS = 4000;
const MAX_MENTIONS = 100;
/** Default message and inline reply. Everything else is treated as system/unsupported. */
const MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isSnowflake = (v: unknown): v is string => typeof v === "string" && SNOWFLAKE.test(v);
const isSeq = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** Returns a router-ready message, or null when the event must be ignored. Never throws on bad input. */
export function normalizeMessageCreate(d: unknown, policy: SessionPolicy): InboundMessage | null {
  if (!isObj(d)) return null;
  const { id, channel_id, guild_id, author, content, type, mentions, message_reference } = d;
  if (!isSnowflake(id) || !isSnowflake(channel_id)) return null;
  if (!isSnowflake(guild_id)) return null; // DM or malformed
  if (!isObj(author)) return null;
  const authorId = author["id"];
  if (!isSnowflake(authorId)) return null;
  const bot = author["bot"];
  if (bot !== undefined && typeof bot !== "boolean") return null;
  if (bot === true) return null;
  if (d["webhook_id"] !== undefined && d["webhook_id"] !== null) return null;
  if (typeof type !== "number" || !MESSAGE_TYPES.has(type)) return null;
  if (d["thread"] !== undefined && d["thread"] !== null) return null; // threads unsupported
  if (typeof content !== "string" || content.length > MAX_CONTENT_CHARS) return null;

  const guild = Object.hasOwn(policy.guilds, guild_id) ? policy.guilds[guild_id] : undefined;
  const channel = guild && Object.hasOwn(guild, channel_id) ? guild[channel_id] : undefined;
  if (!channel || !channel.allowedUserIds.includes(authorId)) return null;

  const explicitTargets: string[] = [];
  if (mentions !== undefined) {
    if (!Array.isArray(mentions) || mentions.length > MAX_MENTIONS) return null;
    for (const m of mentions) {
      if (!isObj(m)) return null;
      const mid = m["id"];
      if (!isSnowflake(mid)) return null;
      const agent = Object.hasOwn(policy.botMentionIds, mid) ? policy.botMentionIds[mid] : undefined;
      if (agent !== undefined && !explicitTargets.includes(agent)) explicitTargets.push(agent);
    }
  }

  let replyToMessageId: string | undefined;
  if (message_reference !== undefined && message_reference !== null) {
    if (!isObj(message_reference)) return null;
    const refId = message_reference["message_id"];
    if (!isSnowflake(refId)) return null;
    const refChannel = message_reference["channel_id"];
    const refGuild = message_reference["guild_id"];
    if (refChannel !== undefined && refChannel !== channel_id) return null;
    if (refGuild !== undefined && refGuild !== guild_id) return null;
    replyToMessageId = refId;
  }

  return {
    messageId: id,
    guildId: guild_id,
    channelId: channel_id,
    authorId,
    authorIsBot: false,
    isWebhook: false,
    isSystem: false,
    explicitTargets,
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    content,
  };
}

interface Frame {
  op: number;
  d: unknown;
  s: number | null;
  t: string | null;
}

function parseFrame(data: unknown): Frame | null {
  if (typeof data !== "string" || data.length > MAX_FRAME_CHARS) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isObj(raw) || typeof raw["op"] !== "number" || !Number.isInteger(raw["op"])) return null;
  const s = raw["s"];
  const t = raw["t"];
  return {
    op: raw["op"],
    d: raw["d"],
    s: isSeq(s) ? s : null,
    t: typeof t === "string" ? t : null,
  };
}

export function createDiscordSession(deps: SessionDeps): DiscordSession {
  let state = createState();
  let socket: SessionSocket | null = null;
  let socketId = 0;
  let halted = false;
  let queue: Promise<void> = Promise.resolve();
  const timers = new Map<string, { id: number; handle: unknown }>();
  let timerSeq = 0;

  const status = (s: SessionStatus): void => {
    try {
      deps.onStatus?.(s);
    } catch {
      // A broken observer must not break the session.
    }
  };

  const detach = (): SessionSocket | null => {
    const old = socket;
    socket = null;
    socketId += 1; // events from the old socket are now stale
    return old;
  };

  const sendFrame = (frame: unknown): void => {
    const target = socket;
    if (!target) return;
    try {
      target.send(JSON.stringify(frame));
    } catch {
      detach();
      try {
        target.close(4000);
      } catch {
        // already broken
      }
      step({ type: "socket_closed", code: 1006 });
    }
  };

  const clearTimerByName = (name: string): void => {
    const t = timers.get(name);
    if (!t) return;
    timers.delete(name);
    deps.clearTimer(t.handle);
  };

  const perform = (action: GatewayAction): void => {
    switch (action.type) {
      case "connect": {
        const old = detach();
        try {
          old?.close(4000);
        } catch {
          // ignore
        }
        const id = socketId;
        const handlers: SocketHandlers = {
          open: () => id === socketId && step({ type: "socket_open" }),
          message: (data) => id === socketId && onFrame(data),
          close: (code) => {
            if (id !== socketId) return;
            socket = null;
            step({ type: "socket_closed", code: Number.isInteger(code) ? code : 1006 });
          },
        };
        try {
          socket = deps.connect(action.url, handlers);
        } catch {
          socket = null;
          step({ type: "socket_closed", code: 1006 });
        }
        return;
      }
      case "close_socket": {
        const old = detach();
        try {
          old?.close(action.code);
        } catch {
          // ignore; we treat the socket as closed either way
        }
        // Do not wait for the server's close event: it is stale now.
        if (old && action.code !== NORMAL_CLOSE_CODE) step({ type: "socket_closed", code: action.code });
        return;
      }
      case "send_identify":
        sendFrame({
          op: 2,
          d: {
            token: deps.token,
            intents: deps.intents,
            properties: { os: "linux", browser: "bridge", device: "bridge" },
          },
        });
        return;
      case "send_resume":
        sendFrame({
          op: 6,
          d: { token: deps.token, session_id: action.sessionId, seq: action.seq },
        });
        return;
      case "send_heartbeat":
        sendFrame({ op: 1, d: action.seq });
        return;
      case "set_timer": {
        clearTimerByName(action.name);
        const id = (timerSeq += 1);
        const name = action.name;
        const handle = deps.setTimer(() => {
          if (timers.get(name)?.id !== id) return;
          timers.delete(name);
          step({ type: "timer", name });
        }, action.delayMs);
        timers.set(name, { id, handle });
        return;
      }
      case "clear_timer":
        clearTimerByName(action.name);
        return;
      case "ready":
        status({ type: "ready" });
        return;
      case "fatal":
        status({ type: "fatal", reason: action.reason });
        return;
      case "give_up":
        status({ type: "give_up", reason: action.reason });
        return;
    }
  };

  function step(event: GatewayEvent): void {
    const result = reduce(state, event, deps.gateway);
    state = result.state;
    for (const action of result.actions) perform(action);
  }

  function halt(): void {
    if (halted) return;
    halted = true;
    status({ type: "halted", reason: "accept-failed" });
    step({ type: "stop" });
  }

  function onFrame(data: unknown): void {
    const frame = parseFrame(data);
    if (!frame || halted) return;
    const prevSeq = state.seq;
    step({ type: "message", op: frame.op, d: frame.d, s: frame.s, t: frame.t });
    if (frame.op !== 0 || frame.s === null) return;
    if (state.phase !== "handshaking" && state.phase !== "ready") return;
    if (prevSeq !== null && frame.s <= prevSeq) return; // replayed sequence
    const snap = state.checkpoint
      ? { sessionId: state.checkpoint.sessionId, resumeUrl: state.checkpoint.resumeUrl }
      : null;
    const { s, t, d } = frame;
    queue = queue.then(() => process(s, t, d, snap));
  }

  async function process(
    seq: number,
    type: string | null,
    d: unknown,
    snap: { sessionId: string; resumeUrl: string } | null,
  ): Promise<void> {
    if (halted) return;
    try {
      if (type === "MESSAGE_CREATE") {
        const message = normalizeMessageCreate(d, deps.policy);
        if (message) await deps.onMessage(message);
      }
    } catch {
      halt();
      return;
    }
    if (halted || !snap || !deps.storeCheckpoint) return;
    if (state.checkpoint?.sessionId !== snap.sessionId) return; // session changed meanwhile
    try {
      await deps.storeCheckpoint(serializeCheckpoint({ ...snap, seq }));
    } catch {
      status({ type: "checkpoint-store-failed" });
    }
  }

  return {
    async start() {
      if (state.phase !== "idle" && state.phase !== "stopped" && !halted) return;
      const stored = deps.loadCheckpoint ? await deps.loadCheckpoint() : null;
      let checkpoint: unknown = null;
      if (stored !== null) {
        try {
          checkpoint = JSON.parse(stored);
        } catch {
          checkpoint = null;
        }
      }
      halted = false;
      state = createState();
      step({ type: "start", checkpoint });
    },
    stop() {
      halted = true; // drop queued dispatches
      step({ type: "stop" });
    },
    drain: () => queue,
    get state() {
      return state;
    },
  };
}
