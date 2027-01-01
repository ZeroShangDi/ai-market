import copyText from './resources/llm.json';
interface LlmOptions {
  url: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ModelMessage = ChatTurn | { role: 'tool'; content: string; tool_call_id: string }
  | { role: 'assistant'; content: string | null; tool_calls: unknown[] };
export interface ModelReply { content?: string | null; tool_calls?: unknown[] }
export class ModelRequestError extends Error {
  constructor(readonly status: number, message?:string) {
    super(message ?? `llm ${status}`);
  }
}
interface ApiError { code?: string; param?: string }

function modelError(status: number, error: ApiError | undefined, tools: boolean) {
  if (status === 401 || status === 403) return new ModelRequestError(status, copyText.auth);
  if (tools && (['unsupported_tools','tool_use_not_supported','function_calling_not_supported'].includes(error?.code ?? '') ||
      (['tools','tool_choice'].includes(error?.param ?? '') &&
       ['unsupported_parameter','unsupported_value','not_supported'].includes(error?.code ?? '')))) {
    return new ModelRequestError(status, copyText.unsupported);
  }
  return new ModelRequestError(status, copyText.request + status + '）');
}

export class LlmClient {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(options: LlmOptions) {
    this.url = options.url.replace(/\/$/, '');
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs || 60000;
  }

  private providerOptions(): Record<string, unknown> {
    return new URL(this.url).hostname === 'api.deepseek.com'
      ? { thinking: { type: 'disabled' } } : {};
  }

  private async post(messages: ModelMessage[], tools: unknown[] | undefined, stream: boolean, signal: AbortSignal) {
    const response = await fetch(`${this.url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.model, messages, tools, max_tokens: 800, stream, ...this.providerOptions() }),
      signal
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as {error?: ApiError} | null;
      throw modelError(response.status, body?.error, !!tools?.length);
    }
    return response;
  }

  async stream(messages: ChatTurn[], onText: (text: string) => Promise<void>, signal?: AbortSignal): Promise<string> {
    return (await this.streamRequest(messages, undefined, onText, signal)).content!;
  }

  async streamRequest(messages: ChatTurn[], tools: unknown[] | undefined, onText: (text: string) => Promise<void>, signal?: AbortSignal): Promise<ModelReply> {
    const calls = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>();
    const requestSignal = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), ...(signal ? [signal] : [])]);
    const response = await this.post(messages, tools, true, requestSignal);
    if (!response.body) throw new Error(copyText.empty);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '', answer = '', finished = false;
    try {
      while (!finished) {
        const { value, done } = await reader.read();
        pending += decoder.decode(value, { stream: !done });
        const lines = pending.split('\n');
        pending = lines.pop() || '';
        if (done && pending) { lines.push(pending); pending = ''; }
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') { finished = !calls.size; break; }
          if (!data) continue;
          const event = JSON.parse(data);
          if (event.error) throw modelError(response.status, event.error, !!tools?.length);
          const choice = event.choices?.[0];
          for (const part of choice?.delta?.tool_calls ?? []) {
            if (!Number.isInteger(part.index)) throw new Error(copyText.badIndex);
            const call = calls.get(part.index) ?? { id: '', type: '', function: { name: '', arguments: '' } };
            call.id += part.id ?? '';
            call.type += part.type ?? '';
            call.function.name += part.function?.name ?? '';
            call.function.arguments += part.function?.arguments ?? '';
            calls.set(part.index, call);
          }
          if (calls.size && choice?.finish_reason && choice.finish_reason !== 'tool_calls') throw new Error(copyText.streamIncomplete);
          const text = choice?.delta?.content;
          if (typeof text === 'string' && text) { answer += text; await onText(text); }
          if (choice?.finish_reason) { finished = true; break; }
        }
        if (done) break;
      }
      if (finished && tools && calls.size) return { content: answer, tool_calls: [...calls.values()] };
      if (!finished || !answer.trim()) throw new Error(copyText.streamIncomplete);
      return { content: answer };
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async complete(messages: ChatTurn[], onAccepted?: () => Promise<void>, signal?: AbortSignal): Promise<string> {
    const message = await this.request(messages, undefined, signal, onAccepted);
    const text = message.content?.trim();
    if (!text) throw new Error(copyText.emptyText);
    return text;
  }

  async request(messages: ModelMessage[], tools?: unknown[], signal?: AbortSignal, onAccepted?: () => Promise<void>): Promise<ModelReply> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      const response = await this.post(messages, tools, false, signal ? AbortSignal.any([timeout,signal]) : timeout);
      // A successful backend response confirms acceptance; routing/classification never supplies this hook.
      try { await onAccepted?.(); } catch { /* Delivery receipt failures cannot replay a model request. */ }
      const body = await response.json() as { choices?: { finish_reason?: string; message?: ModelReply }[] };
      const choice = body.choices?.[0];
      if (!choice?.message || (tools && choice.finish_reason === 'length')) throw new Error(copyText.incomplete);
      return choice.message;
    } catch (error) {
      if (timeout.aborted && !signal?.aborted) throw new Error(copyText.timeout);
      throw error;
    }
  }
}
