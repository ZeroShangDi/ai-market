import type { RemoteMessage } from '../services/agent-link';
import type { ChatMessage } from '../types/chat';

export function questionTitle(row: RemoteMessage): string {
  const list = row.questions || [];
  const title = list[0]?.question || row.title || 'Agent 提问';
  return list.length > 1 ? `${title} 等 ${list.length} 个问题` : title;
}

export function answerText(row: RemoteMessage): string {
  return (row.questions || []).map(question => {
    const answer = row.answers?.find(item => item.id === question.id);
    return answer ? [...answer.selected, answer.custom].filter(Boolean).join('、') : '';
  }).filter(Boolean).join('；');
}

export function questionSummary(row: RemoteMessage): string {
  const answer = answerText(row);
  switch (row.status) {
    case 'answered': return answer ? '已回答 · ' + answer : '已回答';
    case 'submitted': return '已提交 · 等待桌面确认';
    case 'unconfirmed': return '送达未确认 · 请核对原会话';
    case 'expired': return '已过期 · 未回答';
    case 'closed': return '已关闭 · 未回答';
    default: return '未回答';
  }
}

// Full history and incremental responses use the same identifiers, never message order.
export function reconcileInteractions(messages: ChatMessage[], rows: RemoteMessage[]) {
  const results = new Map<string, RemoteMessage>();
  const tasks = new Map<string, NonNullable<RemoteMessage['source']>>();
  for (const row of rows) {
    if (row.type === 'question-result' && row.requestId) results.set(row.requestId, row);
    const source = row.source;
    if (source?.taskId && source.taskStatus && source.taskStatus !== 'processing') tasks.set(source.taskId, source);
  }
  for (const item of messages) {
    const origin = item.origin;
    if (origin?.reason === 'acknowledgement' && origin.taskId) {
      const end = tasks.get(origin.taskId);
      if (end) origin.taskStatus = end.taskStatus;
    }
    const question = item.question;
    if (!question?.requestId) continue;
    const result = results.get(question.requestId);
    if (result && result.seq > question.seq) {
      question.status = result.status;
      question.answers = result.answers || question.answers;
      question.seq = result.seq;
    }
  }
}
