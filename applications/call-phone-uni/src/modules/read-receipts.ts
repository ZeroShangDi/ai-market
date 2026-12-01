import type { ChatMessage } from '@/types/chat';

/** Receipts only advance the exact server message ID; a reply never implies other messages were read. */
export function applyReadReceipts(messages: ChatMessage[], rows: Array<{ id: string; direction: string; read: boolean }>) {
  const ids = new Set(rows.filter(row => row.direction === 'in' && row.read === true).map(row => row.id));
  for (const message of messages) if (message.side === 'me' && ids.has(message.id)) message.read = true;
}
