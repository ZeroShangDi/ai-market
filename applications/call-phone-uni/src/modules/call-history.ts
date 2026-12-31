/** 通话记录及转写只保存在手机，不发送为用户消息或写入诊断日志。 */
export interface CallRecord {
  id: string;
  baseUrl: string;
  agentId: string;
  startedAt: number;
  connectedAt?: number;
  endedAt: number;
  duration: number;
  turns?: import('./voice/transcript').VoiceTranscript[];
  outcome: 'completed' | 'cancelled' | 'failed';
}
const KEY = 'agent-call-history.v1';
const LIMIT = 200;
export function loadCallRecords(binding: { baseUrl: string; agentId: string }): CallRecord[] {
  try {
    const rows = uni.getStorageSync(KEY);
    return Array.isArray(rows) ? rows.filter(row => row && row.baseUrl === binding.baseUrl && row.agentId === binding.agentId && Number.isFinite(row.endedAt)) : [];
  } catch { return []; }
}
export function saveCallRecord(record: CallRecord): boolean {
  try {
    const raw = uni.getStorageSync(KEY);
    const rows: CallRecord[] = Array.isArray(raw) ? raw : [];
    uni.setStorageSync(KEY, [...rows.filter(row => row.id !== record.id), record].sort((a, b) => a.endedAt - b.endedAt).slice(-LIMIT));
    return true;
  } catch { return false; }
}
export function callRecordText(record: CallRecord): string {
  if (record.outcome === 'cancelled') return '语音通话 · 已取消';
  const duration = `${Math.floor(record.duration / 60).toString().padStart(2, '0')}:${(record.duration % 60).toString().padStart(2, '0')}`;
  if (record.outcome === 'failed') return record.connectedAt ? `语音通话 · ${duration} · 连接中断` : '语音通话 · 未接通';
  return `语音通话 · ${duration}`;
}

export function callMessages(record: CallRecord, formatTime: (time: number) => string): import('../types/chat').ChatMessage[] {
  const items: import('../types/chat').ChatMessage[] = [{
    id: record.id, type: 'call', side: 'me', text: callRecordText(record),
    time: record.startedAt, duration: record.duration, turns: record.turns
  }];
  if (record.connectedAt) {
    items.push({ id: record.id + '-end', type: 'system', time: record.endedAt, text: '通话结束 · ' + formatTime(record.endedAt) });
  }
  return items;
}
