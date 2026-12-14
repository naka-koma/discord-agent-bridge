// Isolated Discord REST reply transport.
//
// Pure wrapper around the Create Message endpoint with an injected fetch.
// It never retries: every outcome is returned to the caller, who decides
// what to do. The token is only ever placed in the Authorization header and
// is never copied into results or errors.

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface DiscordRestConfig {
  readonly fetch: FetchLike;
  /** Bot token. Used only for the Authorization header. */
  readonly token: string;
  /** Request timeout in ms. Clamped to [1000, 30000]. Default 10000. */
  readonly timeoutMs?: number;
}

export interface ReplyRequest {
  /** Destination channel (decimal snowflake, 1-20 digits). */
  readonly channelId: string;
  /** Stored origin message being replied to (decimal snowflake). */
  readonly originMessageId: string;
  /** Message text, 1-2000 characters. */
  readonly content: string;
  /**
   * Stable numeric nonce for this logical reply (non-negative safe integer).
   * Sent with enforce_nonce so Discord can drop a duplicate in a short
   * window. This is NOT durable idempotency: the window is brief and
   * unspecified, so it does not make a blind retry safe.
   */
  readonly nonce: number;
}

export type RefusedReason =
  | "invalid_request"
  | "invalid_credentials"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rejected";

export type AmbiguousReason =
  | "timeout"
  | "network"
  | "server_error"
  | "malformed_response"
  | "unexpected_status";

export type ReplyOutcome =
  | { readonly kind: "sent"; readonly messageId: string }
  | {
      readonly kind: "refused";
      readonly reason: RefusedReason;
      /** HTTP status; absent when refused before any request was made. */
      readonly status?: number;
      /** Discord JSON error code when present and numeric. */
      readonly discordCode?: number;
    }
  | { readonly kind: "rate_limited"; readonly retryAfterMs: number | null }
  | {
      readonly kind: "ambiguous";
      readonly reason: AmbiguousReason;
      readonly status?: number;
    };

export const DISCORD_API_BASE = "https://discord.com/api/v10";
export const MAX_CONTENT_LENGTH = 2000;
export const MIN_RETRY_AFTER_MS = 250;
export const MAX_RETRY_AFTER_MS = 60_000;
export const DEFAULT_RETRY_AFTER_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 10_000;

const SNOWFLAKE = /^[0-9]{1,20}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9._-]{8,256}$/;

export function isSnowflake(value: unknown): value is string {
  return typeof value === "string" && SNOWFLAKE.test(value);
}

function refused(
  reason: RefusedReason,
  status?: number,
  discordCode?: number,
): ReplyOutcome {
  const out: { kind: "refused"; reason: RefusedReason; status?: number; discordCode?: number } = {
    kind: "refused",
    reason,
  };
  if (status !== undefined) out.status = status;
  if (discordCode !== undefined) out.discordCode = discordCode;
  return out;
}

function ambiguous(reason: AmbiguousReason, status?: number): ReplyOutcome {
  return status === undefined
    ? { kind: "ambiguous", reason }
    : { kind: "ambiguous", reason, status };
}

function validate(config: DiscordRestConfig, req: ReplyRequest): ReplyOutcome | null {
  if (typeof config.token !== "string" || !TOKEN_SHAPE.test(config.token)) {
    return refused("invalid_credentials");
  }
  if (
    !req ||
    !isSnowflake(req.channelId) ||
    !isSnowflake(req.originMessageId) ||
    typeof req.content !== "string" ||
    req.content.length < 1 ||
    req.content.length > MAX_CONTENT_LENGTH ||
    !Number.isSafeInteger(req.nonce) ||
    req.nonce < 0
  ) {
    return refused("invalid_request");
  }
  return null;
}

/** Exact payload sent to Discord. Mentions are always suppressed. */
export function buildCreateMessageBody(req: ReplyRequest): Record<string, unknown> {
  return {
    content: req.content,
    allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: req.originMessageId, fail_if_not_exists: true },
    nonce: req.nonce,
    enforce_nonce: true,
  };
}

function parseRetryAfterMs(headerValue: string | null, body: unknown): number | null {
  let seconds: number | undefined;
  if (body && typeof body === "object" && "retry_after" in body) {
    const v = (body as { retry_after: unknown }).retry_after;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) seconds = v;
  }
  if (seconds === undefined && headerValue !== null) {
    const v = Number(headerValue);
    if (headerValue.trim() !== "" && Number.isFinite(v) && v >= 0) seconds = v;
  }
  const ms = seconds === undefined ? DEFAULT_RETRY_AFTER_MS : Math.ceil(seconds * 1000);
  // Never shorten a server-provided cooldown. Longer delays require manual handling.
  return ms > MAX_RETRY_AFTER_MS ? null : Math.max(MIN_RETRY_AFTER_MS, ms);
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return JSON.parse(await res.text());
  } catch {
    return undefined;
  }
}

function discordCodeOf(body: unknown): number | undefined {
  if (body && typeof body === "object" && "code" in body) {
    const c = (body as { code: unknown }).code;
    if (typeof c === "number" && Number.isSafeInteger(c)) return c;
  }
  return undefined;
}

/**
 * Send one reply. Never throws and never retries. `ambiguous` means the
 * message may or may not exist; the caller must reconcile, not resend blindly.
 */
export async function sendReply(
  config: DiscordRestConfig,
  req: ReplyRequest,
): Promise<ReplyOutcome> {
  const invalid = validate(config, req);
  if (invalid) return invalid;

  const timeoutMs = Math.min(
    30_000,
    Math.max(1_000, Number.isFinite(config.timeoutMs) ? (config.timeoutMs as number) : DEFAULT_TIMEOUT_MS),
  );
  const url = `${DISCORD_API_BASE}/channels/${req.channelId}/messages`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
  });

  try {
    const request = config.fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        Authorization: "Bot " + config.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildCreateMessageBody(req)),
    }).then((r) => interpretResponse(r, req));
    const outcome = await Promise.race([request, timeout]);
    return outcome === "timeout" ? ambiguous("timeout") : outcome;
  } catch {
    return ambiguous("network");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function interpretResponse(res: Response, req: ReplyRequest): Promise<ReplyOutcome> {
  const status = res.status;

  if (status === 200 || status === 201) {
    const body = await readJson(res);
    if (body && typeof body === "object") {
      const b = body as {
        id?: unknown;
        channel_id?: unknown;
        message_reference?: { message_id?: unknown } | null;
      };
      const refId = b.message_reference?.message_id;
      if (
        isSnowflake(b.id) &&
        b.channel_id === req.channelId &&
        refId === req.originMessageId
      ) {
        return { kind: "sent", messageId: b.id };
      }
    }
    return ambiguous("malformed_response", status);
  }

  if (status === 429) {
    const body = await readJson(res);
    return {
      kind: "rate_limited",
      retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after"), body),
    };
  }

  if (status >= 500 && status <= 599) return ambiguous("server_error", status);

  if (status >= 400 && status <= 499 && status !== 408) {
    const code = discordCodeOf(await readJson(res));
    const reason: RefusedReason =
      status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "not_found" : "rejected";
    return refused(reason, status, code);
  }

  return ambiguous("unexpected_status", status);
}
