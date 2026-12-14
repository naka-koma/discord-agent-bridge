// Durable conversation core (SQLite-backed). Fixture-only: no Discord, no providers, no outbound I/O.
import { DurableObject } from "cloudflare:workers";
import { routeMessage, type RouterEvent, type RouterPolicy } from "./router";

export interface Env {
  CONVERSATION: DurableObjectNamespace<ConversationDO>;
  BRIDGE_FIXTURES?: string;
  INGEST_TOKEN?: string;
  ADAPTER_TOKEN?: string;
  TRANSPORT_TOKEN?: string;
  ADAPTER_AGENT_ID?: string;
  ROUTER_POLICY?: string;
}

export interface Result {
  status: number;
  body: Record<string, unknown>;
}

export interface Config {
  policy: RouterPolicy;
  adapterAgentId: string;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CONTENT = 4000;
const MAX_REPLY = 2000;
const MAX_QUEUE_PER_CONTEXT = 20;
const QUEUED_TTL_MS = 60 * 60 * 1000;
const DISPATCH_TIMEOUT_MS = 5 * 60 * 1000;
const ACTIVE_WINDOW_MS = 30 * 60 * 1000;
const REPLY_TTL_MS = 60 * 60 * 1000;
const JOB_METADATA_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const res = (status: number, body: Record<string, unknown>): Result => ({ status, body });
const bad = (): Result => res(400, { error: "invalid-request" });
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const idList = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length <= 50 && v.every(isId) ? (v as string[]) : undefined;

/** Parse and validate ROUTER_POLICY + ADAPTER_AGENT_ID. Returns undefined when unusable (fail closed). */
export function loadConfig(env: Env): Config | undefined {
  try {
    const adapterAgentId = env.ADAPTER_AGENT_ID;
    if (!isId(adapterAgentId) || typeof env.ROUTER_POLICY !== "string") return undefined;
    const raw: unknown = JSON.parse(env.ROUTER_POLICY);
    if (!isObj(raw) || !isObj(raw.guilds)) return undefined;
    const knownAgentIds = idList(raw.knownAgentIds);
    if (!knownAgentIds || !knownAgentIds.includes(adapterAgentId)) return undefined;
    const guilds: Record<string, Record<string, RouterPolicy["guilds"][string][string]>> =
      Object.create(null);
    for (const [g, chans] of Object.entries(raw.guilds)) {
      if (!isId(g) || !isObj(chans)) return undefined;
      const out: Record<string, RouterPolicy["guilds"][string][string]> = Object.create(null);
      for (const [c, p] of Object.entries(chans)) {
        if (!isId(c) || !isObj(p)) return undefined;
        const allowedUserIds = idList(p.allowedUserIds);
        const allowedAgentIds = idList(p.allowedAgentIds);
        if (!allowedUserIds || !allowedAgentIds) return undefined;
        if (p.defaultAgentId !== undefined && !isId(p.defaultAgentId)) return undefined;
        out[c] = {
          allowedUserIds,
          allowedAgentIds,
          ...(p.defaultAgentId !== undefined ? { defaultAgentId: p.defaultAgentId as string } : {}),
        };
      }
      guilds[g] = out;
    }
    return { policy: { guilds, knownAgentIds }, adapterAgentId };
  } catch {
    return undefined;
  }
}

type Row = Record<string, SqlStorageValue>;

export class ConversationDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          message_id TEXT NOT NULL UNIQUE,
          context_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          guild_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          thread_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('queued','dispatched','completed','expired','unknown')),
          body TEXT,
          nonce TEXT,
          created_at INTEGER NOT NULL,
          dispatched_at INTEGER,
          finished_at INTEGER,
          reply_digest TEXT
        );
        CREATE TABLE IF NOT EXISTS replies (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          job_seq INTEGER NOT NULL UNIQUE REFERENCES jobs(seq),
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS jobs_state_seq ON jobs(state, seq);
        CREATE INDEX IF NOT EXISTS jobs_ctx ON jobs(context_id, user_id, seq);
        CREATE UNIQUE INDEX IF NOT EXISTS one_inflight ON jobs(context_id) WHERE state = 'dispatched';
      `);
    });
  }

  /** Strip bodies and close out stale jobs. Each statement is atomic; never re-dispatches. */
  private sweep(now: number): void {
    this.sql.exec(
      "UPDATE jobs SET state='expired', body=NULL, finished_at=? WHERE state='queued' AND created_at <= ?",
      now, now - QUEUED_TTL_MS,
    );
    // Unknown outcome: the adapter may or may not have acted. Fail closed, never re-dispatch.
    this.sql.exec(
      "UPDATE jobs SET state='unknown', body=NULL, finished_at=? WHERE state='dispatched' AND dispatched_at <= ?",
      now, now - DISPATCH_TIMEOUT_MS,
    );
    this.sql.exec("DELETE FROM replies WHERE created_at <= ?", now - REPLY_TTL_MS);
    this.sql.exec("DELETE FROM jobs WHERE finished_at <= ?", now - JOB_METADATA_TTL_MS);
  }

  private async ensureSweepAlarm(): Promise<void> {
    const query = "SELECT MIN(deadline) AS next_due FROM (" +
      "SELECT MIN(created_at + ?) AS deadline FROM jobs WHERE state = 'queued' " +
      "UNION ALL SELECT MIN(dispatched_at + ?) FROM jobs WHERE state = 'dispatched' " +
      "UNION ALL SELECT MIN(created_at + ?) FROM replies " +
      "UNION ALL SELECT MIN(finished_at + ?) FROM jobs WHERE finished_at IS NOT NULL)";
    const row = this.sql.exec<Row>(query, QUEUED_TTL_MS, DISPATCH_TIMEOUT_MS, REPLY_TTL_MS, JOB_METADATA_TTL_MS).one();
    if (typeof row.next_due !== "number") return;
    const next = Math.max(Date.now() + 1, row.next_due);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    this.ctx.storage.transactionSync(() => this.sweep(Date.now()));
    await this.ensureSweepAlarm();
  }

  async ingest(input: unknown, now: number = Date.now()): Promise<Result> {
    const config = loadConfig(this.env);
    if (!config) return res(503, { error: "misconfigured" });
    if (!isObj(input)) return bad();
    const { messageId, guildId, channelId, threadId, authorId, replyToMessageId, content } = input;
    const targets = input.explicitTargets;
    if (!isId(messageId) || !isId(channelId) || !isId(authorId)) return bad();
    if (guildId !== undefined && !isId(guildId)) return bad();
    if (threadId !== undefined && !isId(threadId)) return bad();
    if (replyToMessageId !== undefined && !isId(replyToMessageId)) return bad();
    if (typeof input.authorIsBot !== "boolean" || typeof input.isWebhook !== "boolean") return bad();
    if (typeof input.isSystem !== "boolean") return bad();
    if (!Array.isArray(targets) || targets.length > 5 || !targets.every(isId)) return bad();
    if (typeof content !== "string" || content.length > MAX_CONTENT) return bad();

    const event: RouterEvent = {
      messageId,
      channelId,
      authorId,
      authorIsBot: input.authorIsBot,
      isWebhook: input.isWebhook,
      isSystem: input.isSystem,
      explicitTargets: targets as string[],
      ...(guildId !== undefined ? { guildId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    };

    const result = this.ctx.storage.transactionSync((): Result => {
      this.sweep(now);
      if (this.sql.exec("SELECT 1 FROM jobs WHERE message_id=?", messageId).toArray().length) {
        return res(200, { status: "duplicate" });
      }

      const decision = routeMessage(event, config.policy, {
        // Bot message ids are not tracked in the fixture slice; replies fall through to active/default.
        replyTarget: () => undefined,
        activeRoute: (contextId, userId) => {
          const r = this.sql
            .exec<Row>(
              "SELECT agent_id FROM jobs WHERE context_id=? AND user_id=? AND created_at >= ? ORDER BY seq DESC LIMIT 1",
              contextId,
              userId,
              now - ACTIVE_WINDOW_MS,
            )
            .toArray()[0];
          return r ? (r.agent_id as string) : undefined;
        },
      });
      if (decision.kind === "ignore") return res(200, { status: "ignored", reason: decision.reason });
      if (decision.agentId !== config.adapterAgentId) return res(200, { status: "ignored", reason: "adapter-not-configured" });

      const depth = this.sql
        .exec<Row>(
          "SELECT COUNT(*) AS n FROM jobs WHERE context_id=? AND state IN ('queued','dispatched')",
          decision.contextId,
        )
        .one().n as number;
      if (depth >= MAX_QUEUE_PER_CONTEXT) {
        return res(429, { error: "queue-full" });
      }

      const row = this.sql
        .exec<Row>(
          `INSERT INTO jobs(message_id, context_id, agent_id, user_id, guild_id, channel_id, thread_id, state, body, created_at)
           VALUES (?,?,?,?,?,?,?,'queued',?,?) RETURNING seq`,
          messageId,
          decision.contextId,
          decision.agentId,
          authorId,
          guildId as string,
          channelId,
          threadId ?? null,
          content,
          now,
        )
        .one();
      return res(202, {
        status: "queued",
        jobId: row.seq as number,
        agentId: decision.agentId,
        reason: decision.reason,
      });
    });
    await this.ensureSweepAlarm();
    return result;
  }

  async claim(now: number = Date.now()): Promise<Result> {
    const config = loadConfig(this.env);
    if (!config) return res(503, { error: "misconfigured" });
    const result = this.ctx.storage.transactionSync((): Result => {
      this.sweep(now);
      // Oldest queued job for the bound agent whose conversation has nothing in flight.
      const nonce = crypto.randomUUID();
      const rows = this.sql
        .exec<Row>(
          `UPDATE jobs SET state='dispatched', nonce=?, dispatched_at=?
           WHERE seq = (
             SELECT j.seq FROM jobs j
             WHERE j.state='queued' AND j.agent_id=?
               AND NOT EXISTS (SELECT 1 FROM jobs d WHERE d.context_id=j.context_id AND d.state='dispatched')
             ORDER BY j.seq LIMIT 1)
           RETURNING seq, context_id, guild_id, user_id, agent_id, body`,
          nonce,
          now,
          config.adapterAgentId,
        )
        .toArray();
      const job = rows[0];
      if (!job) return res(200, { status: "empty" });
      return res(200, {
        status: "claimed",
        job: {
          jobId: job.seq,
          nonce,
          agentId: job.agent_id,
          conversationId: JSON.stringify([job.guild_id, job.context_id, job.user_id, job.agent_id]),
          content: job.body,
        },
      });
    });
    await this.ensureSweepAlarm();
    return result;
  }

  async complete(input: unknown, now: number = Date.now()): Promise<Result> {
    const config = loadConfig(this.env);
    if (!config) return res(503, { error: "misconfigured" });
    if (!isObj(input)) return bad();
    const { jobId, nonce, text } = input;
    if (typeof jobId !== "number" || !Number.isSafeInteger(jobId) || jobId < 1) return bad();
    if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 64) return bad();
    if (typeof text !== "string" || text.length < 1 || text.length > MAX_REPLY) return bad();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const replyDigest = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");

    const result = this.ctx.storage.transactionSync((): Result => {
      this.sweep(now);
      const job = this.sql
        .exec<Row>("SELECT seq, agent_id, state, nonce, reply_digest FROM jobs WHERE seq=?", jobId)
        .toArray()[0];
      // Same response for unknown job and wrong nonce/agent: no existence oracle.
      if (!job || job.nonce !== nonce || job.agent_id !== config.adapterAgentId) {
        return res(403, { error: "forbidden" });
      }
      if (job.state === "completed") {
        return job.reply_digest === replyDigest
          ? res(200, { status: "duplicate", jobId })
          : res(409, { error: "conflicting-completion" });
      }
      if (job.state !== "dispatched") return res(409, { error: "not-in-flight", state: job.state });

      this.sql.exec("UPDATE jobs SET state='completed', body=NULL, finished_at=?, reply_digest=? WHERE seq=?", now, replyDigest, jobId);
      this.sql.exec("INSERT INTO replies(job_seq, content, created_at) VALUES (?,?,?)", jobId, text, now);
      return res(200, { status: "completed", jobId });
    });
    await this.ensureSweepAlarm();
    return result;
  }

  /** Narrow internal RPC for an accepted and completed pilot job. Not an HTTP endpoint. */
  async replyForJob(jobId: number): Promise<Result> {
    if (!Number.isSafeInteger(jobId) || jobId < 1) return bad();
    const sql = "SELECT r.content, j.agent_id, j.guild_id, j.channel_id, j.thread_id, j.message_id " +
      "FROM replies r JOIN jobs j ON j.seq = r.job_seq WHERE r.job_seq = ? AND r.created_at > ?";
    const row = this.sql.exec<Row>(sql, jobId, Date.now() - REPLY_TTL_MS).toArray()[0];
    return row ? res(200, { reply: {
      jobId, agentId: row.agent_id, guildId: row.guild_id, channelId: row.thread_id ?? row.channel_id,
      replyToMessageId: row.message_id, content: row.content,
    } }) : res(404, { error: "not-found" });
  }

  /** Read-only view for the fixture transport. Origin comes only from the stored job. */
  async replies(afterRaw: unknown, limitRaw: unknown): Promise<Result> {
    const after = afterRaw === undefined ? 0 : afterRaw;
    const limit = limitRaw === undefined ? 50 : limitRaw;
    if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) return bad();
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return bad();
    const rows = this.sql
      .exec<Row>(
        `SELECT r.seq, r.job_seq, r.content, j.agent_id, j.guild_id, j.channel_id, j.thread_id, j.message_id
         FROM replies r JOIN jobs j ON j.seq = r.job_seq
         WHERE r.seq > ? AND r.created_at > ? ORDER BY r.seq LIMIT ?`,
        after,
        Date.now() - REPLY_TTL_MS,
        limit,
      )
      .toArray();
    return res(200, {
      replies: rows.map((r) => ({
        replySeq: r.seq,
        jobId: r.job_seq,
        agentId: r.agent_id,
        guildId: r.guild_id,
        channelId: r.thread_id ?? r.channel_id,
        replyToMessageId: r.message_id,
        content: r.content,
        allowedMentions: { parse: [] },
      })),
    });
  }
}
