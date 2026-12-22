import type { AgentAttachment } from '@/services/agent-link';

export const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024;

export interface DraftAttachment {
  path: string;
  type: 'image' | 'file';
  name: string;
  mime: string;
  size: number;
  dispose?: () => void;
}

/** Keep an ambiguous send retry idempotent, including its already uploaded file reference. */
export function createDraftDelivery() {
  let pending: { scope: string; text: string; attachment?: DraftAttachment; clientId: string; uploaded?: AgentAttachment } | undefined;
  let busy = false;
  return {
    async send(scope: string, text: string, attachment: DraftAttachment | undefined, upload: () => Promise<AgentAttachment>,
      send: (text: string, clientId: string, uploaded?: AgentAttachment) => Promise<{ id: string; seq: number }>) {
      if (busy) return undefined;
      busy = true;
      if (!pending || pending.scope !== scope || pending.text !== text || pending.attachment !== attachment) {
        pending = { scope, text, attachment, clientId: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
      }
      const attempt = pending;
      try {
        if (attachment && !attempt.uploaded) attempt.uploaded = await upload();
        const result = await send(text, attempt.clientId, attempt.uploaded);
        pending = undefined;
        return { result, uploaded: attempt.uploaded };
      } finally { busy = false; }
    }
  };
}
