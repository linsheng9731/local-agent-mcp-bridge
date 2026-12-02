# Local-Agent-MCP-Bridge

轻量级、零侵入的 **Sidecar MCP Server（Streamable HTTP）**，运行在本地 Mac 上，为远程主控 Agent 提供统一调度入口：

- **本地 Claude Code / Codex / Kiro**：通过本地 **T3 Code** 的 HTTP + WebSocket Effect-RPC JSON 接口驱动，无需修改 T3 Code 核心源码。
- **云端 Devin**：直接通过 Devin Cloud REST API (`/v1/sessions`) 驱动。

## 架构概览

```text
[远程主控 Agent]
      │  MCP over Streamable HTTP (/mcp, Bearer Token 鉴权)
      │  经由 Tailscale Serve / Funnel 穿透
      ▼
[Local-Agent-MCP-Bridge (:3847)]
      ├── Bearer Token 鉴权 & ALLOWED_WORKSPACES 白名单
      ├── 异步任务映射持久化 (data/tasks.json)
      ├── T3CodeAdapter ──► 本地 T3 Code (:3773, HTTP + WS Effect-RPC v2)
      │                        ├── claude (claudeAgent)
      │                        ├── codex  (codex)
      │                        └── kiro   (kiro)
      └── DevinAdapter  ──► Devin Cloud API (https://api.devin.ai/v1)
```

更多 T3 Code 协议细节见 [docs/t3code-protocol.md](./docs/t3code-protocol.md)。

---

## 快速开始

### 1. 环境准备

- Node.js >= 20
- 本地运行中的 [T3 Code](https://github.com/pingdotgg/t3code)（默认监听 `http://127.0.0.1:3773`），并已配置 Claude Code / Codex / Kiro CLI
- （可选）Devin API Key

#### （可选）配置 Kiro CLI

如需通过 `spawn_agent_task(agent: "kiro")` 调度本地 Kiro：

1. 安装或升级 `kiro-cli`（T3 Code 要求版本 `>= 2.27.0`）：
   ```bash
   curl -fsSL https://cli.kiro.dev/install | bash
   kiro-cli --version
   ```
2. 登录并验证账号与可用模型列表：
   ```bash
   kiro-cli login
   kiro-cli whoami
   kiro-cli chat --list-models --format json
   ```
3. 重启 T3 Code 服务（让 T3 Code 重新探测 `kiro` provider 为 `ready`），在 `.env` 中保持 `T3CODE_KIRO_MODEL=default`（或指定具体模型名）即可。
4. 可用 `--live --kiro` 验证连通性：
   ```bash
   BRIDGE_URL=http://127.0.0.1:3847 MCP_AUTH_TOKEN=<YOUR_MCP_AUTH_TOKEN> WORKSPACE=/Users/you/code/repo1 \
     node scripts/e2e-test.mjs --live --kiro
   ```

### 2. 签发 T3 Code 无头 Bearer Token

在本地 Mac 上执行：

```bash
t3 auth session issue --label "local-agent-mcp-bridge" --ttl 30d --token-only
```

### 3. 安装与配置

```bash
npm install
cp .env.example .env
```

编辑 `.env`：

```dotenv
PORT=3847
HOST=127.0.0.1
MCP_AUTH_TOKEN=replace-with-a-strong-random-token
ALLOWED_WORKSPACES=/Users/you/code/repo1,/Users/you/code/repo2

T3CODE_BASE_URL=http://127.0.0.1:3773
T3CODE_TOKEN=paste-t3-session-token-here
T3CODE_CLAUDE_MODEL=claude-sonnet-4-6
T3CODE_CODEX_MODEL=gpt-5.3-codex
T3CODE_KIRO_MODEL=default

DEVIN_API_KEY=paste-devin-api-key-here
DEVIN_API_BASE_URL=https://api.devin.ai

TASK_STORE_PATH=./data/tasks.json
```

> 安全提示：可用 `openssl rand -hex 32` 生成强随机 `MCP_AUTH_TOKEN`。

### 4. 构建与启动

```bash
npm run build
npm start
```

健康检查：

```bash
curl http://127.0.0.1:3847/health
# {"status":"ok","service":"local-agent-mcp-bridge"}
```

---

## MCP Tools 列表

服务在 `POST /mcp` 暴露以下 7 个 Tools（均强制要求 `Authorization: Bearer <MCP_AUTH_TOKEN>`）：

| Tool | 参数 | 说明 |
| :--- | :--- | :--- |
| `list_workspaces` | 无 | 返回 `ALLOWED_WORKSPACES` 白名单内的本地 Git 仓库、当前分支及工作区脏状态 |
| `spawn_agent_task` | `agent` (`claude` \| `codex` \| `kiro` \| `devin`), `workspace`, `prompt`, `auto_approve?` | 异步派发任务，立即返回 `{ task_id, agent, status: "running", ui_url? }` |
| `get_task_status` | `task_id`, `tail_lines?` (默认 50) | 返回统一状态 `running \| waiting_approval \| completed \| failed \| stopped`、最新输出摘要与待审批详情 |
| `send_task_message` | `task_id`, `message` | 向运行中或等待中的任务追加指令（Follow-up / Steer） |
| `approve_or_reject` | `task_id`, `action` (`approve` \| `reject`), `reason?` | 放行或拒绝处于 `waiting_approval` 状态的审批请求 |
| `get_task_diff` | `task_id` | 获取任务产生的 `git diff` 摘要与变更文件列表（Devin 返回 PR / 结构化输出摘要） |
| `stop_task` | `task_id` | 强制中止任务 |

---

## macOS `launchd` 后台常驻配置

仓库已提供模板文件 [deploy/com.local-agent-mcp-bridge.plist](./deploy/com.local-agent-mcp-bridge.plist)。

1. 先构建项目并确认 `.env` 已配置完成：

   ```bash
   npm run build
   ```

2. 复制并修改 plist 中的 `YOUR_USERNAME` 和 `node` 路径（通过 `which node` 查看）：

   ```bash
   cp deploy/com.local-agent-mcp-bridge.plist ~/Library/LaunchAgents/com.local-agent-mcp-bridge.plist
   ```

3. 加载并启动守护进程：

   ```bash
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local-agent-mcp-bridge.plist
   launchctl kickstart -k gui/$(id -u)/com.local-agent-mcp-bridge
   ```

4. 查看日志 / 停止服务：

   ```bash
   tail -f ~/Library/Logs/local-agent-mcp-bridge.out.log ~/Library/Logs/local-agent-mcp-bridge.err.log
   launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.local-agent-mcp-bridge.plist
   ```

---

## 使用 Tailscale 暴露给远程 Agent

### 方案 A（推荐）：Tailscale Serve（仅限 Tailnet 内网 HTTPS）

如果远程主控 Agent 与本地 Mac 在同一个 Tailnet 内，使用 `tailscale serve` 零公网暴露：

```bash
tailscale serve --bg --https=443 http://127.0.0.1:3847
tailscale serve status
```

暴露后的 MCP 端点为：`https://<your-mac-name>.<your-tailnet>.ts.net/mcp`。

### 方案 B：Tailscale Funnel（公网 HTTPS + 强 Bearer Token）

如果远程主控 Agent 在 Tailnet 之外（例如云端 Agent 平台），使用 `tailscale funnel`：

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:3847
tailscale funnel status
```

> 开启 Funnel 前请务必确保 `.env` 中设置了高强度随机 `MCP_AUTH_TOKEN`，且 `ALLOWED_WORKSPACES` 仅包含需要授权的目录。

停止暴露：

```bash
tailscale serve reset
```

---

## 远程 MCP Client 连接配置示例

### 通用 Streamable HTTP MCP Client JSON

```json
{
  "mcpServers": {
    "local-agent-bridge": {
      "type": "streamable-http",
      "url": "https://<your-mac-name>.<your-tailnet>.ts.net/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

### Claude Code CLI 添加远程 MCP

```bash
claude mcp add --transport http local-agent-bridge \
  https://<your-mac-name>.<your-tailnet>.ts.net/mcp \
  --header "Authorization: Bearer <YOUR_MCP_AUTH_TOKEN>"
```

---

## 测试与联调

### 1. 类型检查、单测与离线端到端测试

```bash
npm run typecheck
npm test
npm run test:e2e
```

`npm run test:e2e` 会启动真实的 Bridge 服务、真实 `T3CodeAdapter` / `DevinAdapter` 和官方 MCP Client，自动验证：
- 无效/缺失 Token 返回 HTTP `401`
- 越权目录被 `ALLOWED_WORKSPACES` 拦截
- Claude 任务派发 → `waiting_approval` → `approve_or_reject` → `get_task_diff`
- Codex 任务派发 → `send_task_message` → `stop_task`
- Devin 会话派发 → `get_task_status` → `stop_task`

### 2. 针对本地真实环境联调（Live 模式）

在本地 Mac 启动 T3 Code 和 Bridge 后，运行：

```bash
BRIDGE_URL=http://127.0.0.1:3847 \
MCP_AUTH_TOKEN=<YOUR_MCP_AUTH_TOKEN> \
WORKSPACE=/Users/you/code/repo1 \
node scripts/e2e-test.mjs --live --claude --codex --devin
```

### 3. 单独验证 T3 Code 协议连通性

```bash
T3CODE_BASE_URL=http://127.0.0.1:3773 \
T3CODE_TOKEN=<YOUR_T3CODE_TOKEN> \
node scripts/verify-t3code.mjs --workspace /Users/you/code/repo1 --provider claude --prompt "echo hello"
```
