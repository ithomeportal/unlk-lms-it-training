import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildGraphPayload, createGraphMailer, GRAPH_DEFAULT_SENDER } from './graph-mail'

const CFG = { tenantId: 'tenant-x', clientId: 'client-x', clientSecret: 'not-a-real-secret', sender: GRAPH_DEFAULT_SENDER }

type Call = { url: string; init: RequestInit }

function fakeFetch(responses: Array<() => Response>) {
  const calls: Call[] = []
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    const next = responses.shift()
    if (!next) throw new Error('unexpected fetch')
    return next()
  }) as typeof fetch
  return { impl, calls }
}

const tokenOk = () => new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }), { status: 200 })
const accepted = () => new Response(null, { status: 202 })

test('payload shape: HTML body, recipients, ics attachment, saveToSentItems', () => {
  const p = buildGraphPayload({
    to: 'ana@unilinkportal.com',
    subject: 'S',
    html: '<b>x</b>',
    cc: ['c@example.com'],
    replyTo: 'r@example.com',
    attachments: [{ filename: 'interview.ics', content: 'QkVHSU4=', contentType: 'text/calendar' }],
  })
  assert.equal(p.saveToSentItems, true)
  assert.deepEqual(p.message.body, { contentType: 'HTML', content: '<b>x</b>' })
  assert.deepEqual(p.message.toRecipients, [{ emailAddress: { address: 'ana@unilinkportal.com' } }])
  assert.deepEqual(p.message.ccRecipients, [{ emailAddress: { address: 'c@example.com' } }])
  assert.deepEqual(p.message.replyTo, [{ emailAddress: { address: 'r@example.com' } }])
  assert.deepEqual(p.message.attachments, [
    { '@odata.type': '#microsoft.graph.fileAttachment', name: 'interview.ics', contentType: 'text/calendar', contentBytes: 'QkVHSU4=' },
  ])
  assert.equal('bccRecipients' in p.message, false)
})

test('text body when no html', () => {
  const p = buildGraphPayload({ to: ['a@unilinkportal.com', 'b@unilinkportal.com'], subject: 'S', text: 'plain' })
  assert.deepEqual(p.message.body, { contentType: 'Text', content: 'plain' })
  assert.equal((p.message.toRecipients as unknown[]).length, 2)
})

test('202 = success; token requested once and cached; sends as ithome@', async () => {
  const { impl, calls } = fakeFetch([tokenOk, accepted, accepted])
  const mailer = createGraphMailer({ fetchImpl: impl, config: () => CFG })
  const r1 = await mailer.send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  const r2 = await mailer.send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  assert.equal(r1.error, null)
  assert.deepEqual(r1.data, { status: 202 })
  assert.equal(r2.error, null)
  assert.equal(calls.length, 3)
  assert.match(calls[0].url, /login\.microsoftonline\.com\/tenant-x\/oauth2\/v2\.0\/token$/)
  assert.equal(calls[1].url, 'https://graph.microsoft.com/v1.0/users/ithome%40unilinkportal.com/sendMail')
  assert.equal((calls[1].init.headers as Record<string, string>).Authorization, 'Bearer tok-1')
})

test('non-202 is a failure carrying status + Graph error code', async () => {
  const forbidden = () =>
    new Response(JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }), { status: 403 })
  const { impl } = fakeFetch([tokenOk, forbidden])
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG }).send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  assert.equal(r.data, null)
  assert.equal(r.error?.statusCode, 403)
  assert.equal(r.error?.code, 'ErrorAccessDenied')
  assert.match(r.error?.message ?? '', /403/)
})

test('a 200 (not 202) is still treated as failure', async () => {
  const { impl } = fakeFetch([tokenOk, () => new Response('{}', { status: 200 })])
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG }).send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  assert.equal(r.error?.statusCode, 200)
})

test('429 honours Retry-After once, then succeeds', async () => {
  const throttled = () => new Response('', { status: 429, headers: { 'Retry-After': '3' } })
  const { impl, calls } = fakeFetch([tokenOk, throttled, accepted])
  const slept: number[] = []
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG, sleep: async (ms) => void slept.push(ms) }).send({
    to: 'a@unilinkportal.com',
    subject: 'S',
    html: 'h',
  })
  assert.equal(r.error, null)
  assert.deepEqual(slept, [3000])
  assert.equal(calls.length, 3)
})

test('429 twice gives up with an error (only one retry)', async () => {
  const throttled = () => new Response('', { status: 429, headers: { 'Retry-After': '1' } })
  const { impl, calls } = fakeFetch([tokenOk, throttled, throttled])
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG, sleep: async () => {} }).send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  assert.equal(r.error?.statusCode, 429)
  assert.equal(calls.length, 3)
})

test('missing credentials fail loud, no network call', async () => {
  const { impl, calls } = fakeFetch([])
  const r = await createGraphMailer({ fetchImpl: impl, config: () => ({ tenantId: 't' }) }).send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  assert.equal(r.data, null)
  assert.match(r.error?.message ?? '', /not configured/)
  assert.equal(calls.length, 0)
})

test('token failure surfaces status + code', async () => {
  const bad = () => new Response(JSON.stringify({ error: 'invalid_client', error_description: 'bad secret' }), { status: 401 })
  const { impl } = fakeFetch([bad])
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG }).send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  assert.equal(r.error?.statusCode, 401)
  assert.equal(r.error?.code, 'invalid_client')
})

test('network exception never throws', async () => {
  const impl = (async () => {
    throw new Error('ECONNRESET')
  }) as unknown as typeof fetch
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG }).send({ to: 'a@unilinkportal.com', subject: 'S', html: 'h' })
  assert.equal(r.error?.message, 'ECONNRESET')
})

test('company-domain guard: external recipient rejected before any network call, domain only', async () => {
  const { impl, calls } = fakeFetch([])
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG }).send({
    to: 'ops@unilinkportal.com',
    bcc: ['someone@gmail.com'],
    subject: 'S',
    html: 'h',
  })
  assert.equal(r.data, null)
  assert.match(r.error?.message ?? '', /gmail\.com/)
  assert.doesNotMatch(r.error?.message ?? '', /someone/)
  assert.equal(calls.length, 0)
})

test('allowExternal is the only opt-out of the guard', async () => {
  const { impl, calls } = fakeFetch([tokenOk, accepted])
  const r = await createGraphMailer({ fetchImpl: impl, config: () => CFG }).send({
    to: 'vendor@example.org',
    subject: 'S',
    html: 'h',
    allowExternal: true,
  })
  assert.equal(r.error, null)
  assert.equal(calls.length, 2)
})

test('transport split pinned: login code stays on Resend, alerts use Graph', () => {
  const root = join(__dirname, '..')
  const auth = readFileSync(join(root, 'lib/auth.ts'), 'utf8')
  const sendAuth = auth.slice(auth.indexOf('export async function sendAuthCode'))
  assert.match(sendAuth, /getResend\(\)\.emails\.send/)
  for (const route of ['app/api/health/deep/route.ts', 'app/api/cron/verify-videos/route.ts']) {
    const src = readFileSync(join(root, route), 'utf8')
    assert.doesNotMatch(src, /resend/i, `${route} must not use Resend`)
    assert.match(src, /sendGraphMail\(/, `${route} must use Graph`)
    assert.match(src, /if \(mailError\) throw/, `${route} must not count a failed send as alerted`)
  }
})
