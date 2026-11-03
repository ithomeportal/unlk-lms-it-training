/**
 * Microsoft Graph `sendMail` transport for every NON-login email this app sends.
 *
 * Fleet policy (2026-11-03): Resend is used ONLY for the login code
 * (sendAuthCode in ./auth.ts). Every other mail — the /api/health/deep and
 * /api/cron/verify-videos alerts — goes out through Graph as the real M365
 * mailbox ithome@unilinkportal.com (override with GRAPH_SEND_FROM), using the
 * admin-ms-api Entra app registration (application Mail.Send).
 *
 * The company-domain recipient guard (./email-domains) is enforced HERE, at
 * the transport, for every recipient (to/cc/bcc). A caller may opt out only
 * with an explicit `allowExternal: true`. Rejected mail logs the DOMAIN only.
 *
 * Contract mirrors the Resend SDK: never throws, returns `{ data, error }`.
 * Missing credentials are a LOUD failure (logged + returned error), never a
 * silent "sent".
 */
import { isAllowedEmail } from './email-domains'

function optionalEnv(name: string): string | undefined {
  const v = process.env[name]?.trim()
  return v ? v : undefined
}

export const GRAPH_DEFAULT_SENDER = 'ithome@unilinkportal.com'
const TOKEN_REFRESH_MARGIN_MS = 60_000
const MAX_RETRY_AFTER_MS = 10_000

export interface GraphAttachment {
  filename: string
  /** base64-encoded content */
  content: string
  contentType?: string
}

export interface GraphMailMessage {
  to: string | string[]
  subject: string
  html?: string
  text?: string
  cc?: string[]
  bcc?: string[]
  replyTo?: string
  attachments?: GraphAttachment[]
  /** Sanctioned opt-out of the company-domain recipient guard. */
  allowExternal?: boolean
}

export interface GraphMailError {
  message: string
  statusCode?: number
  code?: string
}

export interface GraphMailResult {
  data: { status: number } | null
  error: GraphMailError | null
}

export interface GraphMailConfig {
  tenantId?: string
  clientId?: string
  clientSecret?: string
  sender?: string
}

type FetchFn = typeof fetch
type SleepFn = (ms: number) => Promise<void>

export interface GraphMailerDeps {
  fetchImpl?: FetchFn
  isAllowed?: (address: string) => boolean
  config?: () => GraphMailConfig
  now?: () => number
  sleep?: SleepFn
}

function configFromEnv(): GraphMailConfig {
  return {
    tenantId: optionalEnv('GRAPH_TENANT_ID'),
    clientId: optionalEnv('GRAPH_CLIENT_ID'),
    clientSecret: optionalEnv('GRAPH_CLIENT_SECRET'),
    sender: optionalEnv('GRAPH_SEND_FROM') ?? GRAPH_DEFAULT_SENDER,
  }
}

function toRecipients(list: string | string[] | undefined) {
  const arr = list === undefined ? [] : Array.isArray(list) ? list : [list]
  return arr.map((address) => ({ emailAddress: { address } }))
}

/** Build the Graph sendMail request body (pure — exported for tests). */
export function buildGraphPayload(msg: GraphMailMessage) {
  const isHtml = msg.html !== undefined
  const message: Record<string, unknown> = {
    subject: msg.subject,
    body: { contentType: isHtml ? 'HTML' : 'Text', content: isHtml ? msg.html : msg.text ?? '' },
    toRecipients: toRecipients(msg.to),
  }
  if (msg.cc?.length) message.ccRecipients = toRecipients(msg.cc)
  if (msg.bcc?.length) message.bccRecipients = toRecipients(msg.bcc)
  if (msg.replyTo) message.replyTo = toRecipients(msg.replyTo)
  if (msg.attachments?.length) {
    message.attachments = msg.attachments.map((a) => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: a.filename,
      contentType: a.contentType ?? 'application/octet-stream',
      contentBytes: a.content,
    }))
  }
  return { message, saveToSentItems: true }
}

async function graphErrorFrom(res: Response): Promise<GraphMailError> {
  let code: string | undefined
  let detail = ''
  try {
    const text = await res.text()
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string; error_description?: string } | string }
    if (typeof parsed.error === 'object' && parsed.error) {
      code = parsed.error.code
      detail = parsed.error.message ?? ''
    } else if (typeof parsed.error === 'string') {
      code = parsed.error
    }
  } catch {
    // body not JSON — status alone is enough
  }
  return { message: `Graph ${res.status}${code ? ` ${code}` : ''}${detail ? `: ${detail}` : ''}`, statusCode: res.status, code }
}

function retryAfterMs(res: Response): number {
  const header = res.headers.get('retry-after')
  const secs = header ? Number.parseInt(header, 10) : NaN
  const ms = Number.isFinite(secs) && secs >= 0 ? secs * 1000 : 2000
  return Math.min(ms, MAX_RETRY_AFTER_MS)
}

export function createGraphMailer(deps: GraphMailerDeps = {}) {
  const fetchImpl: FetchFn = deps.fetchImpl ?? ((...args) => fetch(...args))
  const getConfig = deps.config ?? configFromEnv
  const isAllowed = deps.isAllowed ?? isAllowedEmail
  const now = deps.now ?? Date.now
  const sleep: SleepFn = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  let cachedToken: { value: string; expiresAt: number } | null = null

  async function getToken(cfg: Required<Omit<GraphMailConfig, 'sender'>>): Promise<string | GraphMailError> {
    if (cachedToken && cachedToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > now()) return cachedToken.value
    const res = await fetchImpl(`https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials',
      }).toString(),
    })
    if (!res.ok) {
      const err = await graphErrorFrom(res)
      return { ...err, message: `Graph token request failed: ${err.message}` }
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number }
    if (!json.access_token) return { message: 'Graph token response had no access_token' }
    cachedToken = { value: json.access_token, expiresAt: now() + (json.expires_in ?? 3600) * 1000 }
    return cachedToken.value
  }

  async function send(msg: GraphMailMessage): Promise<GraphMailResult> {
    try {
      if (!msg.allowExternal) {
        const all = [msg.to, msg.cc ?? [], msg.bcc ?? []].flat()
        const rejected = all.filter((a) => !isAllowed(a))
        if (rejected.length) {
          const domains = [...new Set(rejected.map((a) => a.split('@')[1]?.toLowerCase() ?? '(none)'))]
          console.error('[GraphMail] recipient domain not allowed:', domains.join(', '))
          return { data: null, error: { message: `Recipient domain not allowed: ${domains.join(', ')}` } }
        }
      }
      const cfg = getConfig()
      if (!cfg.tenantId || !cfg.clientId || !cfg.clientSecret) {
        const error = { message: 'Graph mail not configured: GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET missing' }
        console.error('[GraphMail]', error.message)
        return { data: null, error }
      }
      const token = await getToken({ tenantId: cfg.tenantId, clientId: cfg.clientId, clientSecret: cfg.clientSecret })
      if (typeof token !== 'string') {
        console.error('[GraphMail]', token.message)
        return { data: null, error: token }
      }
      const sender = cfg.sender ?? GRAPH_DEFAULT_SENDER
      const url = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`
      const init = {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildGraphPayload(msg)),
      }
      let res = await fetchImpl(url, init)
      if (res.status === 429) {
        await sleep(retryAfterMs(res))
        res = await fetchImpl(url, init)
      }
      if (res.status !== 202) {
        const error = await graphErrorFrom(res)
        if (res.status === 401) cachedToken = null
        console.error('[GraphMail] sendMail failed:', error.message)
        return { data: null, error }
      }
      return { data: { status: res.status }, error: null }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[GraphMail] exception:', message)
      return { data: null, error: { message } }
    }
  }

  return { send }
}

const defaultMailer = createGraphMailer()

/** Send a notification email through Microsoft Graph. Never throws. */
export function sendGraphMail(msg: GraphMailMessage): Promise<GraphMailResult> {
  return defaultMailer.send(msg)
}
