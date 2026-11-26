import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STATE_LABELS = [
  { id: 'idle', label: '待机', hint: '没在做事' },
  { id: 'listening', label: '聆听', hint: '正在听你说话' },
  { id: 'thinking', label: '思考', hint: '在想或查' },
  { id: 'working', label: '工作', hint: '正在执行任务' },
  { id: 'speaking', label: '说话', hint: '正在出声' },
  { id: 'done', label: '完成', hint: '任务完成' },
  { id: 'error', label: '出错', hint: '失败或需要处理' },
  { id: 'rest', label: '休息', hint: '长时间空闲' }
] as const;

export type StateId = (typeof STATE_LABELS)[number]['id'];

const WHALE_STATES: Record<StateId, string> = {
  idle: 'idle',
  listening: 'a-c2d68dc892ec',
  thinking: 'a-119643dbc33b',
  working: 'a-fdfe67146856',
  speaking: 'a-c4f9fb775fc2',
  done: 'a-27eea788c037',
  error: 'a-e2f75af4e38e',
  rest: 'a-cf54999a72f4'
};

const ELF_STATES: Record<StateId, string> = {
  idle: 'idle',
  listening: 'look',
  thinking: 'thinking',
  working: 'busy',
  speaking: 'wave',
  done: 'celebrate',
  error: 'sad',
  rest: 'sleep'
};

export interface CharacterProfile {
  id: string;
  name: string;
  builtin: boolean;
  version: number;
  avatar: string;
  poster: string;
  persona: string;
  skills: string;
  voice: { mode: 'clone' | 'preset'; audio: string; text: string };
  states: Record<string, string>;
}

export interface CharacterView extends CharacterProfile {
  hasPersona: boolean;
  hasSkills: boolean;
  hasVoice: boolean;
  pack: { actions: number; states: number } | null;
}

export function characterActions(repoRoot: string, id: string): Array<{ id: string; label: string; group: string }> {
  try {
    const file = path.join(repoRoot, 'applications', 'call-phone-uni', 'resources', 'mobile-pet', 'packages', safeId(id), 'catalog.json');
    const catalog = JSON.parse(fs.readFileSync(file, 'utf8')) as { actions?: Array<{ id?: string; label?: string; group?: string }> };
    return (catalog.actions || [])
      .filter((item) => item && item.id)
      .map((item) => ({ id: String(item.id), label: String(item.label || item.id), group: String(item.group || '') }));
  } catch {
    return [];
  }
}

export function characterRoot(): string {
  return path.join(os.homedir(), '.ai-market', 'characters');
}

function copyIfMissing(from: string, to: string): void {
  try {
    if (!fs.existsSync(to) && fs.existsSync(from)) fs.copyFileSync(from, to);
  } catch {
    // 素材缺失不阻塞角色创建
  }
}

function readEnvValue(file: string, key: string): string {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = new RegExp(`^${key}=(.+)$`).exec(line.trim());
      if (match) return match[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // 没有本机语音配置时留空
  }
  return '';
}

function seedOne(repoRoot: string, id: string, name: string, states: Record<StateId, string>): void {
  const dir = path.join(characterRoot(), id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyIfMissing(path.join(repoRoot, '_reference', 'mobile-pet-archive', 'dsh-png', 'assets', 'idle.png'), path.join(dir, 'avatar.png'));
  if (fs.existsSync(path.join(dir, 'profile.json'))) return;
  const pack = path.join(repoRoot, 'applications', 'call-phone-uni', 'resources', 'mobile-pet', 'packages', id);
  copyIfMissing(path.join(pack, 'persona.md'), path.join(dir, 'persona.md'));
  copyIfMissing(path.join(pack, 'skills.md'), path.join(dir, 'skills.md'));
  copyIfMissing(path.join(repoRoot, 'servers', 'voice', '.models', 'reference.wav'), path.join(dir, 'reference.wav'));
  const profile: CharacterProfile = {
    id,
    name,
    builtin: true,
    version: 1,
    avatar: '',
    poster: '',
    persona: 'persona.md',
    skills: 'skills.md',
    voice: {
      mode: 'clone',
      audio: fs.existsSync(path.join(dir, 'reference.wav')) ? 'reference.wav' : '',
      text: readEnvValue(path.join(repoRoot, 'servers', 'voice', '.env'), 'VOICE_TTS_REFERENCE_TEXT')
    },
    states: { ...states }
  };
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(profile, null, 2), { mode: 0o600 });
}

export function seedCharacters(repoRoot: string): void {
  seedOne(repoRoot, 'whale', '铃兰', WHALE_STATES);
  seedOne(repoRoot, 'elf', '铃兰 · 精灵形态', ELF_STATES);
}

function readProfile(id: string): CharacterProfile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(characterRoot(), id, 'profile.json'), 'utf8')) as CharacterProfile;
    if (!raw || raw.id !== id) return null;
    return raw;
  } catch {
    return null;
  }
}

function packSummary(repoRoot: string, id: string): { actions: number; states: number } | null {
  try {
    const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'applications', 'call-phone-uni', 'resources', 'mobile-pet', 'packages', id, 'catalog.json'), 'utf8')) as { actions?: unknown[] };
    const profile = readProfile(id);
    return { actions: Array.isArray(catalog.actions) ? catalog.actions.length : 0, states: profile ? Object.keys(profile.states || {}).length : 0 };
  } catch {
    return null;
  }
}

export function listCharacters(repoRoot: string): CharacterView[] {
  const root = characterRoot();
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(root).filter((name) => fs.existsSync(path.join(root, name, 'profile.json')));
  } catch {
    return [];
  }
  const rows: CharacterView[] = [];
  for (const id of ids) {
    const profile = readProfile(id);
    if (!profile) continue;
    rows.push({
      ...profile,
      hasPersona: fs.existsSync(path.join(root, id, profile.persona)),
      hasSkills: fs.existsSync(path.join(root, id, profile.skills)),
      hasVoice: Boolean(profile.voice.audio && fs.existsSync(path.join(root, id, profile.voice.audio))),
      pack: packSummary(repoRoot, id)
    });
  }
  return rows.sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}

export function readCharacter(repoRoot: string, id: string): (CharacterView & { personaText: string; skillsText: string; voicePath: string }) | null {
  const dir = path.join(characterRoot(), safeId(id));
  const profile = readProfile(safeId(id));
  if (!profile) return null;
  const read = (name: string) => {
    try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; }
  };
  return {
    ...profile,
    hasPersona: fs.existsSync(path.join(dir, profile.persona)),
    hasSkills: fs.existsSync(path.join(dir, profile.skills)),
    hasVoice: Boolean(profile.voice.audio && fs.existsSync(path.join(dir, profile.voice.audio))),
    pack: packSummary(repoRoot, profile.id),
    personaText: read(profile.persona),
    skillsText: read(profile.skills),
    voicePath: profile.voice.audio ? path.join(dir, profile.voice.audio) : ''
  };
}

function safeId(id: string): string {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Error('角色 ID 不合法');
  return id;
}

export interface CharacterPatch {
  name?: string;
  avatar?: string;
  poster?: string;
  states?: Record<string, string>;
  personaText?: string;
  skillsText?: string;
  voice?: { mode?: 'clone' | 'preset'; text?: string };
}

export function saveCharacter(repoRoot: string, id: string, patch: CharacterPatch): CharacterView {
  const key = safeId(id);
  const dir = path.join(characterRoot(), key);
  const profile = readProfile(key);
  if (!profile) throw new Error('角色不存在');
  const next: CharacterProfile = {
    ...profile,
    name: typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 40) : profile.name,
    avatar: typeof patch.avatar === 'string' ? patch.avatar.slice(0, 400_000) : profile.avatar,
    poster: typeof patch.poster === 'string' ? patch.poster.slice(0, 400_000) : profile.poster,
    voice: {
      ...profile.voice,
      mode: patch.voice?.mode === 'preset' ? 'preset' : patch.voice?.mode === 'clone' ? 'clone' : profile.voice.mode,
      text: typeof patch.voice?.text === 'string' ? patch.voice.text.slice(0, 500) : profile.voice.text
    },
    states: normalizeStates(patch.states, profile.states)
  };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(next, null, 2), { mode: 0o600 });
  if (typeof patch.personaText === 'string') fs.writeFileSync(path.join(dir, next.persona), patch.personaText.slice(0, 40_000), { mode: 0o600 });
  if (typeof patch.skillsText === 'string') fs.writeFileSync(path.join(dir, next.skills), patch.skillsText.slice(0, 40_000), { mode: 0o600 });
  const view = readCharacter(repoRoot, key);
  if (!view) throw new Error('角色保存后读取失败');
  return view;
}

function normalizeStates(input: Record<string, string> | undefined, previous: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = { ...previous };
  for (const { id } of STATE_LABELS) {
    const value = input?.[id];
    if (typeof value === 'string' && value.trim()) next[id] = value.trim().slice(0, 60);
  }
  return next;
}
