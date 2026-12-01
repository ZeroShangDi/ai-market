/** 不把缺失或异常时长伪装成一秒；旧消息可在播放器读到元数据后补齐。 */
export function audioSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 86400 ? Math.max(1, Math.ceil(value)) : undefined;
}
export function recordingSeconds(startedAt: number, endedAt = Date.now()): number {
  return Math.max(1, Math.min(60, Math.ceil(Math.max(0, endedAt - startedAt) / 1000)));
}
export function isThinking(activity: { state?: string; updatedAt?: number } | undefined, now = Date.now()): boolean {
  return activity?.state === 'thinking' && typeof activity.updatedAt === 'number' && now - activity.updatedAt < 90000 && now - activity.updatedAt > -90000;
}
