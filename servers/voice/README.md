# servers/voice

独立的语音媒体服务。只负责声音：WebRTC、VAD、ASR、TTS、打断和一次性 ticket。
不持有 LLM、不负责任务/会话历史/路由；对话统一转发给 agent-hub。

从外部 `voice-center` 的 Python 后端抽出核心；market 版 `voice-service` 只作历史参考。

## 范围

- `POST /session`：宿主用 `VOICE_HOST_TOKEN` 换一个 45 秒、一次性的 WebRTC ticket
- `POST /offer`：用 ticket 换 SDP answer，建立 WebRTC 媒体
- `GET /health`：进程、当前会话数
- 音频链路：VAD → ASR → agent-hub `/api/voice/turn` → TTS；支持插话和 TTS 取消
- 本地模型：`servers/voice/.models` 下的 Whisper ASR 和 Qwen3-TTS，模型文件不提交
- 角色：可选 `VOICE_CHARACTER_ROOT` 下的 persona/skills

明确不做：

- `/api/sessions`、SSE、转写历史、通知台账
- `/v1/chat/completions`、搜索、触发器
- Control WebSocket、MCP 配置、页面
- 任务创建与编排（属于 agent-hub）

## 安装

```sh
cd servers/voice
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python -e .
```

## 配置

```sh
export VOICE_TICKET_SECRET="$(openssl rand -hex 32)"
export VOICE_HOST_TOKEN="$(openssl rand -hex 24)"
export VOICE_BIND_HOST=127.0.0.1
export VOICE_PORT=48083

export VOICE_STT_PROTOCOL=openai-http
export VOICE_STT_URL=https://api.openai.com/v1
export VOICE_STT_MODEL=whisper-1
export VOICE_STT_API_KEY=...

export VOICE_STT_PROTOCOL=local-whisper
export VOICE_STT_MODEL=$PWD/.models/whisper-small

export VOICE_TTS_BACKEND=local-qwen
export VOICE_TTS_MODEL_PATH=$PWD/.models/qwen-tts
export VOICE_TTS_REFERENCE_AUDIO=$PWD/.models/reference.wav
export VOICE_TTS_REFERENCE_TEXT='...'

export VOICE_TTS_URL=https://api.openai.com/v1
export VOICE_TTS_MODEL=gpt-4o-mini-tts
export VOICE_TTS_VOICE=alloy
export VOICE_TTS_API_KEY=...
```

真实密钥不要写进仓库；用 `.env.local` 或进程环境注入。

## HTTPS 与实时通话

手机原生语音 WebView 要求 HTTPS。开发机可用 Tailscale 证书：

```sh
tailscale cert --cert-file .local/cert.pem --key-file .local/key.pem <host>.<tailnet>.ts.net
export VOICE_TLS_CERT=$PWD/.local/cert.pem
export VOICE_TLS_KEY=$PWD/.local/key.pem
export VOICE_BIND_HOST=0.0.0.0
export VOICE_PORT=48093
```

启动后：

- `https://<host>.<tailnet>.ts.net:48093/` 是 WebRTC 页面
- `POST /session` 换 ticket
- 页面用 `?ticket=` 打开，自动采集/播放并建立 WebRTC

`agent-link` 负责把手机的语音会话请求转给 voice：

```sh
node servers/agent-link/bin/agent-link.js \
  --voice-url https://<host>.<tailnet>.ts.net:48093 \
  --voice-host-token "$VOICE_HOST_TOKEN"
```

手机聊天页的语音通话会请求 `/api/voice/session`，拿到带 ticket 的 HTTPS URL 后交给 `portable-voice` 打开。

## 启动

```sh
.venv/bin/ai-market-voice
# 或
.venv/bin/python -m voice_service.server
```

## 调用

```sh
TOKEN=$(curl -s -X POST http://127.0.0.1:48083/session \
  -H "Authorization: Bearer $VOICE_HOST_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"tenant":"0","user":"1","device":"1"}' | jq -r .ticket)

curl -X POST http://127.0.0.1:48083/offer \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"type":"offer","sdp":"..."}'
```

浏览器/手机先把 SDP offer 交给宿主，宿主换 ticket；不要让手机持有 `VOICE_HOST_TOKEN`。

## 与 agent-hub 的关系

- voice 只发 `transcript`、`voice.state` 事件
- 文本进 hub 的 Voice Gateway / Intent Router，再由 hub 决定聊天还是任务
- 播报由 hub 发 `announcement`，voice 只做 TTS
- voice 无状态；PC 本地或云 voice-edge 都可部署

## 测试

```sh
PYTHONPATH=src python3 -m unittest discover -s tests -v
```

接口测试覆盖 ticket 签发/一次性/过期/角色 claim。媒体链路需要真实 Pipecat 依赖与 WebRTC 环境，另做真机验收。
