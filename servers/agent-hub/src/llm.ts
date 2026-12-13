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

/** Minimal OpenAI-compatible chat client. No tools, no search, no task routing yet. */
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

  async stream(messages: ChatTurn[], onText: (text: string) => Promise<void>, signal?: AbortSignal): Promise<string> {
    const requestSignal = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), ...(signal ? [signal] : [])]);
    const response = await fetch(`${this.url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.model, messages, max_tokens: 800, stream: true, ...this.providerOptions() }),
      signal: requestSignal
    });
    if (!response.ok || !response.body) throw new Error(`llm ${response.status}`);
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
          if (data === '[DONE]') { finished = true; break; }
          if (!data) continue;
          const event = JSON.parse(data);
          if (event.error) throw new Error('llm stream failed');
          const choice = event.choices?.[0];
          const text = choice?.delta?.content;
          if (typeof text === 'string' && text) { answer += text; await onText(text); }
          if (choice?.finish_reason) finished = true;
        }
        if (done) break;
      }
      if (!finished || !answer.trim()) throw new Error('llm stream incomplete');
      return answer;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async complete(messages: ChatTurn[], onAccepted?: () => Promise<void>, signal?: AbortSignal): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.url}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model: this.model, messages, max_tokens: 800, stream: false, ...this.providerOptions() }),
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
      });
      if (!response.ok) throw new Error(`llm ${response.status}: ${(await response.text()).slice(0, 300)}`);
      // A successful backend response confirms acceptance; routing/classification never supplies this hook.
      try { await onAccepted?.(); } catch { /* Delivery receipt failures cannot replay a model request. */ }
      const body = await response.json() as { choices?: { message?: { content?: string } }[] };
      const text = body.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error('llm returned empty text');
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
}
