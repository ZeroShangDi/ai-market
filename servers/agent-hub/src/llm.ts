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

  async complete(messages: ChatTurn[], onAccepted?: () => Promise<void>): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.url}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model: this.model, messages, max_tokens: 800, stream: false }),
        signal: controller.signal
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
