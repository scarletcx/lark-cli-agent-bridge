# lark-cli-agent-bridge

用飞书私聊远程驱动你本机的 AI Agent(Command Code / Claude Code / Codex 等)。

在飞书里给机器人发一句自然语言,消息经飞书长连接到达本机,交给本地 Agent CLI 执行,
结果再以机器人身份回到飞书会话。无需公网 IP、无需开放端口、无需部署服务器。

作者:**何超**

---

## 目录

- [工作原理](#工作原理)
- [前置条件](#前置条件)
- [第一步:安装 lark-cli](#第一步安装-lark-cli)
- [第二步:创建飞书应用并授权](#第二步创建飞书应用并授权)
- [第三步:开通事件订阅](#第三步开通事件订阅)
- [第四步:安装并确认本地 Agent](#第四步安装并确认本地-agent)
- [第五步:部署本仓库](#第五步部署本仓库)
- [第六步:启动与开机自启](#第六步启动与开机自启)
- [第七步:在飞书里测试](#第七步在飞书里测试)
- [适配不同的 Agent](#适配不同的-agent)
- [常见问题](#常见问题)
- [安全须知](#安全须知)
- [目录结构](#目录结构)

---

## 工作原理

```text
飞书私聊
   │  (你发一句话)
   ▼
飞书开放平台  ──长连接(WebSocket)──►  lark-cli event consume im.message.receive_v1
                                          │  NDJSON 事件
                                          ▼
                                   bridge.mjs(本仓库)
                                          │  stdin 写入 prompt
                                          ▼
                        本地 Agent CLI(cmdc / claude / codex / 任意命令)
                                          │  stdout 结果
                                          ▼
                           lark-cli im +messages-send --as bot
                                          │
                                          ▼
                                     飞书私聊回复
```

特点:

- **零入站端口**:飞书事件走 WebSocket 长连接,本机主动外连。
- **Agent 可插拔**:桥接不关心你用什么 Agent,只负责"收消息 → 调命令 → 回消息"。
- **按用户隔离会话**:每个飞书用户可以各自延续自己的对话上下文,互不串台;`/new` 只重置自己的会话。
- **并发可控**:同一用户内部串行,不同用户之间最多同时跑 `globalMax` 个(默认 2),排队时回复"前面还有 N 条"。
- **工作目录隔离**:支持 git worktree 或按用户复制工作目录,避免多人同时改同一份文件。
- **白名单**:只允许你指定的飞书账号(open_id)私聊驱动,防止他人借用。
- **跨平台**:Windows(计划任务)、Linux(systemd user)、macOS(launchd)均有启动脚本。

---

## 前置条件

| 依赖 | 说明 |
|---|---|
| Node.js ≥ 18 | 桥接程序运行时(无第三方依赖) |
| lark-cli | 飞书官方 CLI,负责鉴权、事件订阅、发消息 |
| 飞书账号 | 个人版或企业版均可;企业版部分权限需要管理员审核 |
| 一个本地 Agent CLI | Command Code(`cmdc`)、Claude Code(`claude`)、Codex(`codex`)等 |

---

## 第一步:安装 lark-cli

仓库:https://github.com/larksuite/cli

```bash
# 官方安装器(npm 分发,会自动安装 CLI 与 24+ 个 Agent Skills)
npx @larksuite/cli@latest install
```

验证:

```bash
lark-cli --version
```

> **Windows 提示**:如果 PowerShell 执行策略为 Restricted,直接敲 `lark-cli` 会因加载
> `lark-cli.ps1` 被拦截。改用 `lark-cli.cmd --version`,或执行一次:
> `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`

---

## 第二步:创建飞书应用并授权

```bash
# 1) 创建/绑定应用(引导式,会打开浏览器)
lark-cli config init --new

# 2) 登录并申请推荐权限(会给出授权链接 / 二维码)
lark-cli auth login --recommend

# 3) 查看状态
lark-cli auth status
```

说明:

- `config init --new` 会自动创建一个自建应用,应用名可自定义,默认形如「xxx的飞书CLI」。
- `auth login --recommend` 申请的权限覆盖消息、云文档、多维表格、日历、任务、审批、邮件、
  妙记、OKR 等常用域,足够本桥接使用。
- **企业租户**:敏感权限需要管理员在「飞书管理后台 → 应用管理 → 应用审核」批准,批准后
  重新执行一次 `auth login --recommend` 才会生效。
- 桥接只需要以下两项能力即可工作,权限申请失败也不影响最小可用:
  - `im:message.p2p_msg:readonly`(接收私聊消息,事件订阅要求)
  - `im:message:send_as_bot` / `im:message`(以机器人身份发消息)

---

## 第三步:开通事件订阅

打开 [飞书开放平台](https://open.feishu.cn/app) → 你的应用:

1. **添加应用能力 → 机器人**(否则别人无法私聊机器人)。
2. **事件与回调 → 事件配置**:
   - 订阅方式选择 **使用长连接接收事件**(无需填 URL)。
   - 添加事件 **接收消息 `im.message.receive_v1`**。
3. 发布版本(企业版需管理员审核通过)。

验证事件通道是否可用(15 秒后自动退出):

```bash
lark-cli event consume im.message.receive_v1 --timeout 15s --as bot
```

看到 `[event] ready event_key=im.message.receive_v1` 和 `[source] feishu-websocket: connected`
即表示长连接正常。

---

## 第四步:安装并确认本地 Agent

以 Command Code 为例:

```bash
npm i -g command-code@latest
cmdc -p --skip-onboarding "只回复两个字:收到"
```

其他 Agent 见[适配不同的 Agent](#适配不同的-agent)。

---

## 第五步:部署本仓库

```bash
git clone https://github.com/<你的账号>/lark-cli-agent-bridge.git
cd lark-cli-agent-bridge
```

创建配置(本仓库只提交示例配置,真实配置不要提交):

```bash
cp bridge/config.example.json bridge/config.json
```

编辑 `bridge/config.json`:

```json
{
  "larkCli": "lark-cli",
  "agent": {
    "command": "cmdc",
    "args": ["-p", "--yolo", "--skip-onboarding", "--verbose"],
    "inputMode": "stdin",
    "cwd": "D:/project",
    "timeoutSec": 3600
  },
  "session": {
    "enabled": true,
    "resumeArgs": ["--resume", "{sessionId}"],
    "captureRegex": "session:\\s*([0-9a-fA-F-]{8,})",
    "invalidRegex": "(session|resume).*(not found|invalid|unknown|does not exist|不存在|无效)"
  },
  "concurrency": {
    "globalMax": 2
  },
  "queue": {
    "feedback": true
  },
  "workspace": {
    "mode": "auto",
    "base": "",
    "exclude": ["node_modules", ".git", "bridge", "feishu-bridge"]
  },
  "allowedUsers": ["ou_你的open_id"],
  "allowGroupChats": false,
  "ackText": "⏳ 处理中…",
  "replyChunkSize": 3500
}
```

关键字段:

| 字段 | 说明 |
|---|---|
| `agent.command` | Agent 可执行文件,需在 PATH 中或用绝对路径 |
| `agent.args` | 固定参数;`inputMode=stdin` 时 prompt 通过标准输入传入 |
| `agent.inputMode` | `stdin`(推荐,无引号/转义问题)或 `arg`(用 `{prompt}` 占位符) |
| `agent.cwd` | Agent 的工作目录,决定它能操作哪个项目 |
| `allowedUsers` | 允许驱动它的飞书用户 open_id;可从桥接日志里第一次收到的 `sender_id` 获取 |
| `allowGroupChats` | 是否允许群聊(默认关闭;群聊需 @ 机器人) |
| `session.enabled` | 开启按用户隔离的会话延续;关闭则每条消息都是全新会话 |
| `session.resumeArgs` | 继续会话的参数模板,`{sessionId}` 会被替换为该用户的会话 id |
| `session.captureRegex` | 从 Agent 输出里抓取会话 id 的正则(第 1 个捕获组),用于首次创建会话后记录 |
| `session.invalidRegex` | 可选项;续会话失败且 stderr 命中该正则时,自动丢弃旧会话并重开 |
| `agent.timeoutSec` | 单条请求超时,默认 3600(1 小时);超时会杀掉整个进程树 |
| `concurrency.globalMax` | 全局同时运行的任务数,默认 2;同一用户的任务始终串行 |
| `queue.feedback` | 排队时是否回复"前面还有 N 条",默认开启 |
| `workspace.mode` | `auto` / `worktree` / `copy` / `shared`,见下方"并发与工作目录隔离" |
| `workspace.base` | worktree 或副本的存放目录;留空时默认放在 `agent.cwd` 同级 |

> 获取自己的 open_id:`lark-cli auth status` 输出里的 `openId` 即当前登录用户。
>
> 会话映射保存在 `bridge/sessions.json`(已 gitignore),重启桥接不会丢失;想给某个用户
> 换新会话,让他发 `/new` 即可。

---

## 第六步:启动与开机自启

### Windows

```powershell
# 启动(幂等,已在运行则跳过)
.\scripts\windows\start-bridge.cmd

# 注册登录自启计划任务(登录后 30 秒启动)
powershell -ExecutionPolicy Bypass -File .\scripts\windows\register-scheduled-task.ps1

# 停止
.\scripts\windows\stop-bridge.cmd
```

启动脚本会为每个仓库目录生成唯一实例 tag,重复执行不会产生多个桥接进程(多实例会导致
同一条飞书消息被回复多次);停止脚本只清理本仓库的实例。

### Linux(systemd user)

```bash
bash scripts/linux/install-systemd.sh
systemctl --user status lark-agent-bridge
loginctl enable-linger "$USER"   # 未登录时也保持运行
```

### macOS(launchd)

```bash
bash scripts/macos/install-launchd.sh
launchctl list | grep lark-agent-bridge
```

启动后检查日志 `bridge/bridge.log`,应出现:

```text
[consumer] [event] ready event_key=im.message.receive_v1
[consumer] [source] feishu-websocket: connected
```

---

## 第七步:在飞书里测试

1. 飞书搜索你的机器人名称,打开私聊。
2. 发一句:`你好,报一下当前工作目录`。
3. 机器人先回 `⏳ 处理中…`,随后返回 Agent 的执行结果。

常用约定:

| 输入 | 行为 |
|---|---|
| 普通文本 | 延续**你自己**的会话(按 `sender_id` 隔离) |
| `/new` | 清空你自己的会话映射,下一条消息从全新会话开始 |
| `/new <内容>` | 清空后立即用新会话执行这条内容 |

> 为什么会话要按用户隔离:桥接通常被多人共用,如果所有消息共用一个 `--continue`,后一个
> 使用者会继承前一个人的上下文,造成信息泄露。桥接现在为每个 `sender_id` 保存独立的
> session id,并用各 Agent 的"继续会话"参数恢复。

---

## 并发与工作目录隔离

**调度模型**

```text
用户 A 消息 ─► A 队列 ─┐
用户 B 消息 ─► B 队列 ─┼─► 全局并发上限 globalMax(默认 2)
用户 C 消息 ─► C 队列 ─┘
```

- 同一用户内部严格串行,保证会话不会被并发写坏;
- 不同用户之间按 `globalMax` 并行;
- 排队的消息会先收到 `🕒 前面还有 N 条,排队中…`;
- 每条请求独立计时,`agent.timeoutSec` 到点即杀进程树,不会拖住整个队列。

**工作目录模式**

| mode | 行为 | 适用场景 |
|---|---|---|
| `auto`(默认) | `agent.cwd` 是 git 仓库 → worktree;否则 → 目录副本 | 大多数情况 |
| `worktree` | `git worktree add --detach` 到 `base/<用户>` | 同一仓库多人并行开发 |
| `copy` | 首次为每个用户复制 `agent.cwd`(可排除目录) | 非 git 项目 |
| `shared` | 所有人共用一个目录 | 单人使用,或只读问答 |

> 注意:工作目录隔离解决的是"两个人同时改文件互相覆盖";它不是安全沙箱。如果 Agent 以
> `--yolo` 运行,它仍然可以通过绝对路径访问机器上的任何文件。

---

## 适配不同的 Agent

桥接只依赖三件事:**stdin 传 prompt、stdout 拿结果、参数里指定放行与会话策略**。
下表是常见 Agent 的推荐参数(以本机 `--help` 为准,版本差异较大):

| Agent | args 示例 | 会话参数 |
|---|---|---|
| Command Code | `["-p","--yolo","--skip-onboarding","--verbose"]` | `["--resume","{sessionId}"]`,id 来自 stderr 的 `session: <uuid>` |
| Claude Code | `["-p","--dangerously-skip-permissions"]` | `["--resume","{sessionId}"]`(id 需另行捕获,可关闭 session) |
| Codex CLI | `["exec","-"]` | 视版本,自行填写 |
| 任意脚本 | 自定义 | 只要能读 stdin、输出 stdout 即可接入 |

安全性由弱到强:`只读模式` < `自动接受编辑` < `完全放行(--yolo)`。建议先用保守模式跑通,
再按需要放开。

如果某个 CLI 只接受命令行传参而不读 stdin,把 `inputMode` 改成 `arg`,并在 `args` 里用
`{prompt}` 占位,例如:

```json
{ "args": ["exec", "{prompt}"] }
```

---

## 常见问题

**1. 飞书发消息,日志里没有事件**

- 检查开放平台是否已添加事件 `im.message.receive_v1`,并选择了「长连接」订阅方式。
- 检查应用版本是否已发布/审核通过。
- 用 `lark-cli event consume im.message.receive_v1 --timeout 15s --as bot` 单独验证。

**2. 报 `missing_scope`**

错误体里会直接给出缺失的 scope 名,例如:

```json
{"ok":false,"error":{"subtype":"missing_scope","missing_scopes":["calendar:calendar.event:read"]}}
```

补申请:

```bash
lark-cli auth login --scope "calendar:calendar.event:read" --no-wait
```

企业租户需要管理员审批,批准后重新授权。

**3. 机器人收到消息但不回复**

- 看 `bridge/bridge.log` 是否有 `recv msg_id=...`,没有说明事件没到。
- 有 `recv` 但无 `done`,说明 Agent 命令卡住或超时,看日志里的 exit code 与 stderr 末尾。
- 确认 `allowedUsers` 里包含你的 open_id(日志会打印 `skip non-allowlisted sender=...`)。

**4. Windows 下提示找不到 `cmdc` / `lark-cli`**

把完整路径写进 `config.json`,例如
`"C:\\Users\\<你>\\AppData\\Roaming\\npm\\cmdc.cmd"`。

**5. 回复被截断**

飞书单条文本有长度限制,桥接会按 `replyChunkSize` 自动分条发送。发送时内容通过 **stdin**
传给 `lark-cli ... --text -`,不会因为消息里的换行在命令行层被截断;如果你的平台出现只收到
第一行的情况,请确认没有把 `--text` 改成行内字符串传参。

---

## 安全须知

- 桥接会让飞书消息在你本机执行任意命令。**务必**配置 `allowedUsers`,并保持机器人私聊专用,
  不要拉进公开群。
- `--yolo` / `--dangerously-skip-permissions` 会跳过全部确认,请只在受信任的机器上使用。
- `bridge/config.json`、`bridge/bridge.log` 已加入 `.gitignore`,不要提交真实 open_id、日志和凭据。
- lark-cli 的凭据存放在系统钥匙串/本地配置中,本仓库不接触令牌。
- 建议定期检查 `lark-cli auth status`,不使用时可 `lark-cli auth logout` 或 `lark-cli event stop`。

---

## 目录结构

```text
lark-cli-agent-bridge/
├── README.md                       # 本文档
├── LICENSE                         # MIT
├── .gitignore
├── bridge/
│   ├── bridge.mjs                  # 桥接主程序(零依赖)
│   ├── config.example.json         # 配置示例
│   └── sessions.json               # 运行时生成的用户会话映射(已 gitignore)
├── scripts/
│   ├── windows/
│   │   ├── start-bridge.ps1        # 启动(幂等,单实例)
│   │   ├── start-bridge.cmd
│   │   ├── stop-bridge.ps1         # 停止(按实例 tag 清理,不会误杀其他实例)
│   │   ├── stop-bridge.cmd
│   │   └── register-scheduled-task.ps1
│   ├── linux/
│   │   ├── install-systemd.sh
│   │   └── lark-agent-bridge.service
│   └── macos/
│       ├── install-launchd.sh
│       └── com.hechao.lark-agent-bridge.plist
└── docs/
    └── agents.md                   # Agent 适配补充说明
```

---

MIT License © 何超
