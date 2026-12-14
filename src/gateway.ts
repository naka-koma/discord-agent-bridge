/**
 * Pure Discord Gateway handshake/session state machine.
 *
 * No I/O, no timers, no sockets, no credentials. A host feeds `GatewayEvent`s
 * into `reduce` and performs the returned `GatewayAction`s (open a socket,
 * send a frame, arm/cancel a timer). The host builds IDENTIFY/RESUME payloads
 * itself, so tokens and intents never enter this module or its checkpoints.
 *
 * Host contract:
 * - Timers are named; arming a name replaces any pending timer of that name.
 * - Drop socket events from a socket that is no longer the current one.
 */

export const GATEWAY_HOST = "gateway.discord.gg";
export const DEFAULT_GATEWAY_URL = `wss://${GATEWAY_HOST}/?v=10&encoding=json`;

/** Close codes after which reconnecting cannot succeed without operator action. */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  4004, // authentication failed
  4010, // invalid shard
  4011, // sharding required
  4012, // invalid API version
  4013, // invalid intents
  4014, // disallowed intents
]);

/** Close codes after which the session is gone, so we must IDENTIFY afresh. */
export const SESSION_LOST_CLOSE_CODES: ReadonlySet<number> = new Set([
  4007, // invalid seq
  4009, // session timed out
]);

/** Close code used when we drop a connection but want to keep the session. */
export const RESUMABLE_CLOSE_CODE = 4000;
export const NORMAL_CLOSE_CODE = 1000;

/** Everything needed to resume. Deliberately contains no credentials. */
export interface Checkpoint {
  readonly sessionId: string;
  readonly resumeUrl: string;
  readonly seq: number;
}

export type Phase =
  | "idle"
  | "connecting"
  | "awaiting_hello"
  | "handshaking"
  | "ready"
  | "closing"
  | "backoff"
  | "stopped"
  | "fatal"
  | "failed";

export interface GatewayState {
  readonly phase: Phase;
  readonly checkpoint: Checkpoint | null;
  /** Consecutive failed connection attempts since the last READY/RESUMED. */
  readonly attempts: number;
  readonly heartbeatIntervalMs: number | null;
  readonly awaitingAck: boolean;
  /** Last dispatch sequence seen on this connection or restored from checkpoint. */
  readonly seq: number | null;
  /** Set when phase is "fatal" or "failed". */
  readonly reason: string | null;
}

export interface GatewayConfig {
  /** Maximum consecutive failed attempts before giving up. */
  readonly retryBudget: number;
  /** Delay before reconnect attempt number `attempt` (0-based). */
  readonly backoffMs: (attempt: number) => number;
  /** Fraction in [0, 1) applied to the heartbeat interval for the first beat. */
  readonly heartbeatJitter: number;
}

export type TimerName = "heartbeat" | "reconnect";

export type GatewayEvent =
  | { readonly type: "start"; readonly checkpoint?: unknown }
  | { readonly type: "stop" }
  | { readonly type: "socket_open" }
  | { readonly type: "socket_closed"; readonly code: number }
  | { readonly type: "timer"; readonly name: TimerName }
  | {
      readonly type: "message";
      readonly op: number;
      readonly d?: unknown;
      readonly s?: number | null;
      readonly t?: string | null;
    };

export type GatewayAction =
  | { readonly type: "connect"; readonly url: string }
  | { readonly type: "close_socket"; readonly code: number }
  | { readonly type: "send_identify" }
  | {
      readonly type: "send_resume";
      readonly sessionId: string;
      readonly seq: number;
    }
  | { readonly type: "send_heartbeat"; readonly seq: number | null }
  | {
      readonly type: "set_timer";
      readonly name: TimerName;
      readonly delayMs: number;
    }
  | { readonly type: "clear_timer"; readonly name: TimerName }
  | { readonly type: "ready" }
  | { readonly type: "fatal"; readonly reason: string }
  | { readonly type: "give_up"; readonly reason: string };

export interface ReduceResult {
  readonly state: GatewayState;
  readonly actions: readonly GatewayAction[];
}

export function createState(): GatewayState {
  return {
    phase: "idle",
    checkpoint: null,
    attempts: 0,
    heartbeatIntervalMs: null,
    awaitingAck: false,
    seq: null,
    reason: null,
  };
}

const RESUME_URL_PATTERN = /^wss:\/\/gateway\.discord\.gg\/?(\?[A-Za-z0-9=&._-]*)?$/;

/**
 * Returns a normalized URL if `raw` targets exactly the Discord Gateway host
 * over wss, else null. The returned value is rebuilt from constants, so the
 * server-provided string is never used as a fetch target itself.
 */
export function validateResumeUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !RESUME_URL_PATTERN.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "wss:" ||
    url.hostname !== GATEWAY_HOST ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  return DEFAULT_GATEWAY_URL;
}

function isSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Whitelist-parse untrusted stored data; unknown fields are dropped. */
export function parseCheckpoint(raw: unknown): Checkpoint | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const resumeUrl = validateResumeUrl(rec["resumeUrl"]);
  const sessionId = rec["sessionId"];
  const seq = rec["seq"];
  if (resumeUrl === null) return null;
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;
  if (!isSeq(seq)) return null;
  return { sessionId, resumeUrl, seq };
}

/** Whitelist-serialize: only the three checkpoint fields can ever appear. */
export function serializeCheckpoint(checkpoint: Checkpoint): string {
  return JSON.stringify({
    sessionId: checkpoint.sessionId,
    resumeUrl: checkpoint.resumeUrl,
    seq: checkpoint.seq,
  });
}

function withCheckpointSeq(state: GatewayState, seq: number): GatewayState {
  return {
    ...state,
    seq,
    checkpoint: state.checkpoint ? { ...state.checkpoint, seq } : null,
  };
}

function beginClose(
  state: GatewayState,
  code: number,
  keepSession: boolean,
): ReduceResult {
  return {
    state: {
      ...state,
      phase: "closing",
      awaitingAck: false,
      checkpoint: keepSession ? state.checkpoint : null,
      seq: keepSession ? state.seq : null,
    },
    actions: [
      { type: "clear_timer", name: "heartbeat" },
      { type: "close_socket", code },
    ],
  };
}

function scheduleReconnect(
  state: GatewayState,
  config: GatewayConfig,
): ReduceResult {
  if (state.attempts >= config.retryBudget) {
    const reason = "retry budget exhausted";
    return {
      state: { ...state, phase: "failed", reason },
      actions: [
        { type: "clear_timer", name: "heartbeat" },
        { type: "give_up", reason },
      ],
    };
  }
  const raw = config.backoffMs(state.attempts);
  const delayMs = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  return {
    state: {
      ...state,
      phase: "backoff",
      attempts: state.attempts + 1,
      awaitingAck: false,
      heartbeatIntervalMs: null,
    },
    actions: [
      { type: "clear_timer", name: "heartbeat" },
      { type: "set_timer", name: "reconnect", delayMs },
    ],
  };
}

function connectTo(state: GatewayState): ReduceResult {
  return {
    state: { ...state, phase: "connecting" },
    actions: [
      { type: "connect", url: state.checkpoint?.resumeUrl ?? DEFAULT_GATEWAY_URL },
    ],
  };
}

function onSocketClosed(
  state: GatewayState,
  code: number,
  config: GatewayConfig,
): ReduceResult {
  if (FATAL_CLOSE_CODES.has(code)) {
    const reason = `fatal close code ${code}`;
    return {
      state: { ...state, phase: "fatal", checkpoint: null, seq: null, reason },
      actions: [
        { type: "clear_timer", name: "heartbeat" },
        { type: "clear_timer", name: "reconnect" },
        { type: "fatal", reason },
      ],
    };
  }
  let next = state;
  // When we initiated the close, the session decision was already made.
  if (state.phase !== "closing") {
    const lost =
      SESSION_LOST_CLOSE_CODES.has(code) ||
      code === 1000 ||
      code === 1001;
    if (lost) next = { ...next, checkpoint: null, seq: null };
  }
  return scheduleReconnect(next, config);
}

function onHello(state: GatewayState, d: unknown, config: GatewayConfig): ReduceResult {
  const interval =
    typeof d === "object" && d !== null
      ? (d as Record<string, unknown>)["heartbeat_interval"]
      : undefined;
  if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) {
    return beginClose(state, RESUMABLE_CLOSE_CODE, true);
  }
  const jitter = Math.min(Math.max(config.heartbeatJitter, 0), 1);
  const firstDelay = Math.floor(interval * jitter);
  const handshake: GatewayAction = state.checkpoint
    ? {
        type: "send_resume",
        sessionId: state.checkpoint.sessionId,
        seq: state.checkpoint.seq,
      }
    : { type: "send_identify" };
  return {
    state: {
      ...state,
      phase: "handshaking",
      heartbeatIntervalMs: interval,
      awaitingAck: false,
    },
    actions: [{ type: "set_timer", name: "heartbeat", delayMs: firstDelay }, handshake],
  };
}

function onHeartbeatTimer(state: GatewayState): ReduceResult {
  if (
    (state.phase !== "handshaking" && state.phase !== "ready") ||
    state.heartbeatIntervalMs === null
  ) {
    return { state, actions: [] };
  }
  if (state.awaitingAck) {
    // Previous heartbeat never acknowledged: connection is a zombie.
    return beginClose(state, RESUMABLE_CLOSE_CODE, true);
  }
  return {
    state: { ...state, awaitingAck: true },
    actions: [
      { type: "send_heartbeat", seq: state.seq },
      { type: "set_timer", name: "heartbeat", delayMs: state.heartbeatIntervalMs },
    ],
  };
}

function onDispatch(
  state: GatewayState,
  event: Extract<GatewayEvent, { type: "message" }>,
): ReduceResult {
  if (state.phase !== "handshaking" && state.phase !== "ready") {
    return { state, actions: [] };
  }
  const s = event.s;
  if (!isSeq(s)) return { state, actions: [] };
  let next = state;
  if (state.seq === null || s > state.seq) {
    next = withCheckpointSeq(state, s);
  }

  if (event.t === "READY") {
    const d = event.d as Record<string, unknown> | null | undefined;
    const sessionId = d?.["session_id"];
    const resumeUrl = validateResumeUrl(d?.["resume_gateway_url"]);
    if (typeof sessionId !== "string" || sessionId.length === 0 || resumeUrl === null) {
      // Cannot resume safely; stay connected but keep no checkpoint.
      return {
        state: { ...next, phase: "ready", attempts: 0, checkpoint: null },
        actions: [{ type: "ready" }],
      };
    }
    return {
      state: {
        ...next,
        phase: "ready",
        attempts: 0,
        checkpoint: { sessionId, resumeUrl, seq: next.seq ?? s },
      },
      actions: [{ type: "ready" }],
    };
  }
  if (event.t === "RESUMED") {
    return {
      state: { ...next, phase: "ready", attempts: 0 },
      actions: [{ type: "ready" }],
    };
  }
  return { state: next, actions: [] };
}

function onMessage(
  state: GatewayState,
  event: Extract<GatewayEvent, { type: "message" }>,
  config: GatewayConfig,
): ReduceResult {
  switch (event.op) {
    case 0:
      return onDispatch(state, event);
    case 1: // server requests an immediate heartbeat
      if (state.phase !== "handshaking" && state.phase !== "ready") {
        return { state, actions: [] };
      }
      return { state, actions: [{ type: "send_heartbeat", seq: state.seq }] };
    case 7:
      if (state.phase !== "handshaking" && state.phase !== "ready") {
        return { state, actions: [] };
      }
      return beginClose(state, RESUMABLE_CLOSE_CODE, true);
    case 9:
      if (state.phase !== "handshaking" && state.phase !== "ready") {
        return { state, actions: [] };
      }
      return beginClose(state, RESUMABLE_CLOSE_CODE, event.d === true);
    case 10:
      if (state.phase !== "awaiting_hello") return { state, actions: [] };
      return onHello(state, event.d, config);
    case 11:
      if (!state.awaitingAck) return { state, actions: [] };
      return { state: { ...state, awaitingAck: false }, actions: [] };
    default:
      return { state, actions: [] };
  }
}

export function reduce(
  state: GatewayState,
  event: GatewayEvent,
  config: GatewayConfig,
): ReduceResult {
  switch (event.type) {
    case "start": {
      if (state.phase !== "idle" && state.phase !== "stopped") {
        return { state, actions: [] };
      }
      const checkpoint = parseCheckpoint(event.checkpoint);
      return connectTo({
        ...createState(),
        checkpoint,
        seq: checkpoint?.seq ?? null,
      });
    }
    case "stop":
      return {
        state: { ...createState(), phase: "stopped" },
        actions: [
          { type: "clear_timer", name: "heartbeat" },
          { type: "clear_timer", name: "reconnect" },
          { type: "close_socket", code: NORMAL_CLOSE_CODE },
        ],
      };
    case "socket_open":
      if (state.phase !== "connecting") return { state, actions: [] };
      return { state: { ...state, phase: "awaiting_hello" }, actions: [] };
    case "socket_closed":
      if (
        state.phase === "idle" ||
        state.phase === "stopped" ||
        state.phase === "fatal" ||
        state.phase === "failed" ||
        state.phase === "backoff"
      ) {
        return { state, actions: [] };
      }
      return onSocketClosed(state, event.code, config);
    case "timer":
      if (event.name === "heartbeat") return onHeartbeatTimer(state);
      if (state.phase !== "backoff") return { state, actions: [] };
      return connectTo(state);
    case "message":
      return onMessage(state, event, config);
  }
}
