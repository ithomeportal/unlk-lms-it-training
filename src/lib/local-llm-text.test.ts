import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { generateText, isConfigured, LocalLLMError, streamText } from './local-llm-text';

const saved = { ...process.env };
beforeEach(() => {
  process.env.LOCAL_LLM_ANALYST_TOKEN = 'analyst-test-token';
  delete process.env.LOCAL_LLM_ANALYST_URL;
});
afterEach(() => {
  process.env = { ...saved };
});

function fetchReturning(res: Response, seen: Array<{ url: string; init: RequestInit }> = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return res;
  }) as unknown as typeof fetch;
}

describe('local-llm-text', () => {
  it('posts to the analyst with its own token and strips think blocks', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const body = { choices: [{ message: { content: '<think>x</think> Hello' } }] };
    const text = await generateText({ prompt: 'hi', maxTokens: 10 }, fetchReturning(new Response(JSON.stringify(body)), seen));
    expect(text).toBe('Hello');
    expect(seen[0].url).toBe('https://llm.unilinkportal.com/analyst/v1/chat/completions');
    expect((seen[0].init.headers as Record<string, string>).Authorization).toBe('Bearer analyst-test-token');
    const sent = JSON.parse(String(seen[0].init.body));
    expect(sent).toMatchObject({ model: 'analyst', max_tokens: 10, stream: false });
  });

  it('streams delta chunks until [DONE]', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      ': keep-alive',
      'data: not-json',
      'data: [DONE]',
      'data: {"choices":[{"delta":{"content":"ignored"}}]}',
      '',
    ].join('\n');
    const chunks: string[] = [];
    for await (const c of streamText({ prompt: 'hi', maxTokens: 5 }, fetchReturning(new Response(sse)))) chunks.push(c);
    expect(chunks.join('')).toBe('Hello');
  });

  it('fails loudly: no token, HTTP error, bad shape', async () => {
    delete process.env.LOCAL_LLM_ANALYST_TOKEN;
    expect(isConfigured()).toBe(false);
    await expect(generateText({ prompt: 'x', maxTokens: 1 })).rejects.toBeInstanceOf(LocalLLMError);
    process.env.LOCAL_LLM_ANALYST_TOKEN = 't';
    await expect(generateText({ prompt: 'x', maxTokens: 1 }, fetchReturning(new Response('no', { status: 401 })))).rejects.toMatchObject({ status: 401 });
    await expect(generateText({ prompt: 'x', maxTokens: 1 }, fetchReturning(new Response('{"x":1}')))).rejects.toBeInstanceOf(LocalLLMError);
    const it = streamText({ prompt: 'x', maxTokens: 1 }, fetchReturning(new Response('no', { status: 503 })));
    await expect(it.next()).rejects.toMatchObject({ status: 503 });
  });
});
