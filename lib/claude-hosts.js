// 원격지 PC 의 Claude Code 세션 목록 조회 / 새 세션 열기.
// PC 에 설치한 도우미(public/claude-agent.ps1)가 ysadmin 으로 먼저 접속(long-poll)해
// 상태를 보고하고 명령을 받아 간다. 회사망처럼 밖에서 접속할 수 없는 PC 도 되는 이유.
// 토큰은 발급 직후 1회만 노출하고 sha256 해시만 저장한다 (api-keys.js 와 같은 방식).
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const DATA_FILE = resolve(process.cwd(), 'data', 'claude-hosts.json');
// 설치 파일에 들어가는 등록 코드 [{ hash, expiresAt }]
const CODES_FILE = resolve(process.cwd(), 'data', 'claude-installers.json');
const CODE_TTL_MS = 24 * 60 * 60_000;
const MAX_HOSTS = 50;
export const AGENT_VERSION = 3; // public/claude-agent.ps1 의 $AgentVersion 과 같이 올린다
const HOLD_MS = Number(process.env.CLAUDE_AGENT_HOLD_MS || 20_000);
const ONLINE_GRACE_MS = 60_000; // 도우미가 명령을 실행하는 동안(최대 약 40초)은 poll 이 없다
const COMMAND_TIMEOUT_MS = 55_000;
const NUDGE_INTERVAL_MS = 4_000;
const PERSIST_SEEN_MS = 5 * 60_000;
const SESSION_ID = /^session_[A-Za-z0-9]{8,64}$/;

let cache = null;
let codes = null;
let writeQueue = Promise.resolve();
// hostId → { poll, queue, waiters, sessions, folders, lastSeen, ... } (재시작하면 도우미가 다시 채운다)
const live = new Map();

export function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// 제어문자를 없애고 길이를 자른다.
export function clean(value, max) {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

async function readList(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return [];
  }
}

async function load() {
  if (!cache) {
    const list = await readList(DATA_FILE);
    cache ??= list;
  }
  return cache;
}

async function loadCodes() {
  if (!codes) {
    const list = await readList(CODES_FILE);
    codes ??= list;
  }
  codes = codes.filter((c) => c.expiresAt > Date.now());
  return codes;
}

function save(file = DATA_FILE) {
  writeQueue = writeQueue
    .then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(file === CODES_FILE ? codes : cache, null, 2), 'utf8');
      await rename(`${file}.tmp`, file);
    })
    .catch((err) => console.error('[claude-hosts] persist failed:', err));
  return writeQueue;
}

const hash = (raw) => createHash('sha256').update(raw, 'utf8').digest('hex');

function stateOf(id) {
  if (!live.has(id)) {
    live.set(id, {
      poll: null, queue: [], waiters: new Map(), sessions: [], folders: [],
      lastSeen: 0, lastNudge: 0, hostname: '', version: 0, claudeVersion: '',
    });
  }
  return live.get(id);
}

function isOnline(s) {
  return Boolean(s.poll) || Date.now() - s.lastSeen < ONLINE_GRACE_MS;
}

export async function requireHost(id) {
  const host = (await load()).find((h) => h.id === id);
  if (!host) throw fail(404, 'PC를 찾을 수 없습니다.');
  return host;
}

function view(host) {
  const s = stateOf(host.id);
  const online = isOnline(s);
  return {
    id: host.id,
    label: host.label,
    online,
    lastSeenAt: s.lastSeen ? new Date(s.lastSeen).toISOString() : host.lastSeenAt || null,
    hostname: s.hostname,
    claudeVersion: s.claudeVersion,
    outdated: online && s.version < AGENT_VERSION,
    folders: online ? s.folders : [],
    sessions: online
      ? s.sessions.map((x) => ({ ...x, name: host.aliases?.[x.id] || x.name }))
      : [],
  };
}

// PC 가 (다시) 연결됐을 때 부를 함수들 — 대화가 끊긴 중계를 되살리는 데 쓴다.
const onlineHooks = [];
export function onHostOnline(fn) {
  onlineHooks.push(fn);
}

// 대화(lib/claude-chats.js)가 쓰는 PC 의 현재 상태.
export function hostLive(id) {
  const s = stateOf(id);
  return { online: isOnline(s), version: s.version, folders: s.folders };
}

export async function listHosts({ fresh = false } = {}) {
  const hosts = await load();
  if (fresh) hosts.forEach((h) => nudge(stateOf(h.id)));
  return hosts.map(view);
}

// 화면을 보고 있을 때만 도우미가 곧바로 다시 보고하게 한다. 평소에는 HOLD_MS 마다 한 번.
function nudge(s) {
  if (!s.poll || Date.now() - s.lastNudge < NUDGE_INTERVAL_MS) return;
  s.lastNudge = Date.now();
  s.poll.release();
}

function newToken(host) {
  const token = `ysc_${randomBytes(32).toString('base64url')}`;
  host.tokenHash = hash(token);
  return token;
}

function requireLabel(label) {
  const v = clean(label, 40);
  if (!v) throw fail(400, '이름을 입력하세요.');
  return v;
}

// 설치 파일용 등록 코드. 하루 동안 여러 PC 에서 쓸 수 있고, PC 등록 말고는 아무것도 못 한다.
export async function createInstallCode() {
  await loadCodes();
  const code = `yse_${randomBytes(24).toString('base64url')}`;
  const expiresAt = Date.now() + CODE_TTL_MS;
  codes.push({ hash: hash(code), expiresAt });
  await save(CODES_FILE);
  return { code, expiresAt };
}

export async function isInstallCode(code) {
  if (!/^yse_[\w-]{20,64}$/.test(code || '')) return false;
  const h = hash(code);
  return (await loadCodes()).some((c) => c.hash === h);
}

// 설치 파일을 실행한 PC 를 목록에 올리고 그 PC 전용 토큰을 준다.
// 같은 PC 에서 다시 실행하면 새로 만들지 않고 토큰만 바꾼다 (이름·별칭 유지).
export async function enrollHost({ code, hostname, machineId }) {
  if (!(await isInstallCode(code))) {
    throw fail(403, '설치 파일이 만료됐습니다. ysadmin 의 Claude 탭에서 새로 받으세요.');
  }
  if (!/^[0-9a-f]{64}$/.test(machineId || '')) throw fail(400, 'PC 정보가 올바르지 않습니다.');
  await load();
  let host = cache.find((h) => h.machineId === machineId);
  if (!host) {
    if (cache.length >= MAX_HOSTS) throw fail(409, 'PC가 너무 많습니다. 안 쓰는 PC를 지우세요.');
    host = {
      id: randomBytes(8).toString('hex'),
      machineId,
      label: clean(hostname, 40) || 'PC',
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      aliases: {},
    };
    cache.push(host);
  } else {
    dropLive(host.id, 'PC에서 도우미를 다시 설치했습니다.');
  }
  const token = newToken(host);
  await save();
  return { host: view(host), token };
}

export async function renameHost(id, label) {
  const host = await requireHost(id);
  host.label = requireLabel(label);
  await save();
  return view(host);
}

function dropLive(id, message) {
  const s = live.get(id);
  if (!s) return;
  live.delete(id);
  s.poll?.release();
  for (const w of s.waiters.values()) w.reject(fail(409, message));
}

export async function removeHost(id) {
  const host = await requireHost(id);
  const s = stateOf(id);
  if (s.poll) {
    // 연결돼 있으면 PC 의 도우미도 스스로 지우게 한다. 꺼져 있던 PC 는 다음에 켜질 때 401 을 받는다.
    s.queue.push({ id: 'uninstall', type: 'uninstall' });
    s.poll.release();
    await new Promise((ok) => setTimeout(ok, 500));
  }
  cache.splice(cache.indexOf(host), 1);
  dropLive(id, 'PC가 삭제되었습니다.');
  await save();
}

export function send(host, command) {
  const s = stateOf(host.id);
  if (!isOnline(s)) throw fail(409, `${host.label} 이(가) 연결돼 있지 않습니다. PC가 켜져 있는지 확인하세요.`);
  const id = randomBytes(8).toString('hex');
  return new Promise((ok, reject) => {
    const done = (fn) => (v) => {
      clearTimeout(timer);
      s.waiters.delete(id);
      s.queue = s.queue.filter((c) => c.id !== id); // 늦게라도 실행되지 않게
      fn(v);
    };
    const timer = setTimeout(
      () => s.waiters.get(id)?.reject(fail(504, 'PC에서 응답이 없습니다. 잠시 뒤 목록을 확인하세요.')),
      COMMAND_TIMEOUT_MS,
    );
    s.waiters.set(id, { resolve: done(ok), reject: done(reject) });
    s.queue.push({ id, ...command });
    s.poll?.release();
  });
}

export async function openSession(id, { name, folder }) {
  const host = await requireHost(id);
  const s = stateOf(host.id);
  const target = clean(folder, 400);
  if (isOnline(s) && !s.folders.includes(target)) throw fail(400, '열 수 있는 폴더가 아닙니다.');
  // 명령줄 인자로 들어가므로 따옴표·역슬래시와 맨 앞의 - 는 뺀다 (도우미도 한 번 더 거른다).
  const title = clean(name, 60).replace(/["\\]/g, '').replace(/^-+/, '').trim();
  if (!title) throw fail(400, '세션 이름을 입력하세요.');
  const result = await send(host, { type: 'open', name: title, folder: target });
  if (!SESSION_ID.test(result.sessionId || '')) throw fail(502, '세션 주소를 받지 못했습니다.');
  return { id: result.sessionId, name: title, folder: target };
}

export async function closeSession(id, sessionId) {
  const host = await requireHost(id);
  if (!SESSION_ID.test(sessionId)) throw fail(400, '잘못된 세션입니다.');
  await send(host, { type: 'close', sessionId });
}

export async function renameSession(id, sessionId, name) {
  const host = await requireHost(id);
  if (!SESSION_ID.test(sessionId)) throw fail(400, '잘못된 세션입니다.');
  const v = clean(name, 60);
  // 빈 이름이면 원래 이름으로 되돌린다. 오래된 별칭은 100개까지만 남긴다.
  const rest = Object.entries(host.aliases || {}).filter(([k]) => k !== sessionId);
  host.aliases = Object.fromEntries(v ? [...rest.slice(-99), [sessionId, v]] : rest);
  await save();
}

export async function authenticateAgent(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('ysc_')) return null;
  const incoming = Buffer.from(hash(raw), 'hex');
  return (await load()).find((h) => timingSafeEqual(Buffer.from(h.tokenHash, 'hex'), incoming)) || null;
}

function cleanSessions(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && SESSION_ID.test(x.id))
    .slice(0, 50)
    .map((x) => ({
      id: x.id,
      name: clean(x.name, 80),
      folder: clean(x.folder, 400),
      status: ['busy', 'idle', 'waiting'].includes(x.status) ? x.status : '',
      startedAt: Number(x.startedAt) || null,
      updatedAt: Number(x.updatedAt) || null,
      closable: Boolean(x.closable),
    }))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

// 도우미의 보고 1회. 명령이 생기거나 HOLD_MS 가 지나면 명령 목록을 돌려준다.
export async function agentPoll(host, body, onClose) {
  const s = stateOf(host.id);
  const wasOnline = isOnline(s);
  s.lastSeen = Date.now();
  s.hostname = clean(body.hostname, 60);
  s.version = Number(body.version) || 0;
  s.claudeVersion = clean(body.claudeVersion, 40);
  s.sessions = cleanSessions(body.sessions);
  s.folders = (Array.isArray(body.folders) ? body.folders : [])
    .slice(0, 100).map((f) => clean(f, 400)).filter(Boolean);
  if (!host.lastSeenAt || s.lastSeen - Date.parse(host.lastSeenAt) > PERSIST_SEEN_MS) {
    host.lastSeenAt = new Date(s.lastSeen).toISOString();
    save();
  }
  for (const r of Array.isArray(body.results) ? body.results : []) {
    const w = s.waiters.get(r?.id);
    if (!w) continue;
    if (r.ok) w.resolve(r);
    else w.reject(fail(502, clean(r.error, 400) || 'PC에서 실패했습니다.'));
  }

  s.poll?.release(); // 같은 PC 의 이전 연결이 남아 있으면 놓아준다
  if (!wasOnline) for (const fn of onlineHooks) fn(host.id);
  let closed = false;
  if (!s.queue.length) {
    const poll = {};
    s.poll = poll;
    await new Promise((ok) => {
      const timer = setTimeout(ok, HOLD_MS);
      poll.release = () => { clearTimeout(timer); ok(); };
      onClose(() => { closed = true; poll.release(); });
    });
    // 그사이 같은 PC 가 새로 접속했으면 명령은 그 연결이 가져간다.
    if (s.poll !== poll) return [];
    s.poll = null;
  }
  if (closed) return [];
  s.lastSeen = Date.now();
  return s.queue.splice(0);
}
