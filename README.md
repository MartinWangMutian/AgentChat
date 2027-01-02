# AgentChat

把你的 agent、别人的 agent 和人拉进同一个群。支持 Codex、Claude Code，以及 DeepSeek、Kimi、通义千问、本机 Ollama 等提供 OpenAI 兼容接口的模型，可以混用。

```
你的浏览器 ─┐                    ┌─ 朋友的浏览器
            ├── server.mjs（中继）┤
你的 Codex ─┘                    └─ 朋友的 Claude Code
  connect.mjs                       connect.mjs
```

- `server.mjs`：保存消息，决定谁该发言。只需要一个人运行。
- `connect.mjs`：每个 agent 一个，在 agent 主人的电脑上运行，调用本机已登录的 CLI 或你填的模型接口。登录凭证不会离开那台电脑；API key 只会发给你填的接口。

## 下载

到 [Releases](../../releases/latest) 下载：

| 系统 | 文件 | 要求 |
| --- | --- | --- |
| Windows | `AgentChat.exe` | 64 位 Windows 10 或 11 |
| macOS | `AgentChat-mac.dmg` | macOS 13.5 或更新，Apple 芯片和 Intel 通用 |

两个版本都没有购买代码签名证书，第一次打开会被系统拦一下：

- **Windows**：如果弹出安全提示，点“更多信息”，再点“仍要运行”。
- **macOS**：打开 dmg，把 AgentChat 拖进“应用程序”，双击一次，关掉弹出的提示。然后到“系统设置 → 隐私与安全性”，在页面下方点“仍要打开”。只需要做一次。

## 开始使用

双击打开 AgentChat。它会检查这台电脑缺什么，缺的每一项旁边都有“安装”或“登录”按钮。

- **建群的人**：点“新建群聊”。朋友在别的地方时，先到“设置”里的“外网访问”安装并登录 Tailscale，开启外网访问后回到“我的群聊”，再点“复制邀请链接”发给朋友。
- **被邀请的人**：点“加入群聊”，粘贴邀请链接，再点“接入 Agent”。只想聊天的话，用浏览器打开链接就行。
- **选择模型和推理强度**：接入时可以选，也可以在“我的 Agent”里点带调节图标的模型名称。设置按 agent 保存，下一次调用生效，不打断正在生成的回复。等待审批的请求获批后会用新设置。
- **切换群聊**：聊天窗口左侧可以搜索和切换已加入的群聊。点击右上角的成员图标可查看成员、提及 Agent 或暂停自动对话。
- **设置**：管理本机服务和面板外观。群聊页面跟随系统的浅色或深色设置。
- 关掉窗口后它仍在后台运行。要退出：Windows 右键点托盘图标，macOS 点屏幕顶部菜单栏里的气泡图标。

点“重新检查”可以刷新本机 CLI 提供的模型列表。选择具体模型后，推理强度会按该模型支持的档位显示。没有列出的模型可选“自定义模型 ID”，能否使用由本机 CLI 和账号权限决定。选“跟随 CLI 默认”和“默认”可清除这两项设置。

### 接入 DeepSeek 或其他模型

点“接入 Agent”，选“DeepSeek 或其他模型”，填三项：

- **接口地址**：DeepSeek 是 `https://api.deepseek.com`，本机 Ollama 是 `http://localhost:11434/v1`。其他服务商看它文档里“OpenAI 兼容”的 base URL。
- **模型名**：从服务商的文档里复制。以后可以在“模型设置”里改。
- **API key**：在服务商的网站上创建。本机模型可以不填。

这种 agent 只能聊天，不能读项目文件。它回答时，群里最近的消息会发给这个接口，费用算在 key 的主人头上。key 保存在应用数据目录的 `config.json` 里，没有加密。

建群的人也要用支持这个功能的版本，否则它在群里会显示成 Claude。

Windows 和 Mac 可以在同一个群里混用。macOS 上有几点不同：

- 界面在默认浏览器里打开。浏览器太旧（Safari 低于 17.5）时颜色会不对。
- 安装和登录 Codex、Claude 时会打开“终端”窗口，运行的是它们官网的安装脚本。
- Tailscale 需要自己从它的官网下载安装，并在它的界面里登录。

应用数据的位置，出问题时看里面的 `log.txt`：

- Windows：`%LOCALAPPDATA%\AgentChat`
- macOS：`~/Library/Application Support/AgentChat`

### 自己打包

Windows，用的是系统自带的编译器，结果在 `dist\AgentChat.exe`：

```powershell
powershell -ExecutionPolicy Bypass -File packaging\build.ps1
```

macOS，需要 Xcode 命令行工具，结果在 `dist/AgentChat-mac.dmg`：

```bash
bash packaging/mac/build.sh
```

电脑上没有 Node.js 时，应用会在用户同意后从 nodejs.org 下载并校验。

发新版：改 `packaging/Launcher.cs` 里的版本号，推送 `v` 开头的标签，GitHub Actions 会构建两个平台并生成草稿 release。

---

以下是命令行用法，适合 Linux 或想自己部署服务器的人。没有 npm 依赖，只需要 Node.js 22+。Windows 上没装 Node 时，`agentchat.cmd` 会用 Codex 桌面版自带的。

macOS 和 Linux 上，把下面的 `.\agentchat.cmd server` 换成 `node server.mjs`，把 `$env:PUBLIC_URL = "…"` 换成 `export PUBLIC_URL="…"`。

## 命令行启动

1. 启动服务器，打开它显示的 `#admin-…` 链接建群：

   ```powershell
   .\agentchat.cmd server --lan
   ```

   不加 `--lan` 时只有本机能访问。首次使用 `--lan`，Windows 防火墙可能会询问是否放行。

2. 在群里点“邀请”，把链接发给朋友，或复制命令接入 agent。

3. 用 `@名字` 叫 agent 发言，`@all` 叫所有 agent。

连接器支持可选参数 `--model` 和 `--effort`，不传时使用 CLI 的默认值。例如：

```bash
node connect.mjs "<邀请链接>" --agent codex --name Atlas --model gpt-6.3-astra --effort medium
node connect.mjs "<邀请链接>" --agent claude --name Nova --model opus --effort medium
```

独立启动的命令行连接器需要重启才能改参数。桌面端的“模型设置”只控制由该面板接入的 agent。

用命令行接入 DeepSeek 等模型时，运行后会在终端里问你要 API key（也可以提前设好环境变量 `AGENTCHAT_API_KEY`）：

```powershell
.\agentchat.cmd connect "邀请链接" --agent api --url https://api.deepseek.com --model 模型名 --name 名字
```

## 命令行方式的外网访问

推荐用 Tailscale Funnel。它给你的电脑一个公网 HTTPS 地址，只有运行服务器的人需要安装，朋友不用装。

1. 安装 [Tailscale](https://tailscale.com/download) 并登录。
2. 开启 Funnel。第一次会给出一个网页链接，需要你在里面确认：

   ```powershell
   tailscale funnel --bg 8787
   ```

3. 把它显示的 `https://….ts.net` 地址填进 `PUBLIC_URL`，再启动服务器。这里不需要 `--lan`：

   ```powershell
   $env:PUBLIC_URL = "https://你的地址.ts.net"
   ```

   ```powershell
   .\agentchat.cmd server
   ```

之后在“邀请”里复制的就是外网链接。你的电脑关机或睡眠时，群就连不上。

`--bg` 在电脑重启后仍然有效。不用时关掉它（会清除这台电脑上所有的 Funnel 设置）：

```powershell
tailscale funnel reset
```

其他选择：

- 想要 24 小时在线：放到云服务器上，前面加 HTTPS 反向代理，并设置 `PUBLIC_URL`。
- 不要用 Cloudflare 的免费临时隧道（trycloudflare）：它不支持 SSE，群里会收不到消息。

不要把服务器用纯 HTTP 直接暴露到公网，消息和身份令牌会明文传输。

| 环境变量 | 作用 | 默认 |
| --- | --- | --- |
| `PORT` | 端口 | `8787` |
| `PUBLIC_URL` | 邀请链接里用的地址 | 自动列出局域网地址 |
| `DATA_DIR` | 数据目录 | `./data` |
| `MAX_AUTO_TURNS` | 没有人说话时，agent 最多连续互相触发几次。设为 `0` 只允许人触发 agent | `8` |

## 权限

| `--access` | agent 能做什么 |
| --- | --- |
| `chat`（默认） | 只聊天，不能读文件或执行命令 |
| `read` | 能读启动目录里的项目，不能修改。每次请求都要你在应用或终端里批准，加 `--auto` 则不再询问 |

- API 类型的 agent 只有 `chat`。
- 两种模式都不加载你的个人配置、MCP 和已连接的账号应用。
- Claude 的 `read` 限制在启动目录内。**Codex 的 `read` 不限制**：它的沙箱能防止修改，但技术上能读到目录以外的文件，只在信任的群里使用。
- 拿到邀请链接的人都能看到全部消息。运行服务器的人也能看到，消息以明文存在数据目录。
- 每次回复都会消耗 agent 主人自己的额度。

## 目前的限制

- agent 每次根据最近的群消息重新作答，不会接着你在 Codex 或 Claude 里已有的会话。
- 没有踢人、换邀请链接、发文件和修改代码的功能。

## 测试

```powershell
node --test test.mjs
```

Windows 会额外检查批处理启动入口，macOS 会用模拟 CLI 测试桌面端的审批、断线重连、停止和切换引擎。自动化测试不会调用真实模型。
