# Agent 适配说明

桥接层只约定三件事:

1. **输入**:prompt 通过 **stdin** 或 **命令行参数** 传给 Agent;
2. **输出**:Agent 把最终回答写到 **stdout**(stderr 仅在失败时展示末尾);
3. **会话**:参数里控制"继续上次会话"和"是否放行工具调用"。

只要满足这三点,任何 CLI Agent 都能接。

---

## 两种输入模式

### stdin(推荐)

`bridge/config.json`:

```json
{
  "agent": {
    "command": "cmdc",
    "args": ["-p", "--yolo", "--skip-onboarding"],
    "inputMode": "stdin"
  }
}
```

桥接会把用户消息写入进程 stdin 后关闭。好处是**完全绕开命令行引号/转义问题**,
消息里带中文引号、换行、反引号都不会出错。

多数 CLI 支持"无参数 + stdin"的打印模式:

```bash
echo "你好" | cmdc -p
echo "你好" | claude -p
echo "你好" | codex exec -
```

### arg

某些 CLI 只接受位置参数,把 `inputMode` 改成 `arg`,并用 `{prompt}` 占位:

```json
{
  "agent": {
    "command": "my-agent",
    "args": ["run", "--resume", "{prompt}"],
    "inputMode": "arg"
  }
}
```

没有 `{prompt}` 时会自动追加到参数末尾。

---

## Command Code

```json
{
  "command": "cmdc",
  "args": ["-p", "--yolo", "--skip-onboarding", "--verbose"],
  "inputMode": "stdin",
  "cwd": "D:/project/my-repo",
  "timeoutSec": 1200
}
```

配套的按用户会话配置:

```json
{
  "session": {
    "enabled": true,
    "resumeArgs": ["--resume", "{sessionId}"],
    "captureRegex": "session:\\s*([0-9a-fA-F-]{8,})",
    "invalidRegex": "(session|resume).*(not found|invalid|unknown|does not exist|不存在|无效)"
  }
}
```

- `-p`:headless 单次执行,输出到 stdout 后退出。
- `--yolo`:允许写文件与执行命令(headless 默认禁止)。保守做法是去掉它,只读问答。
- `--verbose`:把本次会话 id 打到 stderr(`session: <uuid>`),桥接用它记录并在下一条消息
  里用 `--resume` 恢复;不同 `sender_id` 各自一条会话,互不串台。
- `/new` 只清空发起者自己的会话映射。

手动验证:

```bash
echo "只回复两个字:收到" | cmdc -p --skip-onboarding
```

---

## Claude Code

```json
{
  "command": "claude",
  "args": ["-p", "--dangerously-skip-permissions"],
  "inputMode": "stdin",
  "cwd": "/Users/you/project",
  "timeoutSec": 1200
}
```

- `-p`:打印模式。
- `--dangerously-skip-permissions`:跳过所有确认;更保守的替代:
  `--permission-mode acceptEdits` 或 `--permission-mode plan`。
- 默认不延续会话;需要连续对话时再加 `--continue`(`-c`)。

手动验证:

```bash
echo "只回复两个字:收到" | claude -p
```

---

## Codex CLI

Codex 的非交互子命令是 `exec`,不同版本的会话继续参数不同(常见为 `--last` 或
`resume`),请以 `codex exec --help` 为准。一个可用的保守配置:

```json
{
  "command": "codex",
  "args": ["exec", "-"],
  "inputMode": "stdin",
  "cwd": "/Users/you/project",
  "timeoutSec": 1200
}
```

`-` 表示从 stdin 读取 prompt。要放行工具调用,按版本追加 `--full-auto` 或
`--dangerously-bypass-approvals-and-sandbox`。

手动验证:

```bash
echo "只回复两个字:收到" | codex exec -
```

---

## 任意脚本

把 Agent 包一层脚本即可接入,例如 `~/bin/my-agent.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail
prompt="$(cat)"
cd /path/to/project
# 这里换成你的模型调用 / 检索 / 自动化流程
echo "收到: $prompt"
```

配置 `"command": "/home/you/bin/my-agent.sh", "args": [], "inputMode": "stdin"`。

---

## 会话与并发

- 桥接**串行**处理消息:上一条没跑完,下一条排队。
- 开启 `session.enabled` 后,每个 `sender_id` 维护独立会话:同一个人的多轮消息连续,
  不同人之间完全隔离。映射写入 `bridge/sessions.json`,重启不丢。
- Agent 的"继续会话"参数与 id 捕获方式因 CLI 而异:Command Code 用 `--verbose` 输出
  `session: <uuid>`;其他 Agent 如果没有可捕获的 id,可关闭 `session` 功能(每条消息全新)。
- `/new` 清空当前用户自己的会话。

---

## 超时与输出

- `timeoutSec`:超时后桥接会杀掉整个进程树,并回复失败原因。
- 输出上限 2 MB;飞书按 `replyChunkSize` 自动分条。
- Agent 的 stderr 只在失败时取末尾 1500 字符回传,避免刷屏。
