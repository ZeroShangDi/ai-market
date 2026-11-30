import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const STATE_LABELS = [
  { id: 'idle', label: '待机' }, { id: 'listening', label: '聆听' },
  { id: 'thinking', label: '思考' }, { id: 'working', label: '工作' },
  { id: 'speaking', label: '说话' }, { id: 'done', label: '完成' },
  { id: 'error', label: '出错' }, { id: 'rest', label: '休息' }
] as const;
export type StateId = (typeof STATE_LABELS)[number]['id'];
type MediaMap = Record<string, string>;
interface Builtin {
  id: string; name: string; tags: string[]; avatar: string; media: MediaMap;
  states: MediaMap; attribution: string; sourceUrl: string;
}
export interface CharacterProfile {
  id: string; name: string; builtin: boolean; version: number;
  avatar: string; poster: string; tags?: string[]; media?: MediaMap;
  persona: string; skills: string;
  voice: { mode: 'clone' | 'preset'; audio: string; text: string };
  states: MediaMap;
}
export interface CharacterView extends CharacterProfile {
  hasPersona: boolean; hasSkills: boolean; hasVoice: boolean;
  pack: { actions: number; states: number } | null;
  previewMedia: MediaMap; fallbackAvatar: string; attribution: string; sourceUrl: string;
}
export interface CharacterPatch {
  name?: string; tags?: string[]; media?: MediaMap; voiceAudio?: string;
  avatar?: string; poster?: string; states?: MediaMap;
  personaText?: string; skillsText?: string;
  voice?: { mode?: 'clone' | 'preset'; text?: string };
}
export function characterRoot(): string { return path.join(os.homedir(), '.ai-market', 'characters'); }
function assets(repo: string): string { return path.join(repo, 'applications/workbench/assets/characters'); }
function builtins(repo: string): Builtin[] {
  return JSON.parse(fs.readFileSync(path.join(assets(repo), 'catalog.json'), 'utf8'));
}
function safeId(id: string): string {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Error('角色 ID 不合法');
  return id;
}
function localFile(dir: string, file: string): string {
  const target = path.resolve(dir, file);
  if (!file || !target.startsWith(path.resolve(dir) + path.sep)) return '';
  return target;
}
function readProfile(id: string): CharacterProfile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(characterRoot(), safeId(id), 'profile.json'), 'utf8')) as CharacterProfile;
    return raw?.id === id ? raw : null;
  } catch { return null; }
}
function assetUrl(dir: string, file: string): string {
  const target = localFile(dir, file);
  return target && fs.existsSync(target) ? pathToFileURL(target).href : '';
}
function profileMedia(dir: string, value: string | undefined): string {
  // Accept existing image data from older workbench versions; new uploads are files.
  return value?.startsWith('data:image/') || value?.startsWith('data:video/') ? value : assetUrl(dir, value || '');
}

export function seedCharacters(repo: string): void {
  for (const item of builtins(repo)) {
    const dir = path.join(characterRoot(), safeId(item.id));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const previous = readProfile(item.id);
    if (previous) {
      // Migrate the original elf aliases only; keep all edited documents and media.
      if (item.id === 'elf' && previous.version < 2) {
        const legacy: MediaMap = { idle: 'idle', listening: 'look', thinking: 'thinking', working: 'busy', speaking: 'wave', done: 'celebrate', error: 'sad', rest: 'sleep' };
        for (const { id } of STATE_LABELS) if (previous.states[id] === legacy[id]) previous.states[id] = item.states[id];
        previous.version = 2;
        fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(previous, null, 2), { mode: 0o600 });
      }
      continue;
    }
    for (const name of ['persona.md', 'skills.md']) fs.copyFileSync(path.join(assets(repo), item.id, name), path.join(dir, name));
    const profile: CharacterProfile = {
      id: item.id, name: item.name, builtin: true, version: 2, avatar: '', poster: '', tags: item.tags,
      persona: 'persona.md', skills: 'skills.md', voice: { mode: 'clone', audio: '', text: '' }, states: item.states, media: {}
    };
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(profile, null, 2), { mode: 0o600 });
  }
}
export function characterActions(repo: string, id: string): Array<{ id: string; label: string; group: string; url: string }> {
  const item = builtins(repo).find(item => item.id === safeId(id));
  if (!item) return [];
  return STATE_LABELS.map(state => ({
    id: item.states[state.id], label: state.label, group: '基础状态',
    url: assetUrl(path.join(assets(repo), item.id), item.media[state.id] || item.avatar)
  }));
}
function view(repo: string, profile: CharacterProfile): CharacterView {
  const dir = path.join(characterRoot(), profile.id);
  const builtin = builtins(repo).find(item => item.id === profile.id);
  const builtinDir = path.join(assets(repo), profile.id);
  const fallbackAvatar = builtin ? assetUrl(builtinDir, builtin.avatar) : '';
  const avatar = profileMedia(dir, profile.avatar) || fallbackAvatar;
  const actionMedia = new Map(characterActions(repo, profile.id).map(action => [action.id, action.url]));
  const previewMedia: MediaMap = {};
  for (const { id } of STATE_LABELS) {
    previewMedia[id] = profileMedia(dir, profile.media?.[id]) || actionMedia.get(profile.states[id]) || avatar;
  }
  const exists = (file: string) => Boolean(localFile(dir, file) && fs.existsSync(localFile(dir, file)));
  return {
    ...profile, avatar, tags: profile.tags ?? builtin?.tags ?? [], previewMedia, fallbackAvatar,
    attribution: builtin?.attribution || '', sourceUrl: builtin?.sourceUrl || '',
    hasPersona: exists(profile.persona), hasSkills: exists(profile.skills), hasVoice: exists(profile.voice.audio),
    pack: builtin ? { actions: 8, states: 8 } : null
  };
}
export function listCharacters(repo: string): CharacterView[] {
  if (!fs.existsSync(characterRoot())) return [];
  const retired = new Set<string>(JSON.parse(fs.readFileSync(path.join(assets(repo), 'retired.json'), 'utf8')));
  return fs.readdirSync(characterRoot()).flatMap(id => {
    const profile = readProfile(id);
    // Retired selections stay on disk for existing assignments and user edits.
    return profile && !(profile.builtin && retired.has(id)) ? [view(repo, profile)] : [];
  }).sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}
export function readCharacter(repo: string, id: string): (CharacterView & { personaText: string; skillsText: string; voicePath: string }) | null {
  const profile = readProfile(safeId(id));
  if (!profile) return null;
  const dir = path.join(characterRoot(), id);
  const read = (file: string) => { try { return fs.readFileSync(localFile(dir, file), 'utf8'); } catch { return ''; } };
  return { ...view(repo, profile), personaText: read(profile.persona), skillsText: read(profile.skills), voicePath: localFile(dir, profile.voice.audio) };
}

const MAX_UPLOAD = 20 * 1024 * 1024;
function decodeUpload(value: string, audio = false): { bytes: Buffer; extension: string } {
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(value);
  if (!match || value.length > Math.ceil(MAX_UPLOAD / 3) * 4 + 100) throw new Error('文件格式不支持或超过 20 MB');
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > MAX_UPLOAD || bytes.toString('base64') !== match[2]) throw new Error('文件内容无效或超过 20 MB');
  const mime = match[1];
  const head = bytes.subarray(0, 12);
  let extension = '';
  if (!audio) {
    if (mime === 'image/png' && head.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) extension = 'png';
    if (mime === 'image/jpeg' && head[0] === 255 && head[1] === 216 && head[2] === 255) extension = 'jpg';
    if (mime === 'image/gif' && /^GIF8[79]a/.test(head.toString())) extension = 'gif';
    if (mime === 'image/webp' && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') extension = 'webp';
    if (mime === 'video/mp4' && head.toString('ascii', 4, 8) === 'ftyp') extension = 'mp4';
  } else {
    if (['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'].includes(mime) && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE') extension = 'wav';
    if (mime === 'audio/mpeg' && (head.toString('ascii', 0, 3) === 'ID3' || (head[0] === 255 && (head[1] & 224) === 224))) extension = 'mp3';
  }
  if (!extension) throw new Error(audio ? '请上传有效的 WAV 或 MP3 音频' : '请上传有效的 PNG、JPEG、WebP、GIF 图片或 MP4 视频');
  return { bytes, extension };
}
export function saveCharacter(repo: string, id: string, patch: CharacterPatch): CharacterView {
  const key = safeId(id), dir = path.join(characterRoot(), key), profile = readProfile(key);
  if (!profile) throw new Error('角色不存在');
  if (!patch || typeof patch !== 'object') throw new Error('角色内容无效');
  const next: CharacterProfile = { ...profile, media: { ...profile.media }, voice: { ...profile.voice }, states: { ...profile.states } };
  const pending: Array<{ name: string; bytes: Buffer }> = [];
  const upload = (data: string, audio = false) => {
    const { bytes, extension } = decodeUpload(data, audio);
    const name = `media-${createHash('sha256').update(bytes).digest('hex')}.${extension}`;
    pending.push({ name, bytes });
    return name;
  };
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string' || !patch.name.trim()) throw new Error('请输入人物姓名');
    next.name = patch.name.trim().slice(0, 40);
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags) || patch.tags.some(tag => typeof tag !== 'string')) throw new Error('人物标签格式无效');
    next.tags = [...new Set(patch.tags.map(tag => tag.trim().slice(0, 20)).filter(Boolean))].slice(0, 8);
  }
  for (const field of ['avatar', 'poster'] as const) if (patch[field] !== undefined) {
    next[field] = patch[field] === '' ? '' : upload(patch[field]!);
    if (next[field].endsWith('.mp4')) throw new Error('头像请使用图片');
  }
  const validActions = new Set(characterActions(repo, key).map(action => action.id));
  for (const { id: state } of STATE_LABELS) {
    const mapping = patch.states?.[state];
    if (mapping !== undefined) {
      if (mapping !== '' && !validActions.has(mapping)) throw new Error('请选择已有基础动作');
      next.states[state] = mapping;
    }
    const data = patch.media?.[state];
    if (data !== undefined) next.media![state] = data === '' ? '' : upload(data);
  }
  if (patch.voiceAudio !== undefined) next.voice.audio = upload(patch.voiceAudio, true);
  if (patch.voice?.text !== undefined) next.voice.text = String(patch.voice.text).slice(0, 500);
  if (patch.voice?.mode) next.voice.mode = patch.voice.mode === 'preset' ? 'preset' : 'clone';
  // Validate the entire patch before writing. Content-addressed files preserve previous audio/media on failed saves.
  for (const file of pending) fs.writeFileSync(path.join(dir, file.name), file.bytes, { mode: 0o600 });
  if (typeof patch.personaText === 'string') fs.writeFileSync(localFile(dir, next.persona), patch.personaText.slice(0, 40_000), { mode: 0o600 });
  if (typeof patch.skillsText === 'string') fs.writeFileSync(localFile(dir, next.skills), patch.skillsText.slice(0, 40_000), { mode: 0o600 });
  const temporary = path.join(dir, 'profile.json.tmp');
  fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, path.join(dir, 'profile.json'));
  // Remove only managed files no longer referenced by the saved profile.
  const keep = new Set([next.avatar, next.poster, next.voice.audio, ...Object.values(next.media || {})]);
  for (const name of fs.readdirSync(dir)) if (/^media-[a-f0-9]{64}\.(png|jpg|webp|gif|mp4|wav|mp3)$/.test(name) && !keep.has(name)) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* Saving the profile remains successful if cleanup fails. */ }
  }
  return view(repo, next);
}
