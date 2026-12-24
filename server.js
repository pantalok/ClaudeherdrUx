#!/usr/bin/env node
// Local browser front end for the Claude Code CLI.
// Each topic is one `claude` process in headless stream-json mode, so it uses the
// same login, settings, skills, MCP servers and tools as the terminal CLI.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { StringDecoder } = require('string_decoder');

const PORT = Number(process.env.PORT) || 4517;
const HOST = '127.0.0.1';
const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const HERDX = process.env.HERDX_BIN || 'herdx';
const HERDR = process.env.HERDR_BIN || 'herdr';
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const DEFAULT_CWD = process.env.CLAUDEHERDRUX_CWD || path.join(ROOT, 'workspace');
const INDEX = path.join(DATA, 'index.json');
const IDLE_MS = 20 * 60 * 1000;
const MODES = ['default', 'acceptEdits', 'plan'];

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(DEFAULT_CWD, { recursive: true });

/** id -> { meta, proc, procKey, busy, pending: Map, allow: Set, clients: Set, lastUsed } */
const convs = new Map();
let commands = [];

try {
  for (const meta of JSON.parse(fs.readFileSync(INDEX, 'utf8'))) convs.set(meta.id, fresh(meta));
  // Every topic has a short number, used in its name (Topics-<folder>-<number>).
  let n = Math.max(0, ...[...convs.values()].map((c) => c.meta.n || 0));
  for (const c of [...convs.values()].sort((a, b) => a.meta.created - b.meta.created)) if (!c.meta.n) c.meta.n = ++n;
} catch {}

function fresh(meta) {
  return { meta, proc: null, procKey: '', busy: false, queue: [], pending: new Map(), allow: new Set(), clients: new Set(), lastUsed: Date.now() };
}
function saveIndex() {
  fs.writeFileSync(INDEX, JSON.stringify([...convs.values()].map((c) => c.meta), null, 1));
}
const logFile = (id) => path.join(DATA, id + '.jsonl');
function readLog(id) {
  try {
    return fs.readFileSync(logFile(id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function emit(conv, ev, persist) {
  if (persist) fs.appendFileSync(logFile(conv.meta.id), JSON.stringify(ev) + '\n');
  const line = 'data: ' + JSON.stringify(ev) + '\n\n';
  for (const res of conv.clients) res.write(line);
  if (OVERVIEW_EVENTS.has(ev.t)) pushOverview();
}

function toProc(conv, obj) {
  if (conv.proc && conv.proc.stdin.writable) conv.proc.stdin.write(JSON.stringify(obj) + '\n');
}

function stopProc(conv) {
  const proc = conv.proc;
  if (!proc) return;
  conv.proc = null;
  try { proc.stdin.end(); } catch {}
  proc.kill();
}

function clearPending(conv) {
  for (const id of conv.pending.keys()) emit(conv, { t: 'permission_resolved', id }, false);
  conv.pending.clear();
}

function startProc(conv, mode, model) {
  const m = conv.meta;
  const args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', mode];
  if (model) args.push('--model', model);
  // Attached files are stored outside the topic's folder; let Claude read them without asking.
  const uploads = path.join(DATA, 'uploads', m.id);
  fs.mkdirSync(uploads, { recursive: true });
  args.push('--add-dir', uploads);
  args.push(m.started ? '--resume' : '--session-id', m.sessionId);

  const proc = spawn(CLAUDE, args, { cwd: m.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  conv.proc = proc;
  conv.procKey = mode + '|' + model;
  let buf = '';
  let err = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (conv.proc === proc) onEvent(conv, e);
    }
  });
  proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  const ended = (why) => {
    if (conv.proc !== proc) return;
    conv.proc = null;
    clearPending(conv);
    clearQueue(conv);
    if (conv.busy) {
      conv.busy = false;
      emit(conv, { t: 'error', text: why + (err.trim() ? '\n' + err.trim() : '') }, true);
    }
  };
  proc.on('error', (e) => ended('Could not start "' + CLAUDE + '": ' + e.message));
  proc.on('close', (code) => ended('Claude stopped unexpectedly (exit ' + code + ').'));
  proc.stdin.on('error', () => {});
}

function resultText(content, max = 20000) {
  let s = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((b) => (b.type === 'text' ? b.text : '[' + b.type + ']')).join('\n')
    : JSON.stringify(content);
  if (s.length > max) s = s.slice(0, max) + '\n… (' + (s.length - max) + ' more characters)';
  return s;
}

function onEvent(conv, e) {
  conv.lastUsed = Date.now();
  switch (e.type) {
    case 'system':
      if (e.subtype === 'init') {
        conv.meta.started = true;
        conv.meta.model = e.model;
        if (Array.isArray(e.slash_commands)) commands = e.slash_commands;
        saveIndex();
        emit(conv, { t: 'init', model: e.model, commands }, false);
      }
      break;
    case 'stream_event': {
      if (e.parent_tool_use_id) break;
      const ev = e.event || {};
      if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
        emit(conv, { t: 'delta', text: ev.delta.text }, false);
      } else if (ev.type === 'content_block_start' && ev.content_block) {
        const b = ev.content_block;
        if (b.type === 'tool_use') emit(conv, { t: 'status', text: 'Using ' + b.name }, false);
        else if (b.type === 'thinking') emit(conv, { t: 'status', text: 'Thinking' }, false);
      }
      break;
    }
    case 'assistant': {
      if (e.parent_tool_use_id) break;
      const blocks = [];
      for (const b of (e.message && e.message.content) || []) {
        if (b.type === 'text' && b.text) blocks.push({ type: 'text', text: b.text });
        else if (b.type === 'tool_use') blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
      }
      if (blocks.length) emit(conv, { t: 'assistant', blocks }, true);
      break;
    }
    case 'user': {
      if (e.parent_tool_use_id) break;
      const content = e.message && e.message.content;
      if (!Array.isArray(content)) break;
      for (const b of content) {
        if (b.type === 'tool_result') {
          emit(conv, { t: 'tool_result', id: b.tool_use_id, content: resultText(b.content), is_error: !!b.is_error }, true);
        }
      }
      break;
    }
    case 'control_request': {
      const r = e.request || {};
      if (r.subtype !== 'can_use_tool') {
        toProc(conv, { type: 'control_response', response: { subtype: 'error', request_id: e.request_id, error: 'Not supported by this host' } });
        break;
      }
      if (conv.allow.has(r.tool_name)) {
        answerPermission(conv, e.request_id, r.input, true);
        break;
      }
      const p = { t: 'permission', id: e.request_id, tool: r.tool_name, input: r.input, description: r.description || '' };
      conv.pending.set(e.request_id, p);
      emit(conv, p, false);
      break;
    }
    case 'control_cancel_request':
      if (conv.pending.delete(e.request_id)) emit(conv, { t: 'permission_resolved', id: e.request_id }, false);
      break;
    case 'result':
      conv.busy = false;
      clearTimeout(conv.killTimer);
      clearPending(conv);
      emit(conv, { t: 'result', error: !!e.is_error, text: e.is_error ? String(e.result || e.subtype || '') : '', cost: e.total_cost_usd, ms: e.duration_ms }, true);
      if (conv.queue.length) {
        const next = conv.queue.shift();
        queueChanged(conv);
        send(conv, next);
      }
      break;
  }
}

function answerPermission(conv, requestId, input, allow, message) {
  const response = allow
    ? { behavior: 'allow', updatedInput: input }
    : { behavior: 'deny', message: message || 'The user declined this action.' };
  toProc(conv, { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
}

// ---------- Attachments ----------
const UPLOADS = path.join(DATA, 'uploads');
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
// Saves pasted/dropped files under data/uploads/<owner>/ and returns [{ name, path, url, image }].
function saveFiles(owner, files) {
  if (!Array.isArray(files) || !files.length) return [];
  const dir = path.join(UPLOADS, owner);
  fs.mkdirSync(dir, { recursive: true });
  return files.slice(0, 10).map((f) => {
    const name = (String(f.name || 'file').replace(/[^\w.\- ]/g, '_').replace(/^\.+/, '').slice(-80)) || 'file';
    const stored = crypto.randomBytes(4).toString('hex') + '-' + name;
    const full = path.join(dir, stored);
    fs.writeFileSync(full, Buffer.from(String(f.data || ''), 'base64'));
    return { name, path: full, url: '/api/uploads/' + owner + '/' + encodeURIComponent(stored), image: path.extname(name).toLowerCase() in IMAGE_TYPES };
  });
}
function attachmentNote(files) {
  return files.map((f) => '\n\n[Attached ' + (f.image ? 'image' : 'file') + ': ' + f.path + ']').join('');
}

function queueChanged(conv) {
  emit(conv, { t: 'queue', items: conv.queue.map((q) => ({ text: q.text, files: q.files.length })) }, false);
}
// item: { text, files, mode, model }. While Claude is working, messages wait in a queue like in the CLI.
function send(conv, item) {
  if (!MODES.includes(item.mode)) item.mode = 'default';
  item.model = /^[\w.\-\[\]]{1,60}$/.test(item.model || '') ? item.model : '';
  if (conv.busy) {
    conv.queue.push(item);
    return queueChanged(conv);
  }
  const { text, files, mode, model } = item;
  if (conv.proc && conv.procKey !== mode + '|' + model) stopProc(conv);
  if (!conv.proc) startProc(conv, mode, model);
  conv.busy = true;
  conv.lastUsed = Date.now();
  conv.meta.updated = Date.now();
  if (!conv.meta.title) {
    conv.meta.title = (text || files.map((f) => f.name).join(', ')).replace(/\s+/g, ' ').trim().slice(0, 70);
    emit(conv, { t: 'meta', meta: conv.meta }, false);
  }
  saveIndex();
  emit(conv, { t: 'user', text, files: files.map(({ name, url, image }) => ({ name, url, image })) }, true);
  // Images go to Claude as real image blocks; anything else is saved to disk and named in the prompt.
  const content = [];
  const others = [];
  for (const f of files) {
    const size = fs.statSync(f.path).size;
    if (f.image && size < 5e6) content.push({ type: 'image', source: { type: 'base64', media_type: IMAGE_TYPES[path.extname(f.name).toLowerCase()], data: fs.readFileSync(f.path).toString('base64') } });
    else others.push(f);
  }
  const prompt = (text + attachmentNote(others)).trim();
  if (prompt) content.push({ type: 'text', text: prompt });
  toProc(conv, { type: 'user', message: { role: 'user', content: content.length === 1 && content[0].type === 'text' ? prompt : content } });
}
function clearQueue(conv) {
  if (!conv.queue.length) return;
  conv.queue = [];
  queueChanged(conv);
}

function interrupt(conv) {
  clearQueue(conv);
  if (!conv.busy || !conv.proc) return;
  toProc(conv, { type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'interrupt' } });
  clearTimeout(conv.killTimer);
  conv.killTimer = setTimeout(() => {
    if (!conv.busy) return;
    stopProc(conv);
    conv.busy = false;
    clearPending(conv);
    emit(conv, { t: 'result', error: true, text: 'Stopped.' }, true);
  }, 4000);
}

function remove(conv) {
  clearTimeout(conv.killTimer);
  stopProc(conv);
  for (const res of conv.clients) res.end();
  convs.delete(conv.meta.id);
  fs.rmSync(logFile(conv.meta.id), { force: true });
  fs.rmSync(path.join(UPLOADS, conv.meta.id), { recursive: true, force: true });
}

function resolveDir(cwd) {
  cwd = cwd ? path.resolve(String(cwd).replace(/^~(?=$|\/)/, os.homedir())) : DEFAULT_CWD;
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('Folder not found: ' + cwd);
  return cwd;
}
function create(cwd) {
  cwd = resolveDir(cwd);
  const meta = { id: crypto.randomUUID(), sessionId: crypto.randomUUID(), title: '', cwd, created: Date.now(), updated: Date.now(), started: false, n: 1 + Math.max(0, ...[...convs.values()].map((c) => c.meta.n || 0)) };
  convs.set(meta.id, fresh(meta));
  saveIndex();
  return meta;
}


// ---------- herdr ----------
// Agents that live in herdr panes keep running there; the page is only a view.
// It reads the agent's Claude session transcript and sends prompts/keys through herdx.
// Pane commands go straight to the local herdr (faster); other hosts go through herdx.
function paneCmd(a, args, timeout = 15000) {
  return a.host === LOCAL_HOST ? herdx(['pane', ...args], timeout, HERDR) : herdx([a.host, 'pane', ...args], timeout);
}
function herdx(args, timeout = 15000, bin = HERDX) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 16e6 }, (e, out, err) => {
      if (e) reject(new Error(e.code === 'ENOENT' ? 'herdx is not installed' : (String(err).trim().split('\n').pop() || e.message)));
      else resolve(out);
    });
  });
}

let LOCAL_HOST = 'mac';
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config', 'herdx', 'hosts.json'), 'utf8'));
  LOCAL_HOST = Object.keys(cfg.hosts).find((n) => cfg.hosts[n].type === 'local') || cfg.default || LOCAL_HOST;
} catch {}
// Key bindings come from the user's own config, so the page matches the terminal.
// herdr's built-in bindings; the [keys] section of the user's config replaces them per action.
const HERDR_KEYS = {
  prefix: ['ctrl+b'], help: ['prefix+?'], reload_config: ['prefix+shift+r'], open_notification_target: ['prefix+o'],
  workspace_picker: ['prefix+w'], goto: ['prefix+g'], new_workspace: ['prefix+shift+n'], rename_workspace: ['prefix+shift+w'],
  close_workspace: ['prefix+shift+d'], new_tab: ['prefix+c'], rename_tab: ['prefix+shift+t'], previous_tab: ['prefix+p'],
  next_tab: ['prefix+n'], switch_tab: ['prefix+1..9'], close_tab: ['prefix+shift+x'], rename_pane: ['prefix+shift+p'],
  focus_pane_left: ['prefix+h'], focus_pane_down: ['prefix+j'], focus_pane_up: ['prefix+k'], focus_pane_right: ['prefix+l'],
  cycle_pane_next: ['prefix+tab'], cycle_pane_previous: ['prefix+shift+tab'], split_vertical: ['prefix+v'],
  split_horizontal: ['prefix+minus'], close_pane: ['prefix+x'], zoom: ['prefix+z'], toggle_sidebar: ['prefix+b'],
};
function uiSettings() {
  const ui = { vim: false, herdrKeys: JSON.parse(JSON.stringify(HERDR_KEYS)) };
  try { ui.vim = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).editorMode === 'vim'; } catch {}
  try {
    const toml = fs.readFileSync(path.join(os.homedir(), '.config', 'herdr', 'config.toml'), 'utf8');
    let inKeys = false;
    for (const line of toml.split('\n')) {
      const sec = line.match(/^\s*\[([^\]]+)\]/);
      if (sec) { inKeys = sec[1].trim() === 'keys'; continue; }
      const kv = inKeys && line.match(/^\s*([a-z_]+)\s*=\s*(.+)$/);
      if (kv) ui.herdrKeys[kv[1]] = [...kv[2].replace(/#.*$/, '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    }
  } catch {}
  return ui;
}

// The herdr layout: hosts -> workspaces -> tabs -> panes. A pane is an agent or a plain shell.
const agentCache = { at: 0, list: [], tree: [], pending: null };
function herdrAgents() {
  if (Date.now() - agentCache.at < 2000) return Promise.resolve(agentCache.list);
  if (!agentCache.pending) {
    agentCache.pending = herdx(['status', '--json']).then((out) => {
      const list = [];
      const tree = [];
      for (const h of JSON.parse(out)) {
        const panes = (h.panes || []).map((a) => {
          const session = a.agent_session && a.agent_session.value;
          const file = a.agent ? findTranscript(a.cwd, session) : null;
          return {
            target: h.host + ':' + a.pane_id, host: h.host, pane: a.pane_id, tab: a.tab_id, ws: a.workspace_id,
            kind: a.agent || 'shell', isAgent: !!a.agent, status: a.agent ? a.agent_status : 'shell', cwd: a.cwd,
            title: (a.agent && a.terminal_title_stripped) || path.basename(a.foreground_cwd || a.cwd || '') || a.pane_id,
            label: a.label || '', session, file, self: h.host === LOCAL_HOST && a.pane_id === process.env.HERDR_PANE_ID,
          };
        });
        list.push(...panes);
        tree.push({
          host: h.host,
          workspaces: (h.workspaces || []).map((w) => ({
            id: w.workspace_id, label: w.label || w.workspace_id, status: w.agent_status,
            tabs: (h.tabs || []).filter((t) => t.workspace_id === w.workspace_id).map((t) => ({
              id: t.tab_id, label: t.label || t.tab_id, panes: panes.filter((x) => x.tab === t.tab_id).map((x) => x.target),
            })),
          })),
        });
      }
      agentCache.list = list;
      agentCache.tree = tree;
      agentCache.at = Date.now();
      return list;
    }).finally(() => { agentCache.pending = null; });
  }
  return agentCache.pending;
}
async function herdrAgent(target) {
  const a = (await herdrAgents()).find((x) => x.target === target);
  if (!a) throw new Error('Pane not found: ' + target);
  return a;
}

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const transcriptPaths = new Map();
function findTranscript(cwd, session) {
  if (!cwd || !/^[0-9a-f-]{36}$/.test(session || '')) return null;
  if (transcriptPaths.has(session)) return transcriptPaths.get(session);
  let file = path.join(PROJECTS, cwd.replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl');
  if (!fs.existsSync(file)) file = null;
  if (file) transcriptPaths.set(session, file);
  return file;
}

function userText(s) {
  const cmd = s.match(/<command-name>([^<]+)<\/command-name>/);
  if (cmd) {
    const args = (s.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || '';
    return [{ t: 'user', text: (cmd[1] + ' ' + args).trim() }];
  }
  if (/^\s*<(local-command|task-notification|system-reminder|bash-|command-)/.test(s)) return [];
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return s ? [{ t: 'user', text: s }] : [];
}
function fromTranscript(e) {
  if (e.isSidechain || e.isMeta || e.isCompactSummary) return [];
  const c = e.message && e.message.content;
  if (e.type === 'user') {
    if (typeof c === 'string') return userText(c);
    if (!Array.isArray(c)) return [];
    const out = [];
    const texts = [];
    for (const b of c) {
      if (b.type === 'tool_result') out.push({ t: 'tool_result', id: b.tool_use_id, content: resultText(b.content, 6000), is_error: !!b.is_error });
      else if (b.type === 'text') texts.push(b.text);
      else if (b.type === 'image') texts.push('[image]');
    }
    if (texts.length) out.push(...userText(texts.join('\n')));
    return out;
  }
  if (e.type === 'assistant' && Array.isArray(c)) {
    const blocks = [];
    for (const b of c) {
      if (b.type === 'text' && b.text) blocks.push({ type: 'text', text: b.text });
      else if (b.type === 'tool_use') blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
    }
    return blocks.length ? [{ t: 'assistant', blocks }] : [];
  }
  return [];
}
// Returns a function that reads whatever was appended to the transcript since the last call.
function tailer(file) {
  let pos = 0;
  let rest = '';
  let dec = new StringDecoder('utf8');
  return () => {
    const size = fs.statSync(file).size;
    if (size < pos) { pos = 0; rest = ''; dec = new StringDecoder('utf8'); }
    if (size === pos) return [];
    const buf = Buffer.alloc(size - pos);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, pos); } finally { fs.closeSync(fd); }
    pos = size;
    const lines = (rest + dec.write(buf)).split('\n');
    rest = lines.pop();
    const out = [];
    for (const l of lines) {
      if (!l || (l[0] === '{' && !/"type":"(user|assistant)"/.test(l))) continue;
      try { out.push(...fromTranscript(JSON.parse(l))); } catch {}
    }
    return out;
  };
}
const KEEP_TURNS = 40;
function lastTurns(events) {
  let seen = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].t === 'user' && ++seen === KEEP_TURNS) return i > 0 ? { events: events.slice(i), trimmed: true } : { events, trimmed: false };
  }
  return { events, trimmed: false };
}

// Parsed transcripts are kept in memory and only the newly appended part is read,
// so reopening a long conversation does not re-read the whole file.
const transcripts = new Map(); // file -> { tail, events, base, used }
function transcript(file) {
  let c = transcripts.get(file);
  if (!c) { c = { tail: tailer(file), events: [], base: 0, used: 0 }; transcripts.set(file, c); }
  c.used = Date.now();
  const add = c.tail();
  if (add.length) {
    c.events.push(...add);
    if (c.events.length > 8000) {
      const t = lastTurns(c.events);
      c.base += c.events.length - t.events.length;
      c.events = t.events;
    }
  }
  return c;
}
setInterval(() => {
  for (const [file, c] of transcripts) if (Date.now() - c.used > 15 * 60 * 1000) transcripts.delete(file);
}, 60000).unref();

// ---------- Search ----------
function searchEvents(events, q, turn, hits, where) {
  let found = 0;
  for (const ev of events) {
    let text = null;
    if (ev.t === 'user') { turn++; text = ev.text; }
    else if (ev.t === 'assistant') text = ev.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    if (!text) continue;
    const i = text.toLowerCase().indexOf(q);
    if (i < 0) continue;
    const from = Math.max(0, i - 50);
    hits.push({ ...where, turn: Math.max(turn, 1), who: ev.t === 'user' ? 'you' : 'claude',
      snippet: (from ? '…' : '') + text.slice(from, i + q.length + 70).replace(/\s+/g, ' ') });
    if (++found >= 6) return;
  }
}
async function search(q) {
  q = q.toLowerCase().trim();
  const hits = [];
  if (q.length < 2) return hits;
  for (const c of [...convs.values()].sort((a, b) => b.meta.updated - a.meta.updated)) {
    searchEvents(readLog(c.meta.id), q, 0, hits, { topic: c.meta.id, title: c.meta.title || 'New topic' });
  }
  const agents = await herdrAgents().catch(() => []);
  for (const a of agents) {
    if (!a.file) continue;
    const t = lastTurns(transcript(a.file).events);
    searchEvents(t.events, q, t.trimmed ? 1 : 0, hits, { herdr: a.target, title: a.title });
  }
  return hits.slice(0, 80);
}

// Live terminal: the pane's visible screen with colours, re-sent whenever it changes.
async function herdrTerm(req, res, target) {
  const a = await herdrAgent(target);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  let last = null, closed = false, timer = null, quiet = 0;
  const tick = async () => {
    if (closed) return;
    let wait = a.host === LOCAL_HOST ? 300 : 1000;
    try {
      const text = await paneCmd(a, ['read', a.pane, '--source', 'visible', '--format', 'ansi']);
      if (text !== last) { last = text; quiet = 0; res.write('data: ' + JSON.stringify({ text }) + '\n\n'); }
      else if (++quiet > 40) wait *= 3; // nothing has changed for a while: look less often
    } catch (e) {
      res.write('data: ' + JSON.stringify({ error: e.message }) + '\n\n');
      wait = 3000;
    }
    if (!closed) timer = setTimeout(tick, wait);
  };
  tick();
  req.on('close', () => { closed = true; clearTimeout(timer); });
}

async function herdrStream(req, res, target) {
  let agent = await herdrAgent(target);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  const out = (ev) => res.write('data: ' + JSON.stringify(ev) + '\n\n');
  let tail = null, session = null, file = null, seen = 0, lastStatus = null, n = 0, closed = false, timer = null;
  const attach = (a) => {
    session = a.session;
    file = a.file;
    // tail() returns the events added since this connection last looked
    tail = file ? () => { const c = transcript(file); const add = c.events.slice(Math.max(seen - c.base, 0)); seen = c.base + c.events.length; return add; } : null;
    let t = { events: [], trimmed: false };
    if (file) { const c = transcript(file); t = lastTurns(c.events); seen = c.base + c.events.length; }
    lastStatus = a.status;
    out({ t: 'snapshot', herdr: true, meta: { id: target, title: a.title, cwd: a.cwd, model: a.host + ' · ' + a.kind + ' · ' + a.pane }, events: t.events, trimmed: t.trimmed,
      transcript: !!file, status: a.status, self: a.self, isAgent: a.isAgent, busy: false, pending: [], commands });
  };
  attach(agent);
  const tick = async () => {
    if (closed) return;
    try {
      if (tail) for (const ev of tail()) out(ev);
      if (n++ % 2 === 0) {
        const a = (await herdrAgents()).find((x) => x.target === target);
        if (!a) {
          if (lastStatus !== 'gone') { lastStatus = 'gone'; out({ t: 'hstatus', status: 'gone' }); }
        } else {
          if (a.session !== session || a.file !== file) attach(a);
          if (a.status !== lastStatus) { lastStatus = a.status; out({ t: 'hstatus', status: a.status }); }
        }
      } else if (n % 25 === 0) res.write(': ping\n\n');
    } catch {}
    if (!closed) timer = setTimeout(tick, 1000);
  };
  timer = setTimeout(tick, 300);
  req.on('close', () => { closed = true; clearTimeout(timer); });
}

const KEY = /^(enter|esc|tab|shift\+tab|up|down|left|right|space|backspace|delete|home|end|pageup|pagedown|ctrl\+[a-z]|[0-9a-z])$/;
async function herdrRoute(req, res, action, url) {
  if (req.method === 'GET' && action === 'agents') {
    try {
      const list = await herdrAgents();
      return json(res, 200, { available: true, localHost: LOCAL_HOST, tree: agentCache.tree, agents: list.map(({ file, session, ...a }) => ({ ...a, transcript: !!file })) });
    } catch (e) {
      return json(res, 200, { available: false, error: e.message, agents: [], tree: [] });
    }
  }
  if (req.method === 'GET' && action === 'stream') return herdrStream(req, res, url.searchParams.get('target'));
  if (req.method === 'GET' && action === 'term') return herdrTerm(req, res, url.searchParams.get('target'));
  if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });
  const b = await readBody(req);
  if (action === 'spawn') {
    // level: 'ws' (parent = host), 'tab' (parent = host:workspace), 'pane' (parent = host:tab, splits its last pane)
    const name = String(b.name || '');
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) throw new Error('Name must be lowercase letters, digits, - or _, starting with a letter.');
    const list = await herdrAgents();
    const parent = String(b.parent || '');
    const host = agentCache.tree.find((h) => parent === h.host || parent.startsWith(h.host + ':'));
    if (!host) throw new Error('Unknown herdr host');
    const id = parent.slice(host.host.length + 1);
    const local = host.host === LOCAL_HOST;
    let place, inherit, args;
    const dir = b.dir === 'down' ? 'down' : 'right';
    if (b.level === 'ws') {
      place = ['--ws', host.host];
    } else if (b.level === 'tab') {
      if (!host.workspaces.some((w) => w.id === id)) throw new Error('Workspace not found');
      place = ['--tab', parent];
      inherit = list.find((x) => x.host === host.host && x.ws === id);
    } else if (b.level === 'pane') {
      inherit = list.find((x) => x.target === b.from && x.tab === id) || list.filter((x) => x.host === host.host && x.tab === id).pop();
      if (!inherit) throw new Error('Tab not found');
      place = ['--split', inherit.target, '--dir', dir];
    } else throw new Error('Bad level');
    const cwd = inherit && inherit.cwd ? inherit.cwd : local ? resolveDir(b.cwd) : '';
    const cwdArgs = cwd ? ['--cwd', cwd] : [];
    if (b.agent) args = ['spawn', name, ...place, ...cwdArgs, '--label', name];
    else if (b.level === 'ws') args = ['ws', host.host, name, ...cwdArgs];
    else if (b.level === 'tab') args = ['tab', parent, name, ...cwdArgs];
    else args = ['split', inherit.target, '--dir', dir];
    await herdx(args, 120000);
    agentCache.at = 0;
    return json(res, 200, { ok: true });
  }
  if (action === 'rename' || action === 'close') {
    // target is a workspace (host:wX), a tab (host:wX:tY) or a pane (host:wX:pZ)
    const list = await herdrAgents();
    const target = String(b.target || '');
    const host = agentCache.tree.find((h) => target.startsWith(h.host + ':'));
    const id = host ? target.slice(host.host.length + 1) : '';
    const pane = list.find((x) => x.target === target);
    const ws = host && host.workspaces.find((w) => w.id === id || w.tabs.some((t) => t.id === id) || (pane && w.id === pane.ws));
    if (!ws) throw new Error('Workspace, tab or pane not found');
    const isWs = ws.id === id;
    if (action === 'rename') {
      const label = String(b.label || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 40);
      if (!label) throw new Error('Empty name');
      await herdx(['rename', target, label]);
    } else {
      const inside = pane ? [pane] : list.filter((x) => x.host === host.host && (isWs ? x.ws === id : x.tab === id));
      if (inside.some((x) => x.self)) throw new Error('That contains the session this server was started from.');
      // --force: the user picked this exact pane/tab/workspace in the page and confirmed closing it.
      await herdx(['close', '--force', target], 30000);
    }
    agentCache.at = 0;
    return json(res, 200, { ok: true });
  }
  const a = await herdrAgent(String(b.target || ''));
  if (a.self) throw new Error('That pane is the session this server was started from.');
  if (action === 'send') {
    let text = String(b.text || '').trim();
    if (Array.isArray(b.files) && b.files.length) {
      if (a.host !== LOCAL_HOST) throw new Error('Attachments only work for panes on this machine.');
      text = (text + attachmentNote(saveFiles('herdr', b.files))).trim();
    }
    if (!text) throw new Error('Empty message');
    if (a.status === 'blocked') throw new Error('This agent is waiting on a question in its terminal. Answer it in the terminal view first.');
    if (a.isAgent) await herdx([a.host, 'agent', 'prompt', a.pane, text], 30000);
    else await herdx(['run', a.target, text], 30000); // plain shell: run it as a command
  } else if (action === 'input') {
    // Typing in the page's terminal view: literal text and named keys, in order.
    const ops = Array.isArray(b.ops) ? b.ops.slice(0, 50) : [];
    for (const op of ops) {
      if (typeof op.text === 'string' && op.text) await paneCmd(a, ['send-text', a.pane, op.text.slice(0, 20000)]);
      else if (Array.isArray(op.keys) && op.keys.length && op.keys.every((k) => KEY.test(String(k)))) await paneCmd(a, ['send-keys', a.pane, ...op.keys.map(String)]);
    }
    return json(res, 200, { ok: true });
  } else if (action === 'keys') {
    const keys = Array.isArray(b.keys) ? b.keys.map(String) : [];
    if (!keys.length || keys.length > 8 || !keys.every((k) => KEY.test(k))) throw new Error('Unsupported key');
    await herdx(['keys', a.target, ...keys]);
  } else return json(res, 404, { error: 'Not found' });
  agentCache.at = 0;
  json(res, 200, { ok: true });
}

// Stop processes that have been idle for a while; they resume on the next message.
setInterval(() => {
  for (const c of convs.values()) if (c.proc && !c.busy && Date.now() - c.lastUsed > IDLE_MS) stopProc(c);
}, 60000).unref();

// ---------- Overview stream ----------
// One push stream for the whole page: which topics are busy or waiting, and the herdr layout.
// It only does work while a page is connected, and only sends when something changed.
const OVERVIEW_EVENTS = new Set(['user', 'result', 'error', 'permission', 'permission_resolved', 'queue']);
const overviewClients = new Set();
let overviewLast = '';
async function overview() {
  let h;
  try {
    const list = await herdrAgents();
    h = { available: true, localHost: LOCAL_HOST, tree: agentCache.tree, agents: list.map(({ file, session, ...a }) => ({ ...a, transcript: !!file })) };
  } catch (e) {
    h = { available: false, agents: [], tree: [] };
  }
  return { topics: [...convs.values()].map((c) => ({ id: c.meta.id, busy: c.busy, pending: c.pending.size })), herdr: h };
}
async function pushOverview() {
  if (!overviewClients.size) return;
  const o = JSON.stringify(await overview());
  if (o === overviewLast) return;
  overviewLast = o;
  for (const res of overviewClients) res.write('data: ' + o + '\n\n');
}
setInterval(pushOverview, 2500).unref();

// ---------- HTTP ----------
const ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => {
      s += d;
      if (s.length > 45e6) { reject(new Error('Message too large (limit is about 30 MB of attachments)')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('Bad JSON')); } });
  });
}

const server = http.createServer(async (req, res) => {
  // This server can run tools on your machine, so only the local page may talk to it.
  if (!ORIGINS.has('http://' + req.headers.host)) return json(res, 403, { error: 'Forbidden' });
  if (req.method !== 'GET') {
    if (!ORIGINS.has(req.headers.origin)) return json(res, 403, { error: 'Forbidden' });
    if (req.method === 'POST' && !/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'JSON only' });
  }
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
    }
    if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'uploads' && parts.length === 4) {
      const file = path.join(UPLOADS, path.basename(parts[2]), path.basename(decodeURIComponent(parts[3])));
      if (!fs.existsSync(file)) return json(res, 404, { error: 'Not found' });
      const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
      res.writeHead(200, { 'Content-Type': type || 'application/octet-stream', 'Content-Disposition': type ? 'inline' : 'attachment', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/api/search') return json(res, 200, { hits: await search(url.searchParams.get('q') || '') });
    if (req.method === 'GET' && url.pathname === '/api/overview') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('data: ' + JSON.stringify(await overview()) + '\n\n');
      overviewClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); overviewClients.delete(res); });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'herdr') return await herdrRoute(req, res, parts[2], url);
    if (parts[0] !== 'api' || parts[1] !== 'conversations') return json(res, 404, { error: 'Not found' });
    const conv = parts[2] ? convs.get(parts[2]) : null;
    if (parts[2] && !conv) return json(res, 404, { error: 'Topic not found' });
    const action = parts[3];

    if (!conv) {
      if (req.method === 'GET') {
        const list = [...convs.values()].map((c) => c.meta).sort((a, b) => b.updated - a.updated);
        return json(res, 200, { conversations: list, defaultCwd: DEFAULT_CWD, commands, ui: uiSettings() });
      }
      if (req.method === 'POST') return json(res, 200, create((await readBody(req)).cwd));
      if (req.method === 'DELETE') {
        for (const c of [...convs.values()]) remove(c);
        saveIndex();
        return json(res, 200, { ok: true });
      }
    } else if (req.method === 'DELETE' && !action) {
      remove(conv);
      saveIndex();
      return json(res, 200, { ok: true });
    } else if (req.method === 'GET' && action === 'stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('data: ' + JSON.stringify({ t: 'snapshot', meta: conv.meta, events: readLog(conv.meta.id), busy: conv.busy, pending: [...conv.pending.values()], commands, queue: conv.queue.map((q) => ({ text: q.text, files: q.files.length })) }) + '\n\n');
      conv.clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); conv.clients.delete(res); });
      return;
    } else if (req.method === 'POST' && action === 'send') {
      const b = await readBody(req);
      const text = String(b.text || '').trim();
      const files = saveFiles(conv.meta.id, b.files);
      if (!text && !files.length) throw new Error('Empty message');
      send(conv, { text, files, mode: b.mode, model: b.model });
      return json(res, 200, { ok: true });
    } else if (req.method === 'POST' && action === 'rename') {
      // The topic's tab label; empty goes back to its number.
      conv.meta.name = String((await readBody(req)).name || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 40);
      saveIndex();
      emit(conv, { t: 'meta', meta: conv.meta }, false);
      return json(res, 200, conv.meta);
    } else if (req.method === 'POST' && action === 'unqueue') {
      const i = Number((await readBody(req)).index);
      if (Number.isInteger(i) && conv.queue[i]) { conv.queue.splice(i, 1); queueChanged(conv); }
      return json(res, 200, { ok: true });
    } else if (req.method === 'POST' && action === 'permission') {
      const b = await readBody(req);
      const p = conv.pending.get(b.requestId);
      if (!p) return json(res, 200, { ok: true });
      conv.pending.delete(p.id);
      if (b.allow && b.always) conv.allow.add(p.tool);
      const input = b.answers && typeof b.answers === 'object' ? { ...p.input, answers: b.answers } : p.input;
      answerPermission(conv, p.id, input, !!b.allow);
      emit(conv, { t: 'permission_resolved', id: p.id }, false);
      return json(res, 200, { ok: true });
    } else if (req.method === 'POST' && action === 'interrupt') {
      interrupt(conv);
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (res.headersSent) return res.end();
    json(res, 400, { error: e.message });
  }
});

server.listen(PORT, HOST, () => console.log(`ClaudeherdrUx running at http://localhost:${PORT}  (default folder: ${DEFAULT_CWD})`));

function shutdown() {
  for (const c of convs.values()) stopProc(c);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
