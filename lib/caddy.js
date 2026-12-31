// Caddy 도메인 맵핑 — "https://<도메인>" → "http(s)://<대상>" 리버스 프록시를
// Caddy admin API 로 실시간 반영한다.
//
// 진실의 원천은 data/caddy-mappings.json. Caddy 에 넣은 설정은 Caddy 재기동
// (Caddyfile 재로딩) 때 사라지므로, 주기적으로 실제 설정과 비교해 다르면 다시 넣는다.
// ysadmin 이 넣은 항목은 `@id` 가 `ysadmin-` 로 시작한다 — 그 외 항목(Caddyfile 로
// 정의된 사이트)은 읽기만 하고 절대 건드리지 않는다.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { logger } from './logger.js';

const DATA_FILE = resolve(process.cwd(), 'data', 'caddy-mappings.json');

const ADMIN_URL = (process.env.CADDY_ADMIN_URL || 'http://127.0.0.1:2019').replace(/\/+$/, '');
// Caddy 컨테이너 "안"에서 HTTPS 를 받는 포트. 이 포트를 listen 하는 서버에 라우트를 넣는다.
const HTTPS_PORT = String(process.env.CADDY_HTTPS_PORT || '443');
// 인증서 발급 확인용 — ysadmin 에서 Caddy 의 HTTPS 포트에 닿는 주소 (호스트 게시 포트).
const PROBE_ADDR = process.env.CADDY_PROBE_ADDR ?? '127.0.0.1:8443';
const SYNC_INTERVAL_MS = Number(process.env.CADDY_SYNC_INTERVAL_MS ?? 15_000);
const ADMIN_TIMEOUT_MS = 10_000;

const ROUTE_PREFIX = 'ysadmin-route-';
const POLICY_ID = 'ysadmin-tls';

// ── 저장소 ─────────────────────────────────────────────────────────

let cache = null;
let writeQueue = Promise.resolve();

async function ensureLoaded() {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(await readFile(DATA_FILE, 'utf8'));
    cache = Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    cache = [];
  }
  return cache;
}

function persist() {
  const snapshot = JSON.stringify(cache, null, 2);
  writeQueue = writeQueue
    .then(async () => {
      await mkdir(dirname(DATA_FILE), { recursive: true });
      await writeFile(DATA_FILE, snapshot, 'utf8');
    })
    .catch((err) => console.error('[caddy] persist failed:', err));
  return writeQueue;
}

// ── 입력 검증 ──────────────────────────────────────────────────────

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// "https://autogame.duckdns.org/" → "autogame.duckdns.org"
// 점이 없는 이름("autogame")은 Caddyfile 의 와일드카드 도메인(*.dodsas.duckdns.org)
// 아래 서브도메인으로 본다 → "autogame.dodsas.duckdns.org".
export function normalizeHost(input) {
  let s = String(input ?? '').trim().toLowerCase();
  if (!s) throw badRequest('도메인이 비어 있습니다.');
  if (/^http:\/\//.test(s)) throw badRequest('도메인은 HTTPS 로만 서비스됩니다. http:// 는 빼고 입력하세요.');
  s = s.replace(/^https:\/\//, '').replace(/\/+$/, '').replace(/\.$/, '');
  if (/^[a-z0-9-]+$/.test(s)) {
    const bases = baseDomains();
    if (bases.length !== 1) {
      throw badRequest('기본 도메인을 알 수 없습니다. 전체 도메인을 입력하세요. (예: autogame.dodsas.duckdns.org)');
    }
    s = `${s}.${bases[0]}`;
  }
  if (/[/:?#@]/.test(s)) throw badRequest('도메인에는 포트·경로를 넣을 수 없습니다. (예: autogame.duckdns.org)');
  if (!HOST_RE.test(s)) throw badRequest(`올바른 도메인이 아닙니다: ${s}`);
  return s;
}

// "dodsas.iptime.org:2222" → "http://dodsas.iptime.org:2222"
export function normalizeUpstream(input) {
  let s = String(input ?? '').trim();
  if (!s) throw badRequest('대상 주소가 비어 있습니다.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw badRequest(`올바른 대상 주소가 아닙니다: ${s}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw badRequest('대상 주소는 http:// 또는 https:// 만 지원합니다.');
  }
  if (u.username || u.password) throw badRequest('대상 주소에 계정 정보는 넣을 수 없습니다.');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) {
    throw badRequest('대상 주소에 경로는 넣을 수 없습니다. (예: http://dodsas.iptime.org:2222)');
  }
  if (!u.hostname) throw badRequest('대상 주소에 호스트가 없습니다.');
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return `${u.protocol}//${u.hostname}:${port}`;
}

// ── Caddy 설정 조각 ────────────────────────────────────────────────

function buildRoute(m) {
  const u = new URL(m.upstream);
  const proxy = {
    handler: 'reverse_proxy',
    upstreams: [{ dial: `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}` }],
  };
  if (u.protocol === 'https:') {
    proxy.transport = {
      protocol: 'http',
      tls: m.tlsInsecure ? { insecure_skip_verify: true } : {},
    };
    // HTTPS 대상은 자기 호스트명으로 요청받아야 인증서/가상호스트가 맞는다.
    proxy.headers = { request: { set: { Host: ['{http.reverse_proxy.upstream.hostport}'] } } };
  }
  return {
    '@id': ROUTE_PREFIX + m.id,
    match: [{ host: [m.host] }],
    handle: [{ handler: 'subroute', routes: [{ handle: [proxy] }] }],
    terminal: true,
  };
}

// 키 순서에 무관한 비교용 직렬화 (Caddy 는 PATCH 후 키를 재정렬해 돌려준다).
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

const isManagedRoute = (r) => typeof r?.['@id'] === 'string' && r['@id'].startsWith(ROUTE_PREFIX);

function routeHosts(route) {
  return (route.match || []).flatMap((m) => m.host || []);
}

// "*.a.b" 는 한 단계 서브도메인만 덮는다 (인증서 와일드카드 규칙과 동일).
function covers(subject, host) {
  if (subject === host) return true;
  if (!subject.startsWith('*.')) return false;
  const idx = host.indexOf('.');
  return idx > 0 && host.slice(idx + 1) === subject.slice(2);
}

function describeUpstream(route) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.handler === 'reverse_proxy') {
      for (const up of node.upstreams || []) if (up.dial) found.push(up.dial);
    }
    if (node.handler === 'static_response' && node.abort) found.push('(연결 끊음)');
    Object.values(node).forEach(walk);
  };
  walk(route.handle);
  return found.join(', ') || '(기타 핸들러)';
}

// ── admin API ──────────────────────────────────────────────────────

class CaddyError extends Error {
  constructor(message, { rejected = false, conflict = false } = {}) {
    super(message);
    this.rejected = rejected; // Caddy 가 설정 자체를 거부함 (입력 문제)
    this.conflict = conflict; // 그 사이 다른 쪽에서 설정이 바뀜 (재시도하면 됨)
  }
}

// fetch(undici) 는 Sec-Fetch-Mode 헤더를 붙이는데, Caddy 는 그 헤더가 있으면 브라우저
// 요청으로 보고 Origin 검사를 걸어 403 을 낸다. 그래서 node:http 를 직접 쓴다.
function rawRequest(method, url, headers, payload) {
  return new Promise((resolvePromise, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { method, headers, timeout: ADMIN_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolvePromise({
          status: res.statusCode,
          etag: res.headers.etag || null,
          text: Buffer.concat(chunks).toString('utf8'),
        }),
      );
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function admin(method, path, { body, ifMatch } = {}) {
  const headers = {};
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  if (ifMatch) headers['If-Match'] = ifMatch;
  let res;
  try {
    res = await rawRequest(method, new URL(ADMIN_URL + path), headers, payload);
  } catch (err) {
    throw new CaddyError(
      `Caddy admin API(${ADMIN_URL}) 에 연결할 수 없습니다 (${err.code || err.message}).`,
    );
  }
  const { text } = res;
  if (res.status < 200 || res.status >= 300) {
    let detail = text;
    try {
      detail = JSON.parse(text).error || text;
    } catch {
      /* 본문이 JSON 이 아님 */
    }
    throw new CaddyError(`Caddy 가 요청을 거부했습니다 (${res.status}): ${detail}`.trim(), {
      rejected: res.status === 400,
      conflict: res.status === 412,
    });
  }
  return { data: text ? JSON.parse(text) : null, etag: res.etag };
}

// ── 동기화 ─────────────────────────────────────────────────────────

const state = {
  ok: false,
  error: '아직 Caddy 와 동기화하지 않았습니다.',
  lastSyncAt: null,
  lastAppliedAt: null,
  server: null,
  dnsChallenge: false,
  external: [], // Caddyfile 등 ysadmin 밖에서 정의된 라우트 (읽기 전용 표시)
  applied: new Set(), // Caddy 에 실제로 들어가 있는 맵핑 id
  conflicts: new Map(), // 맵핑 id → 사유
};

// Caddyfile 에 와일드카드 사이트로 정의된 기본 도메인 목록 (마지막 동기화 기준).
function baseDomains() {
  const out = new Set();
  for (const e of state.external) {
    for (const h of e.hosts) if (h.startsWith('*.')) out.add(h.slice(2));
  }
  return [...out];
}

export function plan(apps, mappings) {
  const servers = apps?.http?.servers || {};
  const serverName = Object.keys(servers).find((name) =>
    (servers[name].listen || []).some((addr) => String(addr).endsWith(`:${HTTPS_PORT}`)),
  );
  if (!serverName) {
    throw new CaddyError(`Caddy 설정에 :${HTTPS_PORT} 를 listen 하는 서버가 없습니다.`);
  }
  const server = servers[serverName];
  const routes = server.routes || [];
  const otherRoutes = routes.filter((r) => !isManagedRoute(r));
  const currentManaged = routes.filter(isManagedRoute);

  const policies = apps?.tls?.automation?.policies || [];
  const otherPolicies = policies.filter((p) => p['@id'] !== POLICY_ID);
  const currentPolicy = policies.find((p) => p['@id'] === POLICY_ID) || null;
  // Caddyfile 의 DNS-01(duckdns) 발급 설정을 그대로 빌려 쓴다.
  const dnsPolicy = otherPolicies.find((p) => (p.issuers || []).some((i) => i?.challenges?.dns));
  const coveredSubjects = otherPolicies.flatMap((p) => p.subjects || []);

  // Caddyfile 에 이미 정확히 같은 호스트가 있으면 그쪽이 주인 — 덮어쓰지 않는다.
  const externalExact = new Set(
    otherRoutes.flatMap(routeHosts).filter((h) => !h.startsWith('*.')),
  );
  const conflicts = new Map();
  const desired = [];
  for (const m of mappings) {
    if (!m.enabled) continue;
    if (externalExact.has(m.host)) {
      conflicts.set(m.id, 'Caddyfile 에 이미 정의된 도메인입니다.');
      continue;
    }
    desired.push(m);
  }

  const desiredRoutes = desired.map(buildRoute);
  const policyHosts = dnsPolicy
    ? desired.map((m) => m.host).filter((h) => !coveredSubjects.some((s) => covers(s, h)))
    : [];
  const desiredPolicy = policyHosts.length
    ? { '@id': POLICY_ID, subjects: policyHosts, issuers: dnsPolicy.issuers }
    : null;

  const changed =
    canon(currentManaged) !== canon(desiredRoutes) || canon(currentPolicy) !== canon(desiredPolicy);

  let nextApps = null;
  if (changed) {
    nextApps = structuredClone(apps);
    // ysadmin 라우트를 맨 앞에 — 와일드카드(*.도메인 → abort) 블록보다 먼저 매칭돼야 한다.
    nextApps.http.servers[serverName].routes = [...desiredRoutes, ...otherRoutes];
    if (desiredPolicy || currentPolicy) {
      nextApps.tls ??= {};
      nextApps.tls.automation ??= {};
      nextApps.tls.automation.policies = desiredPolicy
        ? [desiredPolicy, ...otherPolicies]
        : otherPolicies;
    }
  }

  const external = otherRoutes
    .map((r) => ({ hosts: routeHosts(r), upstream: describeUpstream(r) }))
    .filter((r) => r.hosts.length);

  return {
    serverName,
    nextApps,
    conflicts,
    external,
    dnsChallenge: Boolean(dnsPolicy),
    appliedIds: desired.map((m) => m.id),
  };
}

let syncChain = Promise.resolve();

// 한 번에 하나씩만 동기화 (CRUD 와 주기 동기화가 겹치지 않게 직렬화).
export function syncNow() {
  const run = syncChain.then(doSync);
  syncChain = run.catch(() => {});
  return run;
}

async function doSync() {
  const mappings = await ensureLoaded();
  try {
    let result;
    for (let attempt = 0; ; attempt++) {
      const { data: apps, etag } = await admin('GET', '/config/apps');
      result = plan(apps, mappings);
      if (!result.nextApps) break;
      try {
        await admin('PATCH', '/config/apps', { body: result.nextApps, ifMatch: etag });
        state.lastAppliedAt = new Date().toISOString();
        logger.info('caddy', 'Caddy 설정 반영', {
          server: result.serverName,
          hosts: mappings.filter((m) => result.appliedIds.includes(m.id)).map((m) => m.host),
        });
        break;
      } catch (err) {
        if (err.conflict && attempt < 2) continue;
        throw err;
      }
    }
    const wasOk = state.ok;
    state.ok = true;
    state.error = null;
    state.server = result.serverName;
    state.dnsChallenge = result.dnsChallenge;
    state.external = result.external;
    state.applied = new Set(result.appliedIds);
    state.conflicts = result.conflicts;
    state.lastSyncAt = new Date().toISOString();
    if (!wasOk) logger.info('caddy', 'Caddy 연결됨', { admin: ADMIN_URL });
    probeCerts().catch(() => {});
  } catch (err) {
    if (state.ok || state.lastSyncAt === null) {
      logger.error('caddy', 'Caddy 동기화 실패', { error: err.message });
    }
    state.ok = false;
    state.error = err.message;
    state.applied = new Set();
    state.lastSyncAt = new Date().toISOString();
    throw err;
  }
}

// ── 인증서 확인 ────────────────────────────────────────────────────
// Caddy 의 HTTPS 포트에 SNI 로 직접 접속해 그 도메인의 인증서가 준비됐는지 본다.

const certs = new Map(); // host → { ok, issuer, validTo, error, checkedAt }
const CERT_OK_TTL_MS = 10 * 60 * 1000;

function probeCert(host) {
  const [probeHost, probePort] = PROBE_ADDR.split(':');
  return new Promise((done) => {
    const finish = (r) => {
      socket.destroy();
      done({ ...r, checkedAt: Date.now() });
    };
    const socket = tls.connect(
      { host: probeHost, port: Number(probePort), servername: host, rejectUnauthorized: false },
      () => {
        const cert = socket.getPeerCertificate();
        const names = String(cert?.subjectaltname || '')
          .split(',')
          .map((s) => s.trim().replace(/^DNS:/, '').toLowerCase());
        if (!cert?.valid_to || !names.some((n) => covers(n, host))) {
          return finish({ ok: false, error: '이 도메인의 인증서가 아직 없습니다.' });
        }
        if (new Date(cert.valid_to).getTime() < Date.now()) {
          return finish({ ok: false, error: '인증서가 만료되었습니다.' });
        }
        finish({
          ok: true,
          issuer: cert.issuer?.O || cert.issuer?.CN || null,
          validTo: new Date(cert.valid_to).toISOString(),
        });
      },
    );
    socket.setTimeout(5000, () => finish({ ok: false, error: '인증서 확인 시간 초과' }));
    // 인증서가 아직 없으면 Caddy 가 핸드셰이크를 거절한다 → 발급 대기 중.
    socket.on('error', () => finish({ ok: false, error: '인증서 발급 대기 중' }));
  });
}

async function probeCerts() {
  if (!PROBE_ADDR) return;
  const mappings = await ensureLoaded();
  const live = new Set();
  await Promise.all(
    mappings
      .filter((m) => state.applied.has(m.id))
      .map(async (m) => {
        live.add(m.host);
        const prev = certs.get(m.host);
        if (prev?.ok && Date.now() - prev.checkedAt < CERT_OK_TTL_MS) return;
        certs.set(m.host, await probeCert(m.host));
      }),
  );
  for (const host of certs.keys()) if (!live.has(host)) certs.delete(host);
}

// ── 공개 API ───────────────────────────────────────────────────────

function mappingState(m) {
  if (!m.enabled) return { state: 'disabled', stateText: '꺼짐' };
  if (state.conflicts.has(m.id)) return { state: 'conflict', stateText: state.conflicts.get(m.id) };
  if (!state.ok || !state.applied.has(m.id)) {
    return { state: 'pending', stateText: 'Caddy 에 아직 반영되지 않았습니다.' };
  }
  const cert = PROBE_ADDR ? certs.get(m.host) : { ok: true };
  if (cert && !cert.ok) return { state: 'cert', stateText: cert.error };
  return { state: 'active', stateText: '동작 중' };
}

export async function getOverview() {
  const mappings = await ensureLoaded();
  return {
    status: {
      ok: state.ok,
      error: state.error,
      lastSyncAt: state.lastSyncAt,
      lastAppliedAt: state.lastAppliedAt,
      adminUrl: ADMIN_URL,
      server: state.server,
      dnsChallenge: state.dnsChallenge,
      baseDomains: baseDomains(),
    },
    mappings: mappings.map((m) => {
      const cert = certs.get(m.host);
      return {
        ...m,
        ...mappingState(m),
        cert: cert ? { ok: cert.ok, issuer: cert.issuer ?? null, validTo: cert.validTo ?? null } : null,
      };
    }),
    external: state.external,
  };
}

// 저장소를 바꾸고 즉시 Caddy 에 반영. Caddy 가 설정을 거부하면 되돌린다.
// Caddy 에 연결만 안 되는 경우는 저장은 유지하고(warning) 다음 주기에 반영된다.
async function mutate(change) {
  await ensureLoaded();
  const before = structuredClone(cache);
  const result = change();
  let warning = null;
  try {
    await syncNow();
  } catch (err) {
    if (err.rejected) {
      cache = before;
      await syncNow().catch(() => {});
      throw badRequest(err.message);
    }
    warning = `저장했지만 아직 Caddy 에 반영하지 못했습니다: ${err.message}`;
  }
  await persist();
  return { result, warning };
}

function assertUniqueHost(host, exceptId) {
  if (cache.some((m) => m.host === host && m.id !== exceptId)) {
    const err = new Error(`이미 등록된 도메인입니다: ${host}`);
    err.status = 409;
    throw err;
  }
}

export async function addMapping({ host, upstream, memo, tlsInsecure }) {
  await ensureLoaded();
  const mapping = {
    id: randomUUID(),
    host: normalizeHost(host),
    upstream: normalizeUpstream(upstream),
    memo: String(memo ?? '').trim(),
    tlsInsecure: Boolean(tlsInsecure),
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  assertUniqueHost(mapping.host);
  const { warning } = await mutate(() => cache.push(mapping));
  logger.info('caddy', '도메인 맵핑 추가', { host: mapping.host, upstream: mapping.upstream });
  return { mapping, warning };
}

export async function updateMapping(id, patch) {
  await ensureLoaded();
  const idx = cache.findIndex((m) => m.id === id);
  if (idx === -1) return null;
  const next = { ...cache[idx] };
  if (patch.host !== undefined) next.host = normalizeHost(patch.host);
  if (patch.upstream !== undefined) next.upstream = normalizeUpstream(patch.upstream);
  if (patch.memo !== undefined) next.memo = String(patch.memo ?? '').trim();
  if (patch.tlsInsecure !== undefined) next.tlsInsecure = Boolean(patch.tlsInsecure);
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  assertUniqueHost(next.host, id);
  const { warning } = await mutate(() => {
    cache[idx] = next;
  });
  logger.info('caddy', '도메인 맵핑 변경', {
    host: next.host,
    upstream: next.upstream,
    enabled: next.enabled,
  });
  return { mapping: next, warning };
}

export async function removeMapping(id) {
  await ensureLoaded();
  const idx = cache.findIndex((m) => m.id === id);
  if (idx === -1) return null;
  const [removed] = structuredClone(cache.slice(idx, idx + 1));
  const { warning } = await mutate(() => cache.splice(idx, 1));
  logger.info('caddy', '도메인 맵핑 삭제', { host: removed.host });
  return { warning };
}

export function startCaddySync() {
  const tick = () => syncNow().catch(() => {});
  tick();
  setInterval(tick, SYNC_INTERVAL_MS).unref();
}
