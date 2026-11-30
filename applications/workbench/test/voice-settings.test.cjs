const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { voiceProviderEnvironment } = require('../dist/services.js');

test('local speech choices override stale self-HTTP configuration and keep matching custom model paths', () => {
  const configured = { VOICE_STT_PROTOCOL: 'local-qwen', VOICE_STT_MODEL: '/custom/asr', VOICE_TTS_BACKEND: 'http', VOICE_TTS_URL: 'http://127.0.0.1:48093/v1', VOICE_TTS_MODEL_PATH: '/custom/tts' };
  const result = voiceProviderEnvironment('/repo', { stt: 'local-qwen', tts: 'local-qwen' }, configured);
  assert.equal(result.VOICE_TTS_BACKEND, 'local-qwen');
  assert.equal(result.VOICE_STT_MODEL, '/custom/asr');
  assert.equal(result.VOICE_TTS_MODEL_PATH, '/custom/tts');
  assert.equal(configured.VOICE_TTS_BACKEND, 'http');
  const whisper = voiceProviderEnvironment('/repo', { stt: 'local-whisper', tts: 'local-qwen' }, configured);
  assert.equal(whisper.VOICE_STT_PROTOCOL, 'local-whisper');
  assert.equal(whisper.VOICE_STT_MODEL, path.join('/repo', 'servers/voice/.models/whisper-small'));
});

test('cloud speech never silently keeps a local recognition model as a remote model id', () => {
  const result = voiceProviderEnvironment('/repo', { stt: 'cloud', tts: 'cloud' }, { VOICE_STT_PROTOCOL: 'local-qwen', VOICE_STT_MODEL: '/local/model', VOICE_TTS_BACKEND: 'local-qwen' });
  assert.equal(result.VOICE_STT_PROTOCOL, 'openai-http');
  assert.equal(result.VOICE_STT_MODEL, undefined);
  assert.equal(result.VOICE_TTS_BACKEND, 'http');
});
