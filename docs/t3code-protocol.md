# T3 Code 本地通信协议备忘录

基于 `pingdotgg/t3code`（`v0.1.13`，Orchestration Protocol v2）源码分析整理。

## 1. 架构与接入方案选择

T3 Code Server（`apps/server`）对外暴露两套接口：

1. **HTTP API + WebSocket Effect-RPC（推荐，Sidecar 采用此方案）**
   - 默认地址：`http://127.0.0.1:3773`（`DEFAULT_PORT = 3773`，`T3CODE_HOME` 默认 `~/.t3/userdata`）。
   - 鉴权方式：通过 `t3 auth session issue --token-only` 签发标准 scoped **Bearer Token**，无需浏览器交互式 OAuth。
   - HTTP 端点使用 `Authorization: Bearer <token>` 与 `x-t3-orchestration-protocol: 2` 请求头。
   - WebSocket 端点 `/ws?orchestrationProtocol=2` 使用 **Effect-RPC JSON** 协议（`RpcSerialization.layerJson`），支持两种鉴权：
     - 先调用 `POST /api/auth/websocket-ticket` 换取短时 `wsTicket`，连接 `ws://127.0.0.1:3773/ws?orchestrationProtocol=2&wsTicket=<ticket>`；
     - 或在 Node.js WS 握手头直接携带 `Authorization: Bearer <token>`。
2. **内置 `/mcp` 端点（不作为 Sidecar 底层）**
   - 使用独立 `mcp-client` audience + PKCE OAuth 流程（需人工在浏览器批准），且对部分客户端能力（如 `userOnly` 审批、原始 scope）有额外限制，不适合无头 Sidecar 桥接。

---

## 2. WebSocket Effect-RPC JSON 线协议

每条 WebSocket 文本帧为单个 JSON 对象（无需 NDJSON 换行分帧）：

### Client → Server
```json
{
  "_tag": "Request",
  "id": "1",
  "tag": "orchestration.launchThread",
  "payload": { "...": "..." },
  "headers": []
}
```
- 心跳保活：`{ "_tag": "Ping" }` → 服务端回复 `{ "_tag": "Pong" }`
- 流式响应确认（订阅类 RPC）：收到 `Chunk` 后回复 `{ "_tag": "Ack", "requestId": "1" }`
- 取消在途请求：`{ "_tag": "Interrupt", "requestId": "1" }`

### Server → Client
- **单次响应（`Exit`）**：
  ```json
  { "_tag": "Exit", "requestId": "1", "exit": { "_tag": "Success", "value": { "...": "..." } } }
  ```
  失败时 `exit` 为 `{ "_tag": "Failure", "cause": [{ "_tag": "Fail", "error": { "_tag": "...", "message": "..." } }] }`。
- **流式推送（`Chunk`）**：
  ```json
  { "_tag": "Chunk", "requestId": "1", "values": [ ... ] }
  ```

---

## 3. 前置准备：获取 Token 与 Project ID

### 签发无头 Bearer Token
```bash
t3 auth session issue --label "local-agent-mcp-bridge" --ttl 30d --token-only
```
> 默认包含 `AuthStandardClientScopes`（含 `orchestration:operate`、`terminal:operate` 等）。

### 查询可用 Provider 与默认模型
- WS RPC `server.getConfig`（payload: `{}`）返回 `providers` 列表。
- 内置 Provider Instance ID 映射：
  - Claude Code → `instanceId: "claudeAgent"`（driver `"claudeAgent"`）
  - Codex CLI → `instanceId: "codex"`（driver `"codex"`）

### 查询或注册 Workspace 对应的 Project
- 查询：`GET /api/projects`（Header: `Authorization: Bearer <token>`）
- 若本地路径尚未注册为 Project，调用 `POST /api/projects/mutate`：
  ```json
  {
    "type": "project.create",
    "commandId": "<uuid>",
    "projectId": "<uuid>",
    "title": "my-repo",
    "workspaceRoot": "/abs/path/to/repo"
  }
  ```

---

## 4. 五大核心动作的精确调用方式

### 动作 1：创建 Thread 并启动任务（指定 Provider 与目录/Worktree）

使用 WS RPC **`orchestration.launchThread`**（原子完成建 Thread + 创建/绑定 Worktree + 下发首条消息）：

```json
{
  "commandId": "<uuid>",
  "projectId": "<projectId>",
  "title": "Task title",
  "modelSelection": {
    "instanceId": "claudeAgent",
    "model": "claude-sonnet-4-6"
  },
  "runtimeMode": "approval-required",
  "interactionMode": "default",
  "workspaceStrategy": {
    "type": "root"
  },
  "initialMessage": {
    "messageId": "<uuid>",
    "text": "Run echo hello",
    "attachments": []
  }
}
```
- `runtimeMode`：`auto_approve = true` 时用 `"full-access"`，`false` 时用 `"approval-required"`（另有 `"auto-accept-edits"`、`"auto"`）。
- `workspaceStrategy`：
  - 复用仓库根目录：`{ "type": "root" }`
  - 自动新建隔离 Git Worktree：`{ "type": "worktree", "baseRef": "HEAD" }`
  - 指定已有 Worktree：`{ "type": "existing_worktree", "worktreePath": "/abs/path" }`
- 返回：`{ threadId, projection, resumed, sequence }`。

### 动作 2：向 Thread 发送 User Message（Follow-up / Steer）

使用 WS RPC **`orchestration.dispatchCommand`**，`type: "message.dispatch"`：

```json
{
  "type": "message.dispatch",
  "commandId": "<uuid>",
  "threadId": "<threadId>",
  "messageId": "<uuid>",
  "text": "请补充单元测试",
  "attachments": [],
  "dispatchMode": { "type": "start_immediately" }
}
```
- 若当前有活跃 Run：
  - 追加引导（Steer）：`dispatchMode: { "type": "steer_active", "targetRunId": "<activeRunId>" }`
  - 排队等待当前 Run 结束：`dispatchMode: { "type": "queue_after_active" }`
  - 空闲时立即执行：`dispatchMode: { "type": "start_immediately" }`

### 动作 3：获取 Thread 消息历史与当前运行状态

两种方式（HTTP 轮询适合 MCP 无状态拉取，WS 适合实时监听）：

- **HTTP（推荐用于 `get_task_status`）**：
  - `GET /api/orchestration/threads/:threadId`（Header: `x-t3-orchestration-protocol: 2`）
    - 返回 `{ snapshotSequence, projection }`，其中：
      - `projection.runs`：最新 Run 的 `status`（`preparing | queued | starting | running | waiting | completed | interrupted | failed | cancelled | rolled_back`）
      - `projection.runtimeRequests`：筛选 `status === "pending"` 即可判断是否存在待审批请求（`kind`: `command | file-read | file-change | mcp-elicitation | permission | user_input`）
      - `projection.messages` / `projection.turnItems`：对话历史与工具执行明细
      - `projection.thread.worktreePath`：实际工作目录（供 `get_task_diff` 使用）
  - `GET /api/orchestration/threads/:threadId/transcript`：轻量精简版时间线条目。
- **WS RPC**：`orchestration.getThreadProjection`（payload: `{ threadId }`）或 `orchestration.subscribeThread`（流式增量事件）。

**状态映射规则（T3 Code → Bridge 标准枚举）**：
1. 存在 `runtimeRequests.some(r => r.status === "pending")` → `waiting_approval`
2. 最新 Run `status` 为 `preparing | queued | starting | running | waiting` → `running`
3. `completed` → `completed`
4. `failed` → `failed`
5. `interrupted | cancelled | rolled_back` → `stopped`

### 动作 4：响应 Approval 审批请求

从 `projection.runtimeRequests` 找到 `status === "pending"` 的 `requestId`，调用 WS RPC **`orchestration.dispatchCommand`**，`type: "runtime-request.respond"`：

```json
{
  "type": "runtime-request.respond",
  "commandId": "<uuid>",
  "threadId": "<threadId>",
  "requestId": "<pendingRequestId>",
  "decision": "accept",
  "feedback": "可选审批备注"
}
```
- `decision` 可选值：`"accept"` | `"acceptForSession"` | `"acceptAlways"` | `"decline"` | `"cancel"`。
  - Bridge `approve` → `"accept"`
  - Bridge `reject` → `"decline"`

### 动作 5：中止 Thread 执行

- 优雅中止整个 Thread（含子任务）：WS RPC **`orchestration.dispatchCommand`**，`type: "thread.stop"`：
  ```json
  {
    "type": "thread.stop",
    "commandId": "<uuid>",
    "threadId": "<threadId>",
    "reason": "Stopped via MCP bridge"
  }
  ```
- 中止单个 Run：`type: "run.interrupt"`（需传 `runId`）。
- 强制中止兜底：WS RPC **`orchestration.forceStopThread`**（payload: `{ threadId }`）。

### 补充：获取 Diff

- WS RPC **`orchestration.getFullThreadDiff`**（payload: `{ threadId, toTurnCount }`）返回基于 T3 Code Checkpoint 的完整 `diff`；
- 同时可对 `projection.thread.worktreePath ?? project.workspaceRoot` 执行 `git diff` / `git status --short` 获取未提交变更兜底。
