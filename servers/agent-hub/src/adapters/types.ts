/** Stable contract for controllers (CMB/Codex/Claude/DSH). Keep this free of UI and transport details. */
export interface AgentAdapter {
  readonly name: string;
  listSessions?(): Promise<unknown[]>;
  createSession(input: { title?: string; workspace?: string }): Promise<{ id: string }>;
  send(input: { sessionId: string; prompt: string }): Promise<{ runId?: string }>;
  interrupt?(sessionId: string): Promise<void>;
  approve?(input: { sessionId: string; approvalId: string; allow: boolean }): Promise<void>;
  artifacts?(sessionId: string): Promise<unknown[]>;
}
