import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DshOptions {
  bin?: string;
  profile?: string;
  cwd?: string;
  timeoutMs?: number;
}

const MAX_OUTPUT = 32_000;

/** One-shot DSH agent adapter. Attachments are materialized for the agent's tools. */
export class DshAdapter {
  readonly name = 'dsh';
  private readonly bin: string;
  private readonly profile: string;
  private readonly cwd: string;
  private readonly timeoutMs: number;

  constructor(options: DshOptions = {}) {
    this.bin = options.bin || process.env.DSH_BIN || 'dsh';
    this.profile = options.profile || process.env.HUB_DSH_PROFILE || 'headless';
    this.cwd = options.cwd || process.env.DSH_CWD || process.cwd();
    this.timeoutMs = options.timeoutMs || 180_000;
  }

  async reply(
    text: string,
    attachments: Array<{ buffer: Buffer; name: string; mime: string }> = []
  ): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-dsh-'));
    const files: string[] = [];
    try {
      for (const [index, attachment] of attachments.entries()) {
        const safe = (attachment.name || `attachment-${index}`).replace(/[^\w.\-]+/g, '_');
        const file = path.join(dir, `${index}-${safe}`);
        fs.writeFileSync(file, attachment.buffer);
        files.push(`${file} (${attachment.mime || 'application/octet-stream'})`);
      }
      let prompt = text.trim();
      if (files.length) {
        prompt += `\n\n用户附件（本地文件，可直接读取）：\n${files.map((file) => `- ${file}`).join('\n')}`;
      }
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn(this.bin, ['--profile', this.profile, 'headless', prompt], {
          cwd: this.cwd,
          env: { ...process.env, DSH_NO_TELEMETRY: '1' },
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          reject(new Error('DSH agent timed out'));
        }, this.timeoutMs);
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.length > MAX_OUTPUT) stdout = stdout.slice(-MAX_OUTPUT);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
          if (stderr.length > MAX_OUTPUT) stderr = stderr.slice(-MAX_OUTPUT);
        });
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          const answer = stdout.trim();
          if (code === 0 && answer) resolve(answer);
          else reject(new Error(`DSH agent exited ${code}: ${(stderr || stdout).slice(-500)}`));
        });
      });
      return output;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
