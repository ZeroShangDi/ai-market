# 内置 AI 拟人人物与素材署名

工作台保留原来的蓝色鲸鱼娘（铃兰）、精灵，新增 GPT 白发龙娘、Claude 橙书娘、DeepSeek 蓝鲸女仆、Gemini 星猫娘、Grok 暗金哥特娘、Kimi 月影娘、Qwen 蓝发学者娘、智谱珊瑚技术娘。人物设定根据常见模型使用印象编写，均可编辑，不是官方人设，不代表当前连接的模型身份。设定与交流技能以独立文档交付，不增加工具权限或绕过服务端审批。

## 八套 AI 模型娘

来源：[fywdy/chatgpt-chibi-pets](https://github.com/fywdy/chatgpt-chibi-pets)，固定提交 `d5bbb27c79e5c08e8b8ab44d4023cd35a67418e2`。

- 美术资产为 **CC BY-NC 4.0，仅限非商业使用**。保留 `MODEL-ART-LICENSE.txt`、`MODEL-NOTICE.md` 与各角色 `UPSTREAM.md`；脚本/JSON 许可另见 `MODEL-CODE-LICENSE.txt`。
- 这些是社区同人 AI 拟人形象，与各品牌无关联。来源作品为基于社区形象再创作的 AI 生成图集。
- 直接使用上游透明 WebP 动画，不重新绘制、不裁切角色。Claude 原待机、跳跃、失败图像本身存在明显纵向压扁：待机改用同套 waiting，完成改用 waving，出错使用正常头像兜底；`animationSources` 记录例外，导入时检查所有 AI 角色待机帧的中性姿态比例。状态映射为待机→idle、聆听→waiting、思考→review、工作→running、说话→waving、完成→jumping、出错→failed；上游没有休息动画，休息使用头像兜底。
- `sources.json` 记录每份公开下载素材的固定来源和 SHA-256，`catalog.json` 保存人物标签、默认映射、素材来源与署名。只携带当前八个状态使用的预览，不携带完整图集和其余动作。

## 原有形象

- **铃兰**：[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)。固定版本与非商业限制见 `applications/call-phone-uni/resources/mobile-pet/dsh-source/README.md`。从已有八状态 RGB/alpha 并排视频恢复透明 WebP 输出。
- **精灵**：从项目已有 `_reference/mobile-pet-archive/elf-v3` 图集导出，工作状态复用思考。

## 本机编辑与验证

上传文件保存在本机 `~/.ai-market/characters/`，不把音色私有文件写入源码。所有素材与文字统一点击保存后生效；支持 PNG/JPEG/WebP/GIF/MP4 和 WAV/MP3，格式签名及 20 MB 上限由本机保存入口校验。卡片与详情共用预览，动画缺失或不能播放时回退头像。

先前选错的机器人、动物和像素 Clawd 已从内置库移除。`retired.json` 仅用于隐藏已生成的旧内置档案，不删除用户编辑或既有 Agent 绑定。重新导入脚本不会恢复这些形象。

可用 `applications/workbench/scripts/import-character-assets.py` 从固定来源重建预览（需要 Pillow、imageio-ffmpeg）。在 `applications/workbench` 运行 `npm run test:characters`，检查持久化、素材校验及真实 Electron 卡片、预览、上传、取消、保存、音视频和状态切换；测试使用临时目录，截图写入系统临时目录。

TODO：后续增加「新增人物」入口，本版不显示不可用按钮。
