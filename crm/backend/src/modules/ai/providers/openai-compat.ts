import { providerFetch } from './provider-http.js';
import { trustedProviderBaseUrl } from '../provider-registry.js';

/**
 * Shared handler for OpenAI-compatible chat/completions API.
 * Works with: OpenAI, Qwen (dashscope compat mode), Kimi (Moonshot).
 */
export async function generateWithOpenaiCompat(
  url: string,
  apiKey: string,
  model: string,
  system: string,
  prompt: string,
  maxTokens = 600,
  // OpenAI thế hệ mới (gpt-5.x / o-series) bỏ `max_tokens`, đòi `max_completion_tokens`.
  // Qwen/Kimi (compat mode cũ) vẫn dùng `max_tokens` → cho phép caller chọn tên tham số.
  tokenParam: 'max_tokens' | 'max_completion_tokens' = 'max_tokens',
  deploymentBaseUrl?: string,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  try {
    const response = await providerFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
        [tokenParam]: maxTokens,
      }),
      signal: controller.signal,
    }, deploymentBaseUrl);

    if (!response.ok) {
      const status = response.status;
      throw new Error(`OpenAI-compat request failed with status ${status}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('OpenAI-compat returned empty content');
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

export type ModelCall = { id: string; name: string; args: Record<string, unknown> };
type WireCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type TurnMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: WireCall[];
};
export type ModelTool = {
  type: 'function';
  function: { name: string; description: string; parameters: object };
};
export type TurnResult = {
  text: string;
  calls: ModelCall[];
  message: TurnMessage;
  model: string;
  usage: Record<string, number>;
};
type TurnInput = {
  baseUrl: string;
  deploymentBaseUrl?: string;
  apiKey: string;
  model: string;
  reasoning: string;
  messages: TurnMessage[];
  tools: ModelTool[];
};
function fetchOpenaiTurn(input: TurnInput, path: string, request: Parameters<typeof providerFetch>[1]) {
  const url = input.baseUrl.replace(/\/$/, '') + path;
  return input.deploymentBaseUrl === undefined
    ? fetch(url, { ...request, redirect: 'error' })
    : providerFetch(url, request, trustedProviderBaseUrl(input.baseUrl, input.deploymentBaseUrl));
}

export const lunaModel = 'gpt-5.6-luna';
export async function openaiTurn(input: TurnInput): Promise<TurnResult> {
  if (input.model === lunaModel) return responsesTurn(input);
  const response = await fetchOpenaiTurn(input, '/v1/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(25000),
    headers: { Authorization: 'Bearer ' + input.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: input.model,
      messages: input.messages,
      stream: false,
      max_completion_tokens: 1800,
      ...(input.tools.length ? { tools: input.tools } : {}),
      ...(['low', 'medium', 'high'].includes(input.reasoning) ? { reasoning_effort: input.reasoning } : {}),
    }),
  });
  if (!response.ok) throw new Error('provider_http_' + response.status);
  const data = (await response.json()) as {
    model?: string;
    usage?: Record<string, unknown>;
    choices?: { finish_reason: string; message?: TurnMessage }[];
  };
  const choice = data.choices?.[0],
    message = choice?.message;
  if (!message || !['stop', 'tool_calls'].includes(choice!.finish_reason))
    throw new Error('provider_incomplete');
  return parseTurn(input, message, data.model, data.usage);
}

function parseTurn(
  input: TurnInput,
  message: TurnMessage,
  model: unknown,
  reported?: Record<string, unknown>,
): TurnResult {
  const raw = message.tool_calls ?? [];
  if (!Array.isArray(raw) || raw.length > 5) throw new Error('provider_tool_limit');
  const seen = new Set<string>();
  const calls = raw.map((call) => {
    if (
      call.type !== 'function' ||
      typeof call.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(call.id) ||
      seen.has(call.id) ||
      typeof call.function?.arguments !== 'string' ||
      call.function.arguments.length > 6000
    )
      throw new Error('provider_invalid_tool');
    seen.add(call.id);
    const args = JSON.parse(call.function.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args) || typeof call.function.name !== 'string')
      throw new Error('provider_invalid_tool');
    return { id: call.id, name: call.function.name, args };
  });
  const text = typeof message.content === 'string' ? message.content.trim() : '';
  if (!calls.length && !text) throw new Error('provider_empty');
  const usage: Record<string, number> = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    const value = reported?.[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) usage[key] = value;
  }
  const cached = (reported?.prompt_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens;
  if (typeof cached === 'number' && Number.isSafeInteger(cached) && cached >= 0) usage.cached_tokens = cached;
  return {
    text,
    calls,
    model: typeof model === 'string' && /^[a-z0-9._:-]{1,120}$/i.test(model) ? model : input.model,
    usage,
    message: { role: 'assistant', content: text || null, ...(raw.length ? { tool_calls: raw } : {}) },
  };
}

type ResponseItem = {
  type: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: { type: string; text?: string }[];
};

// Keep provider continuation items only in memory for the lifetime of this tool dialogue.
const continuations = new WeakMap<TurnMessage, ResponseItem[]>();
export function carryOpenaiContinuation(
  original: TurnMessage, updated: TurnMessage, redact: (text: string) => string,
): TurnMessage {
  const previous = continuations.get(original);
  if (previous) {
    const calls = new Map(updated.tool_calls?.map(call => [call.id, call.function.arguments]));
    continuations.set(updated, previous.map(item => {
      if (item.type === 'function_call' && item.call_id) {
        return { ...item, arguments: calls.get(item.call_id) ?? '{}' };
      }
      if (item.type === 'message' && item.content) {
        return { ...item, content: item.content.map(part => typeof part.text === 'string'
          ? { ...part, text: redact(part.text) } : part) };
      }
      return item;
    }));
  }
  return updated;
}

async function responsesTurn(input: TurnInput): Promise<TurnResult> {
  const history: unknown[] = [];
  for (const message of input.messages) {
    const previous = continuations.get(message);
    if (previous) history.push(...previous);
    else if (message.role === 'tool')
      history.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content });
    else history.push({ role: message.role, content: message.content });
  }
  const response = await fetchOpenaiTurn(input, '/v1/responses', {
    method: 'POST',
    signal: AbortSignal.timeout(25000),
    headers: { Authorization: 'Bearer ' + input.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: input.model,
      input: history,
      store: false,
      include: ['reasoning.encrypted_content'],
      max_output_tokens: 1800,
      ...(input.reasoning === 'default' ? {} : { reasoning: { effort: input.reasoning } }),
      ...(input.tools.length
        ? { tools: input.tools.map((tool) => ({ type: 'function', ...tool.function, strict: false })) }
        : {}),
    }),
  });
  if (!response.ok) throw new Error('provider_http_' + response.status);
  const data = (await response.json()) as {
    status: string;
    output: ResponseItem[];
    model?: string;
    usage?: Record<string, unknown>;
  };
  if (data.status !== 'completed' || !Array.isArray(data.output)) throw new Error('provider_incomplete');
  const toolCalls: WireCall[] = [];
  const texts: string[] = [];
  for (const item of data.output) {
    if (item.type === 'function_call') {
      if (!item.name || !item.call_id || typeof item.arguments !== 'string')
        throw new Error('provider_invalid_tool');
      toolCalls.push({
        type: 'function',
        id: item.call_id,
        function: { name: item.name, arguments: item.arguments },
      });
    } else if (item.type === 'message') {
      for (const part of item.content ?? [])
        if (part.type === 'output_text' && typeof part.text === 'string') texts.push(part.text);
    }
  }
  const parsed = parseTurn(
    input,
    { role: 'assistant', content: texts.join(''), tool_calls: toolCalls },
    data.model,
    {
      prompt_tokens: data.usage?.input_tokens,
      completion_tokens: data.usage?.output_tokens,
      total_tokens: data.usage?.total_tokens,
      prompt_tokens_details: data.usage?.input_tokens_details,
    },
  );
  if (parsed.calls.length) continuations.set(parsed.message, data.output);
  return parsed;
}
