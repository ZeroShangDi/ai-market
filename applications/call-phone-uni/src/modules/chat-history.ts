import { questionTitle } from './chat-interactions';
import type { RemoteMessage } from '@/services/agent-link';
import type { ChatMessage, MessageOrigin } from '@/types/chat';
import { audioSeconds } from './chat-media';

/** Preserve one remote message and receipt even when it has text and several attachments. */
export function chatHistory(rows: RemoteMessage[], url: (id: string) => string): ChatMessage[] {
  return rows.map(row => {
    const target = row.source?.target;
    const origin: MessageOrigin | undefined = row.direction === 'out' && (target === 'agent' || target === 'direct')
      ? { ...row.source, target } : undefined;
    const base: ChatMessage = {
      id: row.id, type: 'text', side: row.direction === 'in' ? 'me' : 'other', time: row.at,
      text: row.text, read: row.read === true, ...(origin ? { origin } : {})
    };
    const memberId = row.direction === 'in' ? row.mentions?.[0] : row.source?.memberId;
    if (row.mentions?.length) base.mentions=row.mentions;
    if (memberId) base.memberId = memberId;
    if (row.type === 'question') return { ...base, type: 'question', question: row, text: questionTitle(row) };
    const attachment = row.attachments?.[0];
    // Voice retains its existing playback and timing semantics, outside the composer draft.
    if (row.type === 'audio' && attachment) {
      return { ...base, type: 'voice', src: url(attachment.id), duration: audioSeconds(row.duration) };
    }
    if (row.attachments?.length) {
      base.attachments = row.attachments.map(item => ({
        id: item.id, type: item.mime.startsWith('image/') ? 'image' : 'file',
        src: url(item.id), name: item.name, size: item.size
      }));
    }
    return base;
  });
}
