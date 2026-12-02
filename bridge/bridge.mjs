#!/usr/bin/env node
/**
 * lark-cli-agent-bridge
 * 飞书私聊 -> 本地 AI Agent -> 飞书回复
 *
 * 零第三方依赖,Node.js >= 18。
 * 配置: bridge/config.json(参考 config.example.json)
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.LARK_BRIDGE_CONFIG || path.join(__dirname, 'config.json');
const LOG_PATH = path.join(__dirname, 'bridge.log');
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
  cfg.agent.timeoutSec = Number(cfg.agent.timeoutSec || 1200);
  cfg.allowedUsers = cfg.allowedUsers || [];
  cfg.allowGroupChats = !!cfg.allowGroupChats;
  cfg.ackText = cfg.ackText === undefined ? '⏳ 处理中…' : cfg.ackText;
  cfg.replyChunkSize = Number(cfg.replyChunkSize || 3500);
  cfg.session = cfg.session || {};
  cfg.session.enabled = !!cfg.session.enabled;
  cfg.session.resumeArgs = cfg.session.resumeArgs || [];
  cfg.session.captureRegex = cfg.session.captureRegex || null;
  cfg.session.invalidRegex = cfg.session.invalidRegex || null;
  return cfg;
}

const config = loadConfig();

const SESSIONS_PATH = path.join(__dirname, 'sessions.json');

function loadSessions() {
  try { return JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8')); } catch { return {}; }
}

function saveSessions(map) {
  try { fs.writeFileSync(SESSIONS_PATH, JSON.stringify(map, null, 2)); } catch (e) { log('save sessions failed: ' + e.message); }
}

const sessions = loadSessions();

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch {}
}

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

    child.stdout.on('data', (d) => {
      if (out.length < MAX_OUTPUT) out += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (err.length < MAX_OUTPUT) err += d.toString();
    });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, out, err: err + String(e) });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out, err });
    });

    if (input !== undefined) {
      child.stdin.write(input);
      child.stdin.end();
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => killTree(child), timeoutMs);
    }
  });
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

async function runAgent(senderId, prompt, forceNew) {
  const sid = sessions[senderId];
  const agentOptions = () => ({
    input: config.agent.inputMode === 'stdin' ? prompt : undefined,
    timeoutMs: config.agent.timeoutSec * 1000,
    cwd: config.agent.cwd,
  });

  if (config.session.enabled && sid && !forceNew) {
    const r = await runProcess(config.agent.command, buildAgentArgs(prompt, resumeArgsFor(sid)), agentOptions());
    if (r.code === 0) return { ...r, sessionUsed: sid };
    const invalid = config.session.invalidRegex && new RegExp(config.session.invalidRegex, 'i').test(r.err || '');
    if (!invalid) return { ...r, sessionUsed: sid };
    log(`resume rejected for ${senderId.slice(0, 12)}..., starting fresh`);
    delete sessions[senderId];
    saveSessions(sessions);
  }

  const r = await runProcess(config.agent.command, buildAgentArgs(prompt), agentOptions());
  if (config.session.enabled && config.session.captureRegex) {
    const m = new RegExp(config.session.captureRegex).exec(`${r.err || ''}\n${r.out || ''}`);
    if (m && m[1]) {
      sessions[senderId] = m[1];
      saveSessions(sessions);
      log(`session for ${senderId.slice(0, 12)}... -> ${m[1].slice(0, 8)}`);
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

  log(`recv msg_id=${ev.message_id} sender=${senderId.slice(0, 12)}... chat=${chatId} type=${ev.chat_type} text=${JSON.stringify(text.slice(0, 120))}`);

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

  if (config.ackText) await sendToChat(chatId, config.ackText);

  const started = Date.now();
  const r = await runAgent(senderId, prompt, forceNew);
  const secs = ((Date.now() - started) / 1000).toFixed(1);

  let reply = (r.out || '').trim();
  if (!reply) {
    const e = (r.err || '').trim();
    reply = r.code === 0 ? '(无输出)' : `执行失败(exit ${r.code})\n${e.slice(-1500)}`;
  }
  log(`done msg_id=${ev.message_id} sender=${senderId.slice(0, 12)}... session=${(r.sessionUsed || 'new').slice(0, 8)} exit=${r.code} in ${secs}s, reply ${reply.length} chars`);
  await sendToChat(chatId, reply);
}

let chain = Promise.resolve();
let consumer = null;
let stopping = false;

function enqueue(fn) {
  chain = chain.then(fn).catch((e) => log('handler error: ' + (e && e.stack ? e.stack : e)));
}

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
    if (acceptEvent(ev)) enqueue(() => handleMessage(ev));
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

process.on('SIGINT', () => {
  stopping = true;
  killTree(consumer);
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopping = true;
  killTree(consumer);
  process.exit(0);
});

log(`bridge starting, config=${CONFIG_PATH}, agent=${config.agent.command} (${config.agent.inputMode}), cwd=${config.agent.cwd}`);
if (!config.allowedUsers.length) log('WARNING: allowedUsers 为空,所有消息都会被忽略');
startConsumer();
