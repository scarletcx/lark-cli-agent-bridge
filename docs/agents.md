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
    "args": ["-p", "--continue", "--yolo", "--skip-onboarding"],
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
  "args": ["-p", "--continue", "--yolo", "--skip-onboarding"],
  "inputMode": "stdin",
  "cwd": "D:/project/my-repo",
  "timeoutSec": 1200
}
```

- `-p`:headless 单次执行,输出到 stdout 后退出。
- `--continue`:延续当前目录下最近的 headless 会话。
- `--yolo`:允许写文件与执行命令(headless 默认禁止)。保守做法是去掉它,只读问答。
- 换新会话:`/new` 前缀会被桥接翻译为"去掉 `--continue`"。

手动验证:

```bash
echo "只回复两个字:收到" | cmdc -p --skip-onboarding
```

---

## Claude Code

```json
{
  "command": "claude",
  "args": ["-p", "--continue", "--dangerously-skip-permissions"],
  "inputMode": "stdin",
  "cwd": "/Users/you/project",
  "timeoutSec": 1200
}
```

- `-p`:打印模式。
- `--continue`(`-c`):继续最近一次会话。
- `--dangerously-skip-permissions`:跳过所有确认;更保守的替代:
  `--permission-mode acceptEdits` 或 `--permission-mode plan`。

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
- "继续会话"依赖各 Agent 自己的会话存储。Command Code 只续同目录下的 headless 会话;
  Claude Code / Codex 同样按工作目录区分。
- 想每次全新:`/new 你的问题`。

---

## 超时与输出

- `timeoutSec`:超时后桥接会杀掉整个进程树,并回复失败原因。
- 输出上限 2 MB;飞书按 `replyChunkSize` 自动分条。
- Agent 的 stderr 只在失败时取末尾 1500 字符回传,避免刷屏。
