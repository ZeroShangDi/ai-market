import copyText from './resources/agent-tests.json';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { AgentControlClient, waitForReply, waitForSession, type AgentControl } from './agent-control.js';

export interface TestReport {
  id: string; agentId: string; marker: string; status: string; startedAt: number; finishedAt?: number;
  sessionId?: string; error?: string;
  steps: Array<{ id: string; name: string; status: string; detail?: string; durationMs?: number }>;
}
export class AgentTestManager {
  private readonly reports = new Map<string, TestReport>();
  private readonly active = new Map<string, string>();
  private readonly flow: any;
  constructor(private readonly config: { endpoint: string; token: string; pluginRoot?: string; createControl?: (agentId: string, workspace: string) => AgentControl }) {
    const root = config.pluginRoot || path.resolve(__dirname, '../../../plugins/agent-diagnostics');
    const manifest = require(path.join(root, 'plugin.json'));
    this.flow = require(path.join(root, manifest.entry));
  }
  get(id: string): TestReport | undefined { return this.reports.get(id); }
  start(agentId: string, workspace: string): TestReport {
    const existing = this.active.get(agentId);
    if (existing) return this.reports.get(existing)!;
    const report: TestReport = { id: randomUUID(), agentId, marker: randomBytes(8).toString('hex').toUpperCase(), status: 'running', startedAt: Date.now(), steps: this.flow.steps.map(([id, name]: string[]) => ({ id, name, status: 'pending' })) };
    this.reports.set(report.id, report);
    this.active.set(agentId, report.id);
    while (this.reports.size > 100) {
      const candidate = [...this.reports.values()].find(item => item.status !== 'running');
      if (!candidate) break;
      this.reports.delete(candidate.id);
    }
    void this.run(report, workspace);
    return report;
  }
  private async run(report: TestReport, workspace: string): Promise<void> {
    try {
      const control = this.config.createControl?.(report.agentId, workspace) || new AgentControlClient({ ...this.config, agentId: report.agentId, workspace });
      await this.flow.run({
        control, waitForReply, waitForSession, marker: report.marker,
        session: (id: string) => { report.sessionId = id; },
        step: async (id: string, _name: string, run: () => Promise<string>) => {
          const step = report.steps.find(item => item.id === id)!;
          step.status = 'running'; const start = Date.now();
          try { step.detail = await run(); step.status = 'passed'; }
          catch (error: any) { step.detail = error.message; step.status = error.code === 'NEEDS_USER_INPUT' || error.code === 'OUTCOME_UNKNOWN' ? 'attention' : error.code === 'UNSUPPORTED' ? 'unsupported' : 'failed'; throw error; }
          finally { step.durationMs = Date.now() - start; }
        }
      });
      report.status = 'passed';
    } catch (error: any) {
      report.status = error.code === 'NEEDS_USER_INPUT' || error.code === 'OUTCOME_UNKNOWN' ? 'attention' : error.code === 'UNSUPPORTED' ? 'unsupported' : 'failed';
      report.error = error.message || copyText.incomplete;
      for (const step of report.steps) if (step.status === 'pending') step.status = 'skipped';
    } finally { report.finishedAt = Date.now(); this.active.delete(report.agentId); }
  }
}
