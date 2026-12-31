# servers/voice

独立的语音媒体服务。只负责声音：WebRTC、VAD、ASR、TTS、打断和一次性 ticket。
每通电话只保留临时的媒体回合上下文。模型、长期历史、路由与任务由宿主负责。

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

## 通话回合与插话

Pipecat 使用 Silero 检测开口（150 ms）和停顿（300 ms），不加载 Smart Turn。分段和流式识别均在停止事件后等待 600 ms，期间检测到续说会取消本次结束计时。提交还需有转写文本。长停顿可能导致提前提交，约 900 ms 是名义断句时间，不包含模型回复和播放延迟。只发聚合后的整轮输入，最近 11 条发言用作临时上下文，每条限 1500 字符。助手侧在输出链末端收集，挂断即释放。流式 ASR 自身的分段策略另受供应商影响。

插话由 Pipecat 取消普通对话流和播放。本地合成串行运行在专用线程，已进入底层推理的单块可继续算完，但不会接着播出。独立播报按通话隔离，POST /speak/session 接收 callId、noticeId 和 text。撤回使用相同 ID 和 cancel=true。成功仅表示入队，每通电话最多排队 10 条，最近 128 个标识去重，已开始播放的提醒不能撤回。挂断直接释放队列，消息由 Hub 另行发送。

### 隔离回环

在本目录配置本地 Qwen 模型和参考音频后运行 `PYTHONPATH=src .venv/bin/python scripts/smoke_turns.py`。脚本使用本机回环 Hub、合成麦克风、实际 WebRTC 和本地识别合成，检查句中停顿、插话断流、重复通知去重、第三轮上下文。不会给桌面 Agent 下发指令。
