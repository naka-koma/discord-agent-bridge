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
