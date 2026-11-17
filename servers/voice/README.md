# servers/voice

独立的语音媒体服务。只负责声音：WebRTC、VAD、ASR、TTS、打断和一次性 ticket。
不负责任务、会话历史、LLM 代理、Control、插件、触发器。

从外部 `voice-center` 的 Python 后端抽出核心；market 版 `voice-service` 只作历史参考。

## 范围

- `POST /session`：宿主用 `VOICE_HOST_TOKEN` 换一个 45 秒、一次性的 WebRTC ticket
- `POST /offer`：用 ticket 换 SDP answer，建立 WebRTC 媒体
- `GET /health`：进程、当前会话数
- 音频链路：VAD → ASR → LLM → TTS；支持插话和 TTS 取消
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

export VOICE_LLM_URL=https://api.deepseek.com/v1
export VOICE_LLM_MODEL=deepseek-flash
export VOICE_LLM_API_KEY=...

export VOICE_TTS_URL=https://api.openai.com/v1
export VOICE_TTS_MODEL=gpt-4o-mini-tts
export VOICE_TTS_VOICE=alloy
export VOICE_TTS_API_KEY=...
```

真实密钥不要写进仓库；用 `.env.local` 或进程环境注入。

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
