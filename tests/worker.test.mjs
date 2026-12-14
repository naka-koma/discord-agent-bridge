import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare'

const roleKeys = {
  INGEST_TOKEN: 'i'.repeat(40),
  ADAPTER_TOKEN: 'a'.repeat(40),
  TRANSPORT_TOKEN: 't'.repeat(40),
}
const bindings = {
  BRIDGE_FIXTURES: 'enabled',
  ...roleKeys,
  ADAPTER_AGENT_ID: 'agent-example',
  ROUTER_POLICY: JSON.stringify({
    knownAgentIds: ['agent-example'],
    guilds: { 'guild-example': { 'channel-example': {
      allowedUserIds: ['user-one', 'user-two'],
      allowedAgentIds: ['agent-example'],
    } } },
  }),
}
const runtime = (overrides = {}, persist) => new Miniflare(convertV4MiniflareOptions({
  modules: true,
  scriptPath: resolve('.wrangler/dry-run/index.js'),
  compatibilityDate: '2026-11-19',
  bindings: { ...bindings, ...overrides },
  durableObjects: { CONVERSATION: { className: 'ConversationDO', useSQLite: true } },
  resourcePersistencePath: persist,
  outboundService: () => new Response(null, { status: 503 }),
  cf: false,
}))
const inbound = (fields = {}) => ({
  messageId: 'message-one',
  guildId: 'guild-example',
  channelId: 'channel-example',
  threadId: 'thread-example',
  authorId: 'user-one',
  authorIsBot: false,
  isWebhook: false,
  isSystem: false,
  explicitTargets: ['agent-example'],
  content: 'synthetic input',
  ...fields,
})
async function request(mf, path, token, body) {
  const r = await mf.dispatchFetch('https://fixture.test' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { code: r.status, payload: await r.json() }
}
const push = (mf, event) => request(mf, '/v1/ingest', roleKeys.INGEST_TOKEN, event)
const claim = (mf) => request(mf, '/v1/claim', roleKeys.ADAPTER_TOKEN, {})
const done = (mf, job, extra = {}) => request(mf, '/v1/complete', roleKeys.ADAPTER_TOKEN, {
  jobId: job.jobId, nonce: job.nonce, text: 'synthetic answer', ...extra,
})

test('Worker fixture endpoints are off by default, and shared role tokens are rejected', async (t) => {
  const disabled = runtime({ BRIDGE_FIXTURES: '' })
  t.after(() => disabled.dispose())
  assert.equal((await push(disabled, inbound())).code, 404)
  const collision = runtime({ ADAPTER_TOKEN: roleKeys.INGEST_TOKEN })
  t.after(() => collision.dispose())
  assert.equal((await push(collision, inbound())).code, 503)
})

test('Durable SQLite handles duplicate events, role separation, order, and stored reply origin', async (t) => {
  const mf = runtime()
  t.after(() => mf.dispose())
  assert.equal((await request(mf, '/v1/ingest', roleKeys.ADAPTER_TOKEN, inbound())).code, 401)
  assert.equal((await push(mf, inbound({ guildId: 'other-guild' }))).payload.status, 'ignored')
  assert.equal((await push(mf, inbound({ authorIsBot: true }))).payload.status, 'ignored')
  assert.equal((await push(mf, inbound({ content: 'x'.repeat(17_000) }))).code, 400)
  assert.equal((await push(mf, inbound())).code, 202)
  assert.equal((await push(mf, inbound())).payload.status, 'duplicate')
  const first = (await claim(mf)).payload.job
  assert.equal(first.content, 'synthetic input')
  assert.equal((await push(mf, inbound({ messageId: 'message-two', explicitTargets: [] }))).code, 202)
  assert.equal((await claim(mf)).payload.status, 'empty')
  assert.equal((await done(mf, first, { nonce: 'wrong-nonce' })).code, 403)
  assert.equal((await done(mf, first, { channelId: 'must-not-route-here' })).code, 200)
  assert.equal((await done(mf, first)).payload.status, 'duplicate')
  assert.equal((await done(mf, first, { text: 'different' })).code, 409)
  const second = (await claim(mf)).payload.job
  assert.equal(second.conversationId, first.conversationId)
  const reply = (await request(mf, '/v1/replies', roleKeys.TRANSPORT_TOKEN)).payload.replies
  assert.equal(reply.length, 1)
  assert.equal(reply[0].channelId, 'thread-example')
  assert.equal(reply[0].replyToMessageId, 'message-one')
  assert.deepEqual(reply[0].allowedMentions, { parse: [] })
  assert.equal((await request(mf, '/v1/replies', roleKeys.ADAPTER_TOKEN)).code, 401)
  assert.deepEqual((await request(mf, '/v1/replies?after=1', roleKeys.TRANSPORT_TOKEN)).payload.replies, [])
})

test('Durable SQLite recovers a queued job after restart and keeps participants separate', async () => {
  const parent = resolve(tmpdir())
  const dir = await mkdtemp(join(parent, 'bridge-worker-test-'))
  let mf = runtime({}, dir)
  try {
    assert.equal((await push(mf, inbound())).code, 202)
    await mf.dispose()
    mf = runtime({}, dir)
    const first = (await claim(mf)).payload.job
    assert.equal(first.content, 'synthetic input')
    assert.equal((await done(mf, first)).payload.status, 'completed')
    assert.equal((await push(mf, inbound({ messageId: 'message-three', authorId: 'user-two' }))).code, 202)
    const other = (await claim(mf)).payload.job
    assert.notEqual(other.conversationId, first.conversationId)
  } finally {
    await mf.dispose()
    if (dirname(resolve(dir)) === parent) await rm(dir, { recursive: true, force: true })
  }
})

test('Ambiguous expired dispatch is terminal and never gets re-issued', async (t) => {
  const mf = runtime()
  t.after(() => mf.dispose())
  const ns = await mf.getDurableObjectNamespace('CONVERSATION')
  const stub = ns.get(ns.idFromName('fixture'))
  const now = Date.now()
  const old = now - 6 * 60_000
  assert.equal((await stub.ingest(inbound(), old)).status, 202)
  const first = (await stub.claim(old)).body.job
  assert.equal((await stub.claim(now)).body.status, 'empty')
  const late = await done(mf, first)
  assert.equal(late.code, 409)
  assert.equal(late.payload.state, 'unknown')
  assert.deepEqual((await request(mf, '/v1/replies', roleKeys.TRANSPORT_TOKEN)).payload.replies, [])
})

test('Bounded pilot uses the actual Workers socket host and replies to an allowed mention', async (t) => {
  const operator = 'o'.repeat(40);
  const simulated = "\nlet posts = 0;\nexport default {\n  async fetch(req) {\n    const url = new URL(req.url);\n    if (url.hostname === \"discord.com\" && url.pathname === \"/api/v10/users/@me\") {\n      return Response.json({ id: \"100\", bot: true });\n    }\n    if (url.hostname === \"gateway.discord.gg\" && req.headers.get(\"upgrade\")?.toLowerCase() === \"websocket\") {\n      const { 0: client, 1: server } = new WebSocketPair();\n      server.accept();\n      const send = (op, d, s, t) => server.send(JSON.stringify({ op, d, s, t }));\n      server.addEventListener(\"message\", ({ data }) => {\n        const frame = JSON.parse(data);\n        if (frame.op === 1) send(11, null);\n        if (frame.op !== 2) return;\n        if (frame.d.intents !== 513) { server.close(4014); return; }\n        send(0, { session_id: \"session-test\", resume_gateway_url: \"wss://gateway.discord.gg/\" }, 1, \"READY\");\n        const base = { id: \"200\", type: 0, guild_id: \"300\", channel_id: \"400\", author: { id: \"500\" },\n          content: \"<@100> bridge smoke test\", mentions: [{ id: \"100\" }] };\n        send(0, { ...base, channel_id: \"999\" }, 2, \"MESSAGE_CREATE\");\n        send(0, { ...base, author: { id: \"501\" } }, 3, \"MESSAGE_CREATE\");\n        send(0, base, 4, \"MESSAGE_CREATE\");\n        send(0, base, 4, \"MESSAGE_CREATE\");\n      });\n      send(10, { heartbeat_interval: 1000 });\n      return new Response(null, { status: 101, webSocket: client });\n    }\n    if (url.hostname === \"discord.com\" && url.pathname === \"/api/v10/channels/400/messages\" && req.method === \"POST\") {\n      const data = await req.json();\n      if (++posts !== 1 || data.content !== \"Bridge smoke test: message received.\" ||\n          data.message_reference?.message_id !== \"200\" || data.allowed_mentions?.parse?.length !== 0) {\n        return new Response(null, { status: 400 });\n      }\n      return Response.json({ id: \"600\", channel_id: \"400\", message_reference: { message_id: \"200\" } });\n    }\n    return new Response(null, { status: 404 });\n  },\n};\n";
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [
      {
        name: 'bridge',
        modules: true,
        scriptPath: resolve('.wrangler/dry-run/index.js'),
        compatibilityDate: '2026-11-19',
        durableObjects: {
          CONVERSATION: { className: 'ConversationDO', useSQLite: true },
          DISCORD_PILOT: { className: 'DiscordPilotDO', useSQLite: true },
        },
        outboundService: 'simulated-discord',
        bindings: {
          PILOT_ENABLED: 'enabled', PILOT_OPERATOR_TOKEN: operator,
          PILOT_GUILD_ID: '300', PILOT_CHANNEL_ID: '400', PILOT_USER_ID: '500', PILOT_BOT_ID: '100',
          DISCORD_BOT_TOKEN: 'd'.repeat(40), ADAPTER_AGENT_ID: 'agent-example',
          ROUTER_POLICY: JSON.stringify({ knownAgentIds: ['agent-example'], guilds: {
            '300': { '400': { allowedUserIds: ['500'], allowedAgentIds: ['agent-example'] } },
          } }),
        },
        cf: false,
      },
      { name: 'simulated-discord', modules: true, script: simulated,
        compatibilityDate: '2026-11-19', cf: false },
    ],
  }));
  t.after(() => mf.dispose());
  assert.equal((await request(mf, '/v1/pilot/start', 'bad', {})).code, 401);
  const started = await request(mf, '/v1/pilot/start', operator, {});
  assert.equal(started.code, 202, JSON.stringify(started.payload));
  let status;
  for (let attempt = 0; attempt < 30; attempt++) {
    status = (await request(mf, '/v1/pilot/status', operator)).payload;
    if (status.status === 'sent' || status.active === false) break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  assert.deepEqual(status, { status: 'sent', active: false });
});
