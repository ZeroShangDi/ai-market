import fs from 'node:fs';
import path from 'node:path';
import type { DialogueAttachment } from './dialogue.js';

const allowed: Record<string, string> = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.amr': 'audio/amr', '.wav': 'audio/wav', '.mp4': 'video/mp4'
};

// The client cannot request a path. Only explicit final-answer links to this turn's new deliverables qualify.
export function collectOutputs(workspace: string | undefined, text: string, started: number): DialogueAttachment[] {
  const outputs: DialogueAttachment[] = [];
  if (!workspace) return outputs;
  let root: string;
  try { root = fs.realpathSync(workspace); } catch { return outputs; }
  const seen = new Set<string>();
  let total = 0;
  const links = text.replace(/```[\s\S]*?```/g, '').matchAll(/\]\(\s*(?:<([^>\n]+)>|([^\s)]+))\s*\)/g);
  for (const link of links) {
    if (seen.size >= 8) break;
    let fd: number | undefined;
    try {
      const raw = decodeURIComponent(link[1] || link[2]);
      if (/^[a-z]+:|[\0\r\n]/i.test(raw)) continue;
      const file = path.resolve(root, raw);
      const relative = path.relative(root, file);
      const name = path.basename(file);
      const mime = allowed[path.extname(name).toLowerCase()];
      if (!mime || seen.has(file) || Buffer.byteLength(name) > 200 || path.isAbsolute(relative)
          || relative.split(path.sep).some(p => !p || p.startsWith('.') || /secret|password|credential|private[-_]?key|token|密钥|密码/i.test(p))) continue;
      if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) continue;
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.birthtimeMs < started || stat.mtimeMs < started ||
          !stat.size || stat.size > 20 * 1024 * 1024 || total + stat.size > 25 * 1024 * 1024) continue;
      const check = fs.lstatSync(file);
      if (check.ino !== stat.ino || check.dev !== stat.dev || fs.realpathSync(file) !== file) continue;
      const buffer = Buffer.alloc(stat.size);
      if (fs.readSync(fd, buffer, 0, stat.size, 0) !== stat.size) continue;
      total += stat.size;
      seen.add(file);
      outputs.push({ name, mime, buffer });
    } catch { /* A missing or unsafe link never invalidates the text result. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return outputs;
}
