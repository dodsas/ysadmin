// Claude 대화 — ysadmin 화면에서 원격지 PC 의 Claude Code 와 직접 주고받는다.
// 도우미가 PC 에서 `claude -p --input-format stream-json --output-format stream-json` 을 띄우고
// 대화마다 중계 프로세스 하나가 출력 줄을 올려 보내고(out) 입력 줄을 받아 간다(in, long-poll).
// 서버는 출력 줄을 화면용 이벤트로 줄여서 보관하고(data/claude-chats/<id>.jsonl) 브라우저에 SSE 로 흘린다.
import { appendFile, readFile, readdir, mkdir, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { requireHost, send, hostLive, onHostOnline, clean, fail } from './claude-hosts.js';

const DIR = resolve(process.cwd(), 'data', 'claude-chats');
const CHAT_ID = /^[0-9a-f]{16}$/;
const MIN_AGENT = 2; // 대화 중계를 아는 도우미 버전
const RESUME_AGENT = 3; // 끊긴 대화를 이어 갈 줄 아는 도우미 버전
const MAX_EVENTS = 3000;
const MAX_CHATS_PER_HOST = 20;
const HOLD_MS = Number(process.env.CLAUDE_AGENT_HOLD_MS || 20_000);
const RELAY_GRACE_MS = 45_000;
const KEEP_MS = 24 * 60 * 60_000; // 끝난 대화를 지우기까지
const KEEP_IDLE_MS = 7 * KEEP_MS; // 중계가 사라진 대화(PC 가 꺼짐)는 다시 이어 갈 수 있어 더 오래 둔다
const REVIVE_RETRY_MS = 30_000; // 되살리지 못한 대화를 저절로 다시 시도하기까지
// 도우미(PowerShell 5.1)는 2MB 가 넘는 JSON 응답을 읽지 못한다. 그림이 든 입력 한 줄과 한 번에 내려 주는 양을 그 아래로 묶는다.
const MAX_IMAGES = 3;
const MAX_IMAGE_CHARS = 1_400_000; // 한 메시지의 그림 base64 합계
const MAX_THUMB_CHARS = 60_000;
const MAX_IN_CHARS = 1_600_000;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MODES = new Set(['default', 'auto']); // 화면에서 바꿀 수 있는 권한 모드

const chats = new Map();
const closed = new Set(); // 닫은 대화 — 늦게 온 중계가 되살리지 못하게
const ready = loadAll();

const cut = (text, max) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n… (${s.length - max}자 생략)` : s;
};
const fileOf = (id) => resolve(DIR, `${id}.jsonl`);

function newChat(id, meta) {
  return {
    id,
    hostId: meta.hostId,
    name: meta.name || '대화',
    folder: meta.folder || '',
    createdAt: meta.createdAt || Date.now(),
    updatedAt: meta.createdAt || Date.now(),
    status: 'starting', // starting | idle | busy | waiting | ended
    events: [],
    seq: 0,
    nextLine: 0, // 중계에게서 받은 출력 줄 수
    resync: true, // 서버가 새로 뜬 뒤 첫 out 은 중계가 말하는 위치를 그대로 믿는다
    stdin: [], // 중계가 가져갈 입력 [{ n, line }]
    pending: new Map(), // 답을 기다리는 권한 요청 id → 도구 입력
    model: meta.model || '', // 고른 모델 (모르면 빈 값)
    mode: meta.mode || '', // 권한 모드 (default | auto | …)
    models: meta.models || [], // 고를 수 있는 모델 [{ value, label, id }]
    ctl: new Map(), // 답을 기다리는 설정 명령 id → { kind, value }
    usage: null, // 마지막으로 들은 사용량 { five, week, scopes } ('사용량' 참고)
    usageAskedAt: 0,
    waiter: null,
    subs: new Set(),
    lastSeen: 0,
    reviving: null, // 중계를 되살리는 중이면 그 Promise
    reviveFailedAt: 0,
    hint: '', // 되살리지 못한 까닭 (화면의 입력칸에 보인다)
    shown: '', // 화면에 마지막으로 알린 상태
    closing: false,
    write: Promise.resolve(),
  };
}

function persist(chat, record) {
  chat.write = chat.write
    .then(async () => {
      await mkdir(DIR, { recursive: true });
      await appendFile(fileOf(chat.id), `${JSON.stringify(record)}\n`, 'utf8');
    })
    .catch((err) => console.error('[claude-chats] persist failed:', err));
}

// 이벤트에 따라 상태가 어떻게 바뀌는지. 파일에서 다시 읽을 때도 같은 규칙을 쓴다.
function applyStatus(chat, ev) {
  if (ev.t === 'user') chat.status = 'busy';
  else if (ev.t === 'ask') chat.status = 'waiting';
  else if (ev.t === 'asked') chat.status = chat.pending.size ? 'waiting' : 'busy';
  else if (ev.t === 'done' || ev.t === 'resume') chat.status = 'idle';
  else if (ev.t === 'end') chat.status = 'ended';
}

async function loadAll() {
  let names = [];
  try {
    names = await readdir(DIR);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[claude-chats] load failed:', err);
    return;
  }
  for (const name of names) {
    const id = name.replace(/\.jsonl$/, '');
    if (!CHAT_ID.test(id)) continue;
    try {
      const lines = (await readFile(fileOf(id), 'utf8')).split('\n').filter(Boolean);
      const first = JSON.parse(lines[0]);
      if (!first.meta) continue;
      const chat = newChat(id, first.meta);
      chat.status = 'idle';
      for (const line of lines.slice(1)) {
        const rec = JSON.parse(line);
        if (rec.pend) {
          chat.pending.set(rec.pend.id, rec.pend.input);
          continue;
        }
        if (rec.cfg) {
          Object.assign(chat, { model: rec.cfg.model || '', mode: rec.cfg.mode || '', models: rec.cfg.models || [] });
          continue;
        }
        if (rec.usage) {
          chat.usage = rec.usage;
          continue;
        }
        if (rec.t === 'asked' || rec.t === 'done' || rec.t === 'resume') {
          if (rec.t === 'asked') chat.pending.delete(rec.id);
          else chat.pending.clear();
        }
        chat.events.push(rec);
        chat.seq = rec.n + 1;
        chat.updatedAt = rec.at || chat.updatedAt;
        applyStatus(chat, rec);
      }
      chat.events = chat.events.slice(-MAX_EVENTS);
      chats.set(id, chat);
    } catch (err) {
      console.error(`[claude-chats] skip ${name}:`, err.message);
    }
  }
}

const connected = (chat) => Date.now() - chat.lastSeen < RELAY_GRACE_MS;

// connected: 중계가 붙어 있는지. online: 그 PC 의 도우미가 붙어 있는지 (붙어 있으면 끊긴 중계를 되살릴 수 있다).
function statusOf(chat) {
  const on = chat.status === 'ended' || connected(chat);
  return { status: chat.status, connected: on, online: hostLive(chat.hostId).online, ...(!on && chat.hint ? { hint: chat.hint } : {}) };
}

function view(chat) {
  return {
    id: chat.id,
    name: chat.name,
    folder: chat.folder,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    ...statusOf(chat),
  };
}

function flash(chat, ev) {
  if (ev.t === 'status') chat.shown = JSON.stringify(ev);
  for (const fn of chat.subs) fn(ev);
}

// 중계나 PC 가 말없이 사라지면 상태가 바뀌어도 알릴 계기가 없다. 보고 있는 화면이 있는 대화만 가끔 살핀다.
setInterval(() => {
  for (const chat of chats.values()) {
    if (!chat.subs.size) continue;
    const now = { t: 'status', ...statusOf(chat) };
    if (JSON.stringify(now) !== chat.shown) flash(chat, now);
  }
}, 10_000).unref();

function emit(chat, ev) {
  const before = chat.status;
  ev.n = chat.seq++;
  ev.at = Date.now();
  chat.updatedAt = ev.at;
  chat.events.push(ev);
  if (chat.events.length > MAX_EVENTS) chat.events.splice(0, chat.events.length - MAX_EVENTS);
  persist(chat, ev);
  applyStatus(chat, ev);
  flash(chat, ev);
  if (chat.status !== before) flash(chat, { t: 'status', ...statusOf(chat) });
}

const cfgOf = (chat) => ({ model: chat.model, mode: chat.mode, models: chat.models });

// 모델·권한 모드가 바뀌었으면 보관하고 화면에 알린다.
function setCfg(chat, patch) {
  const before = JSON.stringify(cfgOf(chat));
  Object.assign(chat, patch);
  if (JSON.stringify(cfgOf(chat)) === before) return;
  persist(chat, { cfg: cfgOf(chat) });
  flash(chat, { t: 'cfg', ...cfgOf(chat) });
}

// ── 사용량 ──
// 설정 명령 get_usage 로 Claude 에게 묻는다 (요금이 들지 않고 실행 중에도 답한다). 답의 rate_limits.limits 가 한도 목록이다:
//   kind session(5시간) · weekly_all(전체 주간) · weekly_scoped(일부 모델만의 주간 — scope.model.display_name 이 'Fable' 등)
//   percent 는 쓴 비율(%), resets_at 은 초기화 시각(ISO).
// 묻는 때: 화면이 대화를 열 때, 턴이 끝날 때, Claude 가 한도 소식(rate_limit_event)을 낼 때. 그 소식은 프로세스마다 처음과
// 값이 달라질 때만 나오므로 그것만 믿으면 오래 열어 둔 대화에는 숫자가 없다.
const USAGE_EVERY_MS = 30_000;

function askUsage(chat) {
  if (chat.status === 'ended' || !connected(chat)) return;
  if (Date.now() - chat.usageAskedAt < USAGE_EVERY_MS) return;
  chat.usageAskedAt = Date.now();
  const id = randomBytes(8).toString('hex');
  chat.ctl.set(id, { kind: 'usage', at: Date.now() });
  chat.stdin.push({ n: randomBytes(6).toString('hex'), line: JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'get_usage' } }) });
  chat.waiter?.();
}

function setUsage(chat, r) {
  const limits = Array.isArray(r?.rate_limits?.limits) ? r.rate_limits.limits : [];
  const one = (l) => {
    const pct = Math.round(Number(l?.percent));
    const resetsAt = Math.floor(Date.parse(l?.resets_at) / 1000) || 0;
    return l && Number.isFinite(pct) ? { pct, resetsAt } : null;
  };
  const usage = {
    five: one(limits.find((l) => l?.kind === 'session')),
    week: one(limits.find((l) => l?.kind === 'weekly_all')),
    scopes: limits.filter((l) => l?.kind === 'weekly_scoped' && one(l)).slice(0, 6).map((l) => ({
      name: clean(l.scope?.model?.display_name || l.scope_key || '', 30),
      ...one(l),
    })),
  };
  if (!usage.five && !usage.week && !usage.scopes.length) return;
  if (JSON.stringify(usage) === JSON.stringify(chat.usage)) return;
  chat.usage = usage;
  persist(chat, { usage });
  flash(chat, { t: 'usage', ...usage });
}

// 설정 명령(모델·권한 모드·처음 인사)에 대한 Claude 의 답.
function onControlResponse(chat, res) {
  const req = chat.ctl.get(res?.request_id);
  if (!req) return;
  chat.ctl.delete(res.request_id);
  if (req.kind === 'usage') {
    if (res.subtype === 'success') setUsage(chat, res.response); // get_usage 를 모르는 옛 Claude 는 조용히 넘어간다
    return;
  }
  if (res.subtype !== 'success') {
    if (req.kind !== 'init') emit(chat, { t: 'error', text: cut(`${req.kind === 'model' ? '모델' : '모드'}을 바꾸지 못했습니다: ${res.error || '알 수 없는 오류'}`, 500) });
    flash(chat, { t: 'cfg', ...cfgOf(chat) }); // 화면의 선택을 되돌린다
    return;
  }
  const r = res.response || {};
  if (req.kind === 'init') {
    const list = (Array.isArray(r.models) ? r.models : []).filter(Boolean).slice(0, 40);
    // "기본"이 실제로 어느 모델인지 이름에 같이 적는다. 지난 버전(overflow)은 old 로 표시해 화면이 따로 묶는다.
    const nameOf = (id) => list.find((m) => m.value !== 'default' && m.resolvedModel === id)?.displayName;
    const models = list.map((m) => ({
      value: clean(m.value, 80),
      label: clean(m.value === 'default' ? `기본 (${nameOf(m.resolvedModel) || m.resolvedModel || '추천'})` : m.displayName || m.value, 60),
      id: clean(m.resolvedModel, 80),
      ...(m.overflow ? { old: true } : {}),
    })).filter((m) => m.value);
    // 목록을 받기 전에 알게 된 모델(id)은 목록의 항목으로 맞춘다.
    const known = models.some((m) => m.value === chat.model)
      ? chat.model
      : (models.find((m) => m.id === chat.model && m.value !== 'default') || models.find((m) => m.id === chat.model))?.value;
    setCfg(chat, { models, mode: clean(r.current_permission_mode, 30) || chat.mode, model: known || chat.model || (models[0]?.value ?? '') });
  } else if (req.kind === 'model') setCfg(chat, { model: req.value });
  else if (req.kind === 'mode') setCfg(chat, { mode: clean(r.mode, 30) || req.value });
}

// 모델 목록을 모르는 대화(이 기능 전에 열렸거나 중계가 되살린 대화)는 Claude 에게 물어본다.
// initialize 는 실행 중인 세션도 답해 준다.
function askModels(chat) {
  if (chat.models.length || chat.status === 'ended' || !connected(chat)) return;
  if ([...chat.ctl.values()].some((c) => c.kind === 'init' && Date.now() - c.at < 30_000)) return; // 답을 기다리는 중
  const id = randomBytes(8).toString('hex');
  chat.ctl.set(id, { kind: 'init', at: Date.now() });
  chat.stdin.push({ n: randomBytes(6).toString('hex'), line: JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'initialize' } }) });
  chat.waiter?.();
}

// ── 끊긴 대화 이어 가기 ──
// PC 를 껐다 켜면 중계와 Claude 프로세스가 사라진다. 중계는 Claude 의 세션 번호를 PC 에 적어 두므로(chat-<id>.json)
// 도우미에게 같은 대화를 resume 으로 다시 열라고 하면 `claude --resume <세션>` 으로 새 중계가 떠서 맥락을 잇는다.
// 되살리는 때: 화면이 대화를 열 때, 열어 둔 대화의 PC 가 다시 연결될 때, 끊긴 대화에 메시지를 보낼 때.
// 도우미는 중계가 살아 있으면(서버만 재시작한 경우) 아무것도 하지 않고 running 이라고 답한다.
function revive(chat) {
  if (chat.status === 'ended' || chat.closing || connected(chat)) return Promise.resolve();
  // 한 번도 붙은 적 없는 대화(방금 열어 중계가 뜨는 중)는 이어 갈 세션이 아직 없다.
  if (chat.status === 'starting') return Promise.reject(fail(409, '대화를 여는 중입니다. 잠시 뒤 다시 보내 주세요.'));
  chat.reviving ??= (async () => {
    const host = await requireHost(chat.hostId);
    const live = hostLive(host.id);
    if (!live.online) throw fail(409, `${host.label} 이(가) 연결돼 있지 않습니다. PC가 켜지면 이어서 대화할 수 있습니다.`);
    if (live.version < RESUME_AGENT) {
      throw fail(409, '이 PC의 도우미가 오래돼 끊긴 대화를 이어 갈 수 없습니다. "PC 추가"에서 설치 파일을 새로 받아 그 PC에서 실행하세요.');
    }
    let result;
    try {
      result = await send(host, { type: 'chat', chatId: chat.id, name: chat.name, folder: chat.folder, resume: true });
    } catch (err) {
      if (/No saved session/.test(err.message)) throw fail(409, '이 대화는 PC에 이어 갈 기록이 없습니다. 새 대화를 열어 주세요.');
      throw err;
    }
    if (!chats.has(chat.id)) throw fail(404, '대화를 찾을 수 없습니다. 이미 종료됐을 수 있습니다.');
    if (result.state === 'started') {
      // 새 Claude 프로세스다. 옛 프로세스에 걸려 있던 것(권한 요청, 못 가져간 입력, 설정 명령)은 버린다.
      const cutOff = chat.status === 'busy' || chat.status === 'waiting';
      for (const id of [...chat.pending.keys()]) {
        chat.pending.delete(id);
        emit(chat, { t: 'asked', id, allow: false, cancelled: true });
      }
      chat.stdin = [];
      chat.ctl.clear();
      chat.resync = true; // 새 중계는 출력 줄을 0 번부터 센다
      chat.usageAskedAt = 0;
      emit(chat, { t: 'resume', cut: cutOff });
      // 새 프로세스는 모델과 권한 모드가 기본값이라 쓰던 값으로 되돌린다. 인사(initialize)가 맨 먼저 가야 한다.
      const control = (kind, request, value) => {
        const id = randomBytes(8).toString('hex');
        chat.ctl.set(id, { kind, value, at: Date.now() });
        chat.stdin.push({ n: randomBytes(6).toString('hex'), line: JSON.stringify({ type: 'control_request', request_id: id, request }) });
      };
      control('init', { subtype: 'initialize' });
      if (MODES.has(chat.mode) && chat.mode !== 'default') control('mode', { subtype: 'set_permission_mode', mode: chat.mode }, chat.mode);
      if (/^[\w.[\]-]+$/.test(chat.model) && chat.model !== 'default') control('model', { subtype: 'set_model', model: chat.model }, chat.model);
    }
    chat.lastSeen = Date.now(); // 도우미가 중계가 떴다고(떠 있다고) 했으니 곧 붙는다
    chat.hint = '';
    chat.reviveFailedAt = 0;
    flash(chat, { t: 'status', ...statusOf(chat) });
    askUsage(chat);
  })().catch((err) => {
    chat.reviveFailedAt = Date.now();
    chat.hint = err.message;
    flash(chat, { t: 'status', ...statusOf(chat) });
    throw err;
  }).finally(() => {
    chat.reviving = null;
  });
  return chat.reviving;
}

// 누가 시키지 않아도 되살려 본다 (화면을 열 때, PC 가 다시 연결될 때). 안 되면 까닭만 남기고 조용히 넘어간다.
function autoRevive(chat) {
  if (chat.status === 'ended' || chat.status === 'starting' || connected(chat) || Date.now() - chat.reviveFailedAt < REVIVE_RETRY_MS) return;
  revive(chat).catch((err) => console.error(`[claude-chats] revive ${chat.id} failed:`, err.message));
}

onHostOnline((hostId) => {
  for (const chat of chats.values()) {
    if (chat.hostId !== hostId || !chat.subs.size) continue;
    chat.reviveFailedAt = 0;
    autoRevive(chat);
  }
});

function setStatus(chat, status) {
  if (chat.status === status) return;
  chat.status = status;
  flash(chat, { t: 'status', ...statusOf(chat) });
}

// 도구 호출을 한 줄로.
function toolSummary(name, input = {}) {
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.query
    ?? input.url ?? input.description ?? input.prompt ?? input.skill;
  return cut(typeof v === 'string' ? v : JSON.stringify(input), 300);
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b?.type === 'text' ? b.text : `[${b?.type || '?'}]`)).join('\n');
}

// Claude 가 내보낸 출력 한 줄 → 화면용 이벤트.
function onLine(chat, raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  const sub = Boolean(m.parent_tool_use_id); // 하위 에이전트가 한 일
  switch (m.type) {
    case 'stream_event': {
      const e = m.event;
      // 글자가 흘러나오는 모습은 보관하지 않고 보고 있는 화면에만 보낸다.
      if (!sub && e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        flash(chat, { t: 'delta', text: e.delta.text });
      }
      break;
    }
    case 'rate_limit_event':
      askUsage(chat);
      break;
    case 'assistant':
      for (const b of m.message?.content || []) {
        if (b.type === 'text' && !sub && b.text.trim()) emit(chat, { t: 'text', text: cut(b.text, 60_000) });
        else if (b.type === 'tool_use') {
          emit(chat, { t: 'tool', id: b.id, name: clean(b.name, 60), summary: toolSummary(b.name, b.input), sub });
        }
      }
      break;
    case 'user':
      if (!Array.isArray(m.message?.content)) break;
      for (const b of m.message.content) {
        if (b?.type !== 'tool_result') continue;
        emit(chat, { t: 'result', id: b.tool_use_id, error: Boolean(b.is_error), text: cut(resultText(b.content), 4000) });
      }
      break;
    case 'control_request':
      if (m.request?.subtype !== 'can_use_tool' || typeof m.request_id !== 'string') break;
      chat.pending.set(m.request_id, m.request.input || {});
      persist(chat, { pend: { id: m.request_id, input: m.request.input || {} } });
      emit(chat, {
        t: 'ask',
        id: m.request_id,
        tool: clean(m.request.display_name || m.request.tool_name, 60),
        summary: toolSummary(m.request.tool_name, m.request.input),
        detail: cut(JSON.stringify(m.request.input || {}, null, 2), 3000),
      });
      break;
    case 'control_response':
      onControlResponse(chat, m.response);
      break;
    case 'system':
      // 턴을 시작할 때(init)와 모드가 바뀔 때(status) 지금 값을 알려 준다.
      if (typeof m.permissionMode === 'string') setCfg(chat, { mode: clean(m.permissionMode, 30) });
      if (m.subtype === 'init' && typeof m.model === 'string' && !chat.model) {
        setCfg(chat, { model: chat.models.find((x) => x.id === m.model)?.value || clean(m.model, 80) });
      }
      break;
    case 'control_cancel_request':
      if (chat.pending.delete(m.request_id)) emit(chat, { t: 'asked', id: m.request_id, allow: false, cancelled: true });
      break;
    case 'result':
      chat.pending.clear();
      chat.usageAskedAt = 0; // 방금 쓴 만큼 달라졌으니 바로 다시 묻는다
      askUsage(chat);
      emit(chat, {
        t: 'done',
        error: Boolean(m.is_error),
        text: m.is_error ? cut(m.result || m.subtype || '실패했습니다.', 2000) : '',
        ms: Number(m.duration_ms) || 0,
      });
      break;
    case 'stderr':
      if (String(m.text || '').trim()) emit(chat, { t: 'error', text: cut(m.text, 2000) });
      break;
    case 'relay':
      if (m.event === 'exit') emit(chat, { t: 'end', code: Number(m.code) || 0 });
      else if (m.event === 'oversize') emit(chat, { t: 'error', text: '출력 한 줄이 너무 커서 생략했습니다.' });
      break;
    default:
  }
}

function sweep() {
  const now = Date.now();
  for (const chat of chats.values()) {
    const idle = now - Math.max(chat.updatedAt, chat.lastSeen);
    if ((chat.status === 'ended' || !connected(chat)) && idle > (chat.status === 'ended' ? KEEP_MS : KEEP_IDLE_MS)) discard(chat);
  }
}

function discard(chat) {
  chats.delete(chat.id);
  closed.add(chat.id);
  chat.waiter?.();
  flash(chat, { t: 'gone' });
  chat.subs.clear();
  chat.write = chat.write.then(() => unlink(fileOf(chat.id))).catch(() => {});
}

async function requireChat(hostId, chatId) {
  await ready;
  const chat = chats.get(chatId);
  if (!chat || chat.hostId !== hostId) throw fail(404, '대화를 찾을 수 없습니다. 이미 종료됐을 수 있습니다.');
  return chat;
}

export async function listChats(hostId) {
  await ready;
  sweep();
  return [...chats.values()]
    .filter((c) => c.hostId === hostId)
    .map(view)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function createChat(hostId, { name, folder }) {
  await ready;
  const host = await requireHost(hostId);
  const live = hostLive(host.id);
  if (!live.online) throw fail(409, `${host.label} 이(가) 연결돼 있지 않습니다. PC가 켜져 있는지 확인하세요.`);
  if (live.version < MIN_AGENT) {
    throw fail(409, '이 PC의 도우미가 오래돼 대화를 열 수 없습니다. "PC 추가"에서 설치 파일을 새로 받아 그 PC에서 실행하세요.');
  }
  const target = clean(folder, 400);
  if (!live.folders.includes(target)) throw fail(400, '열 수 있는 폴더가 아닙니다.');
  const title = clean(name, 60);
  if (!title) throw fail(400, '세션 이름을 입력하세요.');
  if ([...chats.values()].filter((c) => c.hostId === host.id).length >= MAX_CHATS_PER_HOST) {
    throw fail(409, '이 PC에 열린 대화가 너무 많습니다. 안 쓰는 대화를 종료하세요.');
  }
  const chat = newChat(randomBytes(8).toString('hex'), { hostId: host.id, name: title, folder: target, createdAt: Date.now() });
  chats.set(chat.id, chat);
  persist(chat, { meta: { hostId: chat.hostId, name: chat.name, folder: chat.folder, createdAt: chat.createdAt } });
  // 첫 입력으로 인사(initialize)를 넣어 두면 Claude 가 고를 수 있는 모델과 지금 권한 모드를 알려 준다.
  const init = randomBytes(8).toString('hex');
  chat.ctl.set(init, { kind: 'init', at: Date.now() });
  chat.stdin.push({ n: randomBytes(6).toString('hex'), line: JSON.stringify({ type: 'control_request', request_id: init, request: { subtype: 'initialize' } }) });
  // 새 대화는 자동 모드로 시작한다 (화면의 버튼으로 끌 수 있다).
  const auto = randomBytes(8).toString('hex');
  chat.ctl.set(auto, { kind: 'mode', value: 'auto' });
  chat.stdin.push({ n: randomBytes(6).toString('hex'), line: JSON.stringify({ type: 'control_request', request_id: auto, request: { subtype: 'set_permission_mode', mode: 'auto' } }) });
  try {
    await send(host, { type: 'chat', chatId: chat.id, name: title, folder: target });
  } catch (err) {
    discard(chat);
    throw err;
  }
  return view(chat);
}

// 붙여 넣은 그림들 [{ type, data(base64), thumb(data URL) }]. 화면이 미리 줄여서 보낸다.
function readImages(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_IMAGES) throw fail(400, `그림은 한 번에 ${MAX_IMAGES}장까지 보낼 수 있습니다.`);
  let total = 0;
  return list.map((i) => {
    const data = String(i?.data || '');
    const thumb = String(i?.thumb || '');
    total += data.length;
    if (!IMAGE_TYPES.has(i?.type) || !data || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw fail(400, '읽을 수 없는 그림입니다.');
    if (total > MAX_IMAGE_CHARS) throw fail(413, '그림이 너무 큽니다.');
    const okThumb = thumb.length <= MAX_THUMB_CHARS && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(thumb);
    return { type: i.type, data, thumb: okThumb ? thumb : '' };
  });
}

// 브라우저가 보낸 입력: 메시지(그림 포함) / 권한 답 / 중단 / 모델 / 권한 모드.
export async function chatInput(hostId, chatId, body) {
  const chat = await requireChat(hostId, chatId);
  if (chat.status === 'ended') throw fail(409, '종료된 대화입니다.');
  if (!connected(chat)) {
    // 메시지를 보내면 끊긴 대화를 되살려서 잇는다. 나머지(권한 답·중단·설정)는 옛 프로세스의 것이라 보낼 데가 없다.
    if (typeof body.text !== 'string') throw fail(409, 'PC와 연결이 끊겼습니다. 메시지를 보내면 대화를 다시 연결합니다.');
    await revive(chat);
  }
  const push = (obj) => {
    chat.stdin.push({ n: randomBytes(6).toString('hex'), line: JSON.stringify(obj) });
    chat.waiter?.();
  };
  const control = (kind, value, request) => {
    const id = randomBytes(8).toString('hex');
    chat.ctl.set(id, { kind, value });
    push({ type: 'control_request', request_id: id, request });
  };
  if (typeof body.text === 'string') {
    const text = body.text.replace(/\r\n?/g, '\n').trim().slice(0, 20_000);
    const images = readImages(body.images);
    if (!text && !images.length) throw fail(400, '메시지를 입력하세요.');
    const content = images.length
      ? [...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: i.data } })), ...(text ? [{ type: 'text', text }] : [])]
      : text;
    push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' });
    // 원본은 Claude 에게만 가고, 화면과 파일에는 작은 미리보기만 남긴다.
    emit(chat, images.length ? { t: 'user', text, images: images.map((i) => i.thumb) } : { t: 'user', text });
  } else if (typeof body.model === 'string') {
    const model = clean(body.model, 80);
    if (!/^[\w.[\]-]+$/.test(model)) throw fail(400, '잘못된 모델입니다.');
    control('model', model, { subtype: 'set_model', model });
  } else if (typeof body.mode === 'string') {
    if (!MODES.has(body.mode)) throw fail(400, '잘못된 모드입니다.');
    control('mode', body.mode, { subtype: 'set_permission_mode', mode: body.mode });
  } else if (body.answer) {
    const id = String(body.answer.id || '');
    if (!chat.pending.has(id)) throw fail(409, '이미 처리된 요청입니다.');
    const allow = Boolean(body.answer.allow);
    const response = allow
      ? { behavior: 'allow', updatedInput: chat.pending.get(id) }
      : { behavior: 'deny', message: 'The user denied this action.' };
    chat.pending.delete(id);
    push({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
    emit(chat, { t: 'asked', id, allow });
  } else if (body.interrupt) {
    push({ type: 'control_request', request_id: randomBytes(8).toString('hex'), request: { subtype: 'interrupt' } });
  } else {
    throw fail(400, '잘못된 요청입니다.');
  }
}

export async function closeChat(hostId, chatId) {
  const chat = await requireChat(hostId, chatId);
  chat.closing = true;
  chat.waiter?.(); // 연결된 중계는 곧바로 Claude 를 끝내고 물러난다
  await new Promise((ok) => setTimeout(ok, 300));
  discard(chat);
}

export async function dropHostChats(hostId) {
  await ready;
  for (const chat of [...chats.values()]) if (chat.hostId === hostId) discard(chat);
}

// 보관된 이벤트(last 다음부터)를 곧바로 넘기고, 이후 이벤트를 계속 넘긴다. 구독 해제 함수를 돌려준다.
export async function subscribe(hostId, chatId, last, fn) {
  const chat = await requireChat(hostId, chatId);
  fn({ t: 'status', ...statusOf(chat) });
  fn({ t: 'cfg', ...cfgOf(chat) });
  if (chat.usage) fn({ t: 'usage', ...chat.usage });
  askModels(chat);
  askUsage(chat);
  for (const ev of chat.events) if (ev.n > last) fn(ev);
  chat.subs.add(fn);
  autoRevive(chat);
  return () => chat.subs.delete(fn);
}

export async function getChat(hostId, chatId) {
  return view(await requireChat(hostId, chatId));
}

// 중계가 어느 대화의 것인지. 서버가 모르는 대화면(파일이 지워진 경우) 다시 만든다.
async function relayChat(host, chatId, meta = {}) {
  await ready;
  if (!CHAT_ID.test(chatId)) throw fail(400, '잘못된 대화입니다.');
  if (closed.has(chatId)) return null;
  let chat = chats.get(chatId);
  if (chat && chat.hostId !== host.id) throw fail(403, '다른 PC의 대화입니다.');
  if (!chat) {
    chat = newChat(chatId, { hostId: host.id, name: clean(meta.name, 60), folder: clean(meta.folder, 400), createdAt: Date.now() });
    chats.set(chatId, chat);
    persist(chat, { meta: { hostId: chat.hostId, name: chat.name, folder: chat.folder, createdAt: chat.createdAt } });
  }
  const was = connected(chat);
  chat.lastSeen = Date.now();
  if (chat.status === 'starting') setStatus(chat, 'idle');
  else if (!was) flash(chat, { t: 'status', ...statusOf(chat) });
  return chat;
}

// 중계가 올린 출력 줄들. from 은 첫 줄의 번호. 다음에 받을 번호를 돌려준다.
export async function relayOut(host, chatId, from, lines) {
  const chat = await relayChat(host, chatId);
  if (!chat) return { next: from + lines.length, close: true };
  if (chat.resync) {
    chat.nextLine = from;
    chat.resync = false;
  }
  if (from > chat.nextLine) return { next: chat.nextLine };
  for (const line of lines.slice(chat.nextLine - from)) {
    chat.nextLine += 1;
    onLine(chat, line);
  }
  return { next: chat.nextLine };
}

// 중계의 입력 대기 1회. after 는 중계가 마지막으로 처리한 입력의 n.
export async function relayIn(host, chatId, body, onClose) {
  const chat = await relayChat(host, chatId, body);
  if (!chat) return { stdin: [], close: true };
  const at = chat.stdin.findIndex((x) => x.n === body.after);
  if (at >= 0) chat.stdin.splice(0, at + 1);
  chat.waiter?.(); // 같은 대화의 이전 연결이 남아 있으면 놓아준다
  if (!chat.stdin.length && !chat.closing) {
    let mine;
    await new Promise((ok) => {
      const timer = setTimeout(ok, HOLD_MS);
      mine = () => { clearTimeout(timer); ok(); };
      chat.waiter = mine;
      onClose(mine);
    });
    if (chat.waiter === mine) chat.waiter = null;
    chat.lastSeen = Date.now();
  }
  // 한 번에 내려 주는 양을 묶는다 (나머지는 다음 대기에서).
  let n = 0;
  for (let size = 0; n < chat.stdin.length; n += 1) {
    size += chat.stdin[n].line.length;
    if (n && size > MAX_IN_CHARS) break;
  }
  return { stdin: chat.stdin.slice(0, n), close: chat.closing || closed.has(chatId) };
}
