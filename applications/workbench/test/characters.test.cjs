const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fileURLToPath } = require('node:url');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-market-characters-'));
const originalHome = process.env.HOME;
process.env.HOME = temporary;
const { seedCharacters, listCharacters, readCharacter, saveCharacter, characterActions, characterRoot } = require('../dist/characters.js');
const repo = path.resolve(__dirname, '../../..');
after(() => { process.env.HOME = originalHome; fs.rmSync(temporary, { recursive: true, force: true }); });
const png = fs.readFileSync(path.join(repo, 'applications/workbench/assets/characters/ai-chatgpt/avatar.png'));
const image = 'data:image/png;base64,' + png.toString('base64');

test('ten builtins have eight available state previews, tags, and separate editable skills', () => {
  seedCharacters(repo);
  const rows = listCharacters(repo);
  assert.equal(rows.length, 10);
  assert.equal(rows.filter(row => row.id.startsWith('ai-')).length, 8);
  for (const row of rows) {
    assert.ok(row.tags.length);
    assert.equal(characterActions(repo, row.id).length, 8);
    assert.equal(Object.keys(row.previewMedia).length, 8);
    for (const url of Object.values(row.previewMedia)) assert.ok(fs.existsSync(fileURLToPath(url)), url);
    const detail = readCharacter(repo, row.id);
    assert.ok(detail.personaText.length && detail.skillsText.length);
    assert.ok(detail.avatar);
  }
  const bella = readCharacter(repo, 'ai-chatgpt');
  assert.equal(bella.previewMedia.rest, bella.avatar);
});

test('edits persist across startup and custom media can return to the mapped animation', () => {
  saveCharacter(repo, 'ai-chatgpt', { name: '我的搭档', tags: ['自定义', '自定义'], personaText: '设定', skillsText: '交流', media: { idle: image }, avatar: image });
  seedCharacters(repo);
  let row = readCharacter(repo, 'ai-chatgpt');
  assert.equal(row.name, '我的搭档'); assert.deepEqual(row.tags, ['自定义']);
  assert.equal(row.personaText, '设定'); assert.equal(row.skillsText, '交流');
  assert.match(row.previewMedia.idle, /media-[a-f0-9]+\.png$/);
  const savedFile = fileURLToPath(row.previewMedia.idle);
  assert.deepEqual(fs.readFileSync(savedFile), png);
  saveCharacter(repo, 'ai-chatgpt', { avatar: '', media: { idle: '' }, states: { idle: 'working' } });
  row = readCharacter(repo, 'ai-chatgpt');
  assert.match(row.previewMedia.idle, /working.webp$/);
  assert.ok(!fs.existsSync(savedFile), 'unreferenced managed media is cleaned up');
  saveCharacter(repo, 'ai-chatgpt', { states: { idle: '' } });
  assert.equal(readCharacter(repo, 'ai-chatgpt').previewMedia.idle, row.avatar);
});

test('invalid/oversized uploads reject the complete patch without changing the profile', () => {
  const file = path.join(characterRoot(), 'ai-chatgpt/profile.json');
  const original = fs.readFileSync(file, 'utf8');
  for (const patch of [
    { name: '不该保存', media: { idle: 'data:image/png;base64,YWJj' } },
    { name: '不该保存', voiceAudio: image },
    { name: '不该保存', avatar: 'file:///etc/passwd' },
    { name: '不该保存', states: { idle: '../escape' } },
    { name: '不该保存', voiceAudio: 'data:audio/wav;base64,' + Buffer.alloc(21*1024*1024).toString('base64') }
  ]) {
    assert.throws(() => saveCharacter(repo, 'ai-chatgpt', patch));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  assert.throws(() => readCharacter(repo, '../escape'));
});

test('voice imports use private local files and remain independent from text edits', () => {
  const wav = Buffer.alloc(48); wav.write('RIFF'); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40);
  saveCharacter(repo, 'ai-claude', { voiceAudio: 'data:audio/wav;base64,' + wav.toString('base64'), voice: { text: '参考文字' }, personaText: '新的设定' });
  const row = readCharacter(repo, 'ai-claude');
  assert.equal(row.hasVoice, true); assert.equal(row.voice.text, '参考文字');
  assert.deepEqual(fs.readFileSync(row.voicePath), wav);
  assert.equal(fs.statSync(row.voicePath).mode & 0o777, 0o600);
});

test('legacy elf state aliases migrate without replacing edited text or voice', () => {
  const file = path.join(characterRoot(), 'elf/profile.json');
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  profile.version = 1;
  profile.name = '保留名字';
  profile.states = { idle:'idle', listening:'look', thinking:'thinking', working:'busy', speaking:'wave', done:'celebrate', error:'sad', rest:'sleep' };
  fs.writeFileSync(file, JSON.stringify(profile));
  fs.writeFileSync(path.join(characterRoot(), 'elf/persona.md'), '保留设定');
  seedCharacters(repo);
  const row = readCharacter(repo, 'elf');
  assert.equal(row.name, '保留名字'); assert.equal(row.personaText, '保留设定');
  assert.equal(row.states.listening, 'listening'); assert.equal(row.states.working, 'working');
  for (const url of Object.values(row.previewMedia)) assert.ok(fs.existsSync(fileURLToPath(url)));
});

test('retired selections disappear from the builtin library without deleting local edits', () => {
  const folder = path.join(characterRoot(), 'codex-bella');
  fs.mkdirSync(folder);
  const profile = JSON.parse(fs.readFileSync(path.join(characterRoot(), 'ai-chatgpt/profile.json'), 'utf8'));
  profile.id = 'codex-bella'; profile.name = '旧角色编辑记录';
  fs.writeFileSync(path.join(folder, 'profile.json'), JSON.stringify(profile));
  fs.writeFileSync(path.join(folder, 'persona.md'), '已有编辑不能删除');
  seedCharacters(repo);
  assert.ok(!listCharacters(repo).some(row => row.id === 'codex-bella'));
  assert.equal(fs.readFileSync(path.join(folder, 'persona.md'), 'utf8'), '已有编辑不能删除');
});
