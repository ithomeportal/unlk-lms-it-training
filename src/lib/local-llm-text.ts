/**
 * Text generation on the LOCAL analyst model (owner policy 2026-12-03: no external LLM for
 * any /BOT app, fleet R71). Qwen3.8-27B on the gpu box card 1, OpenAI chat-completions at
 * LOCAL_LLM_ANALYST_URL (default https://llm.unilinkportal.com/analyst), bearer
 * LOCAL_LLM_ANALYST_TOKEN. No cloud fallback: a failure throws LocalLLMError.
 */

export const DEFAULT_ANALYST_URL = 'https://llm.unilinkportal.com/analyst';
export const DEFAULT_MODEL = 'analyst';
const THINK = /<think>[\s\S]*?<\/think>/g;

export class LocalLLMError extends Error {
  constructor(readonly status: number | undefined, message: string) {
    super(message);
    this.name = 'LocalLLMError';
  }
}

export interface TextRequest {
  prompt: string;
  maxTokens: number;
  temperature?: number;
  timeoutMs?: number;
}

function analystUrl(): string {
  return ((process.env.LOCAL_LLM_ANALYST_URL ?? '').trim() || DEFAULT_ANALYST_URL).replace(/\/+$/, '');
}

export function isConfigured(): boolean {
  return Boolean(process.env.LOCAL_LLM_ANALYST_TOKEN?.trim());
}

function request(req: TextRequest, stream: boolean, fetchImpl: typeof fetch): Promise<Response> {
  const token = process.env.LOCAL_LLM_ANALYST_TOKEN?.trim();
  if (!token) throw new LocalLLMError(undefined, 'LOCAL_LLM_ANALYST_TOKEN is not set');
  return fetchImpl(`${analystUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      model: (process.env.LOCAL_LLM_ANALYST_MODEL ?? '').trim() || DEFAULT_MODEL,
      messages: [{ role: 'user', content: req.prompt }],
      max_tokens: req.maxTokens,
      temperature: req.temperature ?? 0.2,
      stream,
    }),
    signal: AbortSignal.timeout(req.timeoutMs ?? 90_000),
  });
}

/** One completion; returns the text (think blocks removed). */
export async function generateText(req: TextRequest, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await request(req, false, fetchImpl);
  if (!res.ok) throw new LocalLLMError(res.status, `analyst HTTP ${res.status}`);
  let body: { choices?: Array<{ message?: { content?: string | null } }> };
  try {
    body = await res.json();
  } catch {
    throw new LocalLLMError(res.status, 'analyst returned a non-JSON body');
  }
  const text = body.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new LocalLLMError(res.status, 'unexpected response body shape');
  return text.replace(THINK, '').trim();
}

/** Streamed completion: yields text chunks as the model writes them (SSE `data:` lines). */
export async function* streamText(req: TextRequest, fetchImpl: typeof fetch = fetch): AsyncGenerator<string> {
  const res = await request(req, true, fetchImpl);
  if (!res.ok || !res.body) throw new LocalLLMError(res.status, `analyst HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const chunk = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string | null } }> };
        const text = chunk.choices?.[0]?.delta?.content;
        if (text) yield text;
      } catch {
        // a malformed keep-alive line is skipped, not fatal
      }
    }
  }
}
