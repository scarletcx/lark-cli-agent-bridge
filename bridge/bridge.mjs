#!/usr/bin/env node
/**
 * lark-cli-agent-bridge
 * 飞书私聊 -> 本地 AI Agent -> 飞书回复
 *
 * 特性:
 * - 按用户串行队列 + 全局并发上限
 * - 每个用户独立的 Agent 工作目录(git worktree 或目录副本)
 * - 按用户隔离的会话续聊(--resume,可配置)
 * - 单请求超时、长消息分条、排队位置提示
 *
 * 零第三方依赖,Node.js >= 18。
 * 配置: bridge/config.json(参考 config.example.json)
 */
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.LARK_BRIDGE_CONFIG || path.join(__dirname, 'config.json');
const LOG_PATH = path.join(__dirname, 'bridge.log');
const SESSIONS_PATH = path.join(__dirname, 'sessions.json');
const START_MS = Date.now();
const SEEN = new Set();
const MAX_SEEN = 5000;
const MAX_OUTPUT = 2 * 1024 * 1024;

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`[bridge] 缺少配置文件: ${CONFIG_PATH}`);
    console.error('[bridge] 请先 cp bridge/config.example.json bridge/config.json 并填写。');
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  cfg.larkCli = process.env.LARK_CLI || cfg.larkCli || 'lark-cli';
  cfg.agent = cfg.agent || {};
  cfg.agent.command = process.env.AGENT_COMMAND || cfg.agent.command || 'cmdc';
  cfg.agent.args = cfg.agent.args || ['-p'];
  cfg.agent.inputMode = cfg.agent.inputMode || 'stdin';
  cfg.agent.cwd = cfg.agent.cwd || process.cwd();
  cfg.agent.timeoutSec = Number(cfg.agent.timeoutSec || 3600);
  cfg.allowedUsers = cfg.allowedUsers || [];
  cfg.allowGroupChats = !!cfg.allowGroupChats;
  cfg.ackText = cfg.ackText === undefined ? '⏳ 处理中…' : cfg.ackText;
  cfg.replyChunkSize = Number(cfg.replyChunkSize || 3500);
  cfg.session = cfg.session || {};
  cfg.session.enabled = !!cfg.session.enabled;
  cfg.session.resumeArgs = cfg.session.resumeArgs || [];
  cfg.session.captureRegex = cfg.session.captureRegex || null;
  cfg.session.invalidRegex = cfg.session.invalidRegex || null;
  cfg.concurrency = cfg.concurrency || {};
  cfg.concurrency.globalMax = Math.max(1, Number(cfg.concurrency.globalMax || 2));
  cfg.queue = cfg.queue || {};
  cfg.queue.feedback = cfg.queue.feedback !== false;
  cfg.workspace = cfg.workspace || {};
  cfg.workspace.mode = cfg.workspace.mode || 'auto';
  cfg.workspace.exclude = cfg.workspace.exclude || ['node_modules', '.git', 'bridge'];
  cfg.workspace.base = cfg.workspace.base || '';
  return cfg;
}

const config = loadConfig();

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch {}
}

function shortId(senderId) {
  return String(senderId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-12) || 'anon';
}

function loadSessions() {
  try { return JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8')); } catch { return {}; }
}

function saveSessions(map) {
  try { fs.writeFileSync(SESSIONS_PATH, JSON.stringify(map, null, 2)); } catch (e) { log('save sessions failed: ' + e.message); }
}

const sessions = loadSessions();

function isWindowsCmd(command) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
}

function spawnCommand(command, args, options = {}) {
  if (isWindowsCmd(command) || (process.platform === 'win32' && !path.isAbsolute(command))) {
    return spawn('cmd.exe', ['/c', command, ...args], { windowsHide: true, ...options });
  }
  return spawn(command, args, { windowsHide: true, ...options });
}

function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {}
}

function runProcess(command, args, { input, timeoutMs = 0, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnCommand(command, args, { cwd });
    } catch (e) {
      return resolve({ code: -1, out: '', err: String(e) });
    }
    let out = '';
    let err = '';
    let timer = null;

    child.stdout.on('data', (d) => { if (out.length < MAX_OUTPUT) out += d.toString(); });
    child.stderr.on('data', (d) => { if (err.length < MAX_OUTPUT) err += d.toString(); });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, out, err: err + String(e) });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out, err });
    });

    if (input !== undefined) { child.stdin.write(input); child.stdin.end(); }
    if (timeoutMs > 0) timer = setTimeout(() => killTree(child), timeoutMs);
  });
}

function spawnSyncSafe(exe, args) {
  try {
    const r = spawnSync(exe, args, { windowsHide: true, encoding: 'utf8' });
    return { code: r.status === null ? -1 : r.status, out: r.stdout || '', err: r.stderr || '' };
  } catch (e) {
    return { code: -1, out: '', err: String(e) };
  }
}

function isGitRepo(dir) {
  const r = spawnSyncSafe('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree']);
  return r.code === 0 && r.out.trim() === 'true';
}

function splitMessage(text, size) {
  const chunks = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.6) cut = size;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) chunks.push(rest);
  return chunks.length ? chunks : [''];
}

async function sendToChat(chatId, text) {
  const chunks = splitMessage(text, config.replyChunkSize);
  for (let i = 0; i < chunks.length; i++) {
    const prefix = chunks.length > 1 ? `(${i + 1}/${chunks.length}) ` : '';
    const r = await runProcess(
      config.larkCli,
      ['im', '+messages-send', '--as', 'bot', '--chat-id', chatId, '--text', '-'],
      { input: prefix + chunks[i], timeoutMs: 60000, cwd: __dirname }
    );
    if (r.code !== 0) log(`send failed chat=${chatId}: ${(r.err || r.out).slice(0, 300)}`);
  }
}

const workspaceCache = new Map();

function defaultBase(kind) {
  const root = path.resolve(config.agent.cwd);
  const parent = path.dirname(root);
  const name = path.basename(root);
  return path.join(parent, kind === 'worktree' ? `${name}-worktrees` : `${name}-users`);
}

function ensureWorkspace(senderId) {
  const cached = workspaceCache.get(senderId);
  if (cached) return cached;

  const short = shortId(senderId);
  const root = path.resolve(config.agent.cwd);
  let mode = config.workspace.mode;
  if (mode === 'auto') mode = isGitRepo(root) ? 'worktree' : 'copy';
  if (mode === 'shared') { workspaceCache.set(senderId, root); return root; }

  let dest = null;
  if (mode === 'worktree') {
    const base = config.workspace.base || defaultBase('worktree');
    dest = path.join(base, short);
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(base, { recursive: true });
      const r = spawnSyncSafe('git', ['-C', root, 'worktree', 'add', '--detach', dest]);
      if (r.code !== 0) {
        log(`worktree 创建失败(${r.err.slice(0, 160)}),回退为目录副本`);
        dest = null;
      }
    }
  }

  if (!dest) {
    const base = config.workspace.base || defaultBase('copy');
    dest = path.join(base, short);
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
      const exclude = new Set(config.workspace.exclude || []);
      fs.cpSync(root, dest, {
        recursive: true,
        filter: (src) => !exclude.has(path.basename(src)),
      });
      log(`workspace 副本已创建: ${dest}`);
    }
  }

  log(`workspace for ${short} -> ${dest}`);
  workspaceCache.set(senderId, dest);
  return dest;
}

let running = 0;
const slotWaiters = [];
function acquireSlot() {
  return new Promise((resolve) => {
    if (running < config.concurrency.globalMax) { running++; resolve(); }
    else slotWaiters.push(resolve);
  });
}
function releaseSlot() {
  const next = slotWaiters.shift();
  if (next) next();
  else running--;
}

const userChains = new Map();
const userPending = new Map();

function enqueueForUser(senderId, task) {
  const prev = userChains.get(senderId) || Promise.resolve();
  const next = prev.then(task).catch((e) => log('handler error: ' + (e && e.stack ? e.stack : e)));
  userChains.set(senderId, next);
  next.finally(() => { if (userChains.get(senderId) === next) userChains.delete(senderId); });
}

function buildAgentArgs(prompt, extraArgs = []) {
  const args = [...config.agent.args, ...extraArgs];
  if (config.agent.inputMode === 'arg') {
    const i = args.findIndex((a) => a.includes('{prompt}'));
    if (i >= 0) args[i] = args[i].replace('{prompt}', prompt);
    else args.push(prompt);
  }
  return args;
}

function resumeArgsFor(sessionId) {
  return config.session.resumeArgs.map((a) => a.replace('{sessionId}', sessionId));
}

async function runAgent(senderId, prompt, forceNew, cwd) {
  const entry = sessions[senderId];
  const sid = entry && entry.cwd === cwd ? entry.sessionId : null;
  if (entry && entry.cwd !== cwd) { delete sessions[senderId]; saveSessions(sessions); }

  const options = () => ({
    input: config.agent.inputMode === 'stdin' ? prompt : undefined,
    timeoutMs: config.agent.timeoutSec * 1000,
    cwd,
  });

  if (config.session.enabled && sid && !forceNew) {
    const r = await runProcess(config.agent.command, buildAgentArgs(prompt, resumeArgsFor(sid)), options());
    if (r.code === 0) return { ...r, sessionUsed: sid };
    const invalid = config.session.invalidRegex && new RegExp(config.session.invalidRegex, 'i').test(r.err || '');
    if (!invalid) return { ...r, sessionUsed: sid };
    log(`resume rejected for ${shortId(senderId)}, starting fresh`);
    delete sessions[senderId];
    saveSessions(sessions);
  }

  const r = await runProcess(config.agent.command, buildAgentArgs(prompt), options());
  if (config.session.enabled && config.session.captureRegex) {
    const m = new RegExp(config.session.captureRegex).exec(`${r.err || ''}\n${r.out || ''}`);
    if (m && m[1]) {
      sessions[senderId] = { sessionId: m[1], cwd };
      saveSessions(sessions);
      log(`session for ${shortId(senderId)} -> ${m[1].slice(0, 8)}`);
      return { ...r, sessionUsed: m[1] };
    }
  }
  return { ...r, sessionUsed: null };
}

async function handleMessage(ev) {
  const senderId = ev.sender_id;
  const text = (ev.content || '').trim();
  const chatId = ev.chat_id;
  if (!text || !chatId) return;

  log(`recv msg_id=${ev.message_id} sender=${shortId(senderId)} chat=${chatId} type=${ev.chat_type} text=${JSON.stringify(text.slice(0, 120))}`);

  if (text === '/new' || text === '/reset') {
    delete sessions[senderId];
    saveSessions(sessions);
    await sendToChat(chatId, '已为你开启新会话。');
    return;
  }

  let prompt = text;
  let forceNew = false;
  if (prompt.startsWith('/new ')) {
    prompt = prompt.slice(5).trim();
    forceNew = true;
  }
  if (!prompt) return;

  const ahead = userPending.get(senderId) || 0;
  userPending.set(senderId, ahead + 1);
  if (config.queue.feedback) {
    if (ahead > 0) await sendToChat(chatId, `🕒 前面还有 ${ahead} 条,排队中…`);
    else if (config.ackText) await sendToChat(chatId, config.ackText);
  }

  enqueueForUser(senderId, async () => {
    await acquireSlot();
    try {
      const cwd = ensureWorkspace(senderId);
      const started = Date.now();
      const r = await runAgent(senderId, prompt, forceNew, cwd);
      const secs = ((Date.now() - started) / 1000).toFixed(1);

      let reply = (r.out || '').trim();
      if (!reply) {
        const e = (r.err || '').trim();
        reply = r.code === 0 ? '(无输出)' : `执行失败(exit ${r.code})\n${e.slice(-1500)}`;
      }
      log(`done msg_id=${ev.message_id} sender=${shortId(senderId)} session=${(r.sessionUsed || 'new').slice(0, 8)} exit=${r.code} in ${secs}s, reply ${reply.length} chars`);
      await sendToChat(chatId, reply);
    } finally {
      releaseSlot();
      const left = (userPending.get(senderId) || 1) - 1;
      if (left <= 0) userPending.delete(senderId); else userPending.set(senderId, left);
    }
  });
}

let consumer = null;
let stopping = false;

function acceptEvent(ev) {
  if (!ev || ev.type !== 'im.message.receive_v1') return false;
  if (ev.sender_type !== 'user') return false;
  if (!config.allowedUsers.includes(ev.sender_id)) {
    log(`skip non-allowlisted sender=${ev.sender_id}`);
    return false;
  }
  if (!config.allowGroupChats && ev.chat_type !== 'p2p') {
    log(`skip non-p2p chat=${ev.chat_id}`);
    return false;
  }
  if (ev.message_id && SEEN.has(ev.message_id)) return false;
  if (ev.message_id) {
    SEEN.add(ev.message_id);
    if (SEEN.size > MAX_SEEN) SEEN.delete(SEEN.values().next().value);
  }
  const created = Number(ev.create_time || 0);
  if (created && created < START_MS - 30000) return false;
  return true;
}

function startConsumer() {
  if (stopping) return;
  consumer = spawnCommand(config.larkCli, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'], {
    cwd: __dirname,
  });

  createInterface({ input: consumer.stdout }).on('line', (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (acceptEvent(ev)) handleMessage(ev).catch((e) => log('handle error: ' + (e && e.stack ? e.stack : e)));
  });

  consumer.stderr.on('data', (d) => {
    for (const line of d.toString().split('\n')) {
      if (line.trim()) log('[consumer] ' + line.trim());
    }
  });

  consumer.on('close', (code) => {
    if (stopping) return;
    log(`[consumer] exited code=${code}, restarting in 5s`);
    setTimeout(startConsumer, 5000);
  });

  log('[consumer] started');
}

process.on('SIGINT', () => { stopping = true; killTree(consumer); process.exit(0); });
process.on('SIGTERM', () => { stopping = true; killTree(consumer); process.exit(0); });

log(`bridge starting: agent=${config.agent.command}, input=${config.agent.inputMode}, cwd=${config.agent.cwd}, ` +
  `concurrency=${config.concurrency.globalMax}, timeout=${config.agent.timeoutSec}s, ` +
  `workspace=${config.workspace.mode}, sessions=${config.session.enabled ? 'on' : 'off'}`);
if (!config.allowedUsers.length) log('WARNING: allowedUsers 为空,所有消息都会被忽略');
startConsumer();
