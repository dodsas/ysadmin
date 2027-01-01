// Claude 탭 — PC 별 Claude Code 세션 목록, 새 세션 열기, 도우미 설치 안내
import { $, api, formatDateTime } from './util.js';
import { openChat, setupChat } from './claude-chat.js';

const ctx = { box: null, hosts: [], lastKey: '' };
const FOLDER_KEY = 'claude.folder.';

export function setClaudeContainer(el) {
  ctx.box = el;
}

const sessionUrl = (id) => `https://claude.ai/code/${encodeURIComponent(id)}`;
const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const STATUS = { busy: '작업 중', waiting: '답변 기다림', idle: '대기 중' };
// 어떻게 붙은 세션인지: 이 화면에서 직접 주고받는 대화 / claude.ai 로 여는 Remote Control.
const KIND = {
  chat: { label: '직접', title: '이 화면에서 직접 주고받는 대화' },
  rc: { label: 'RC', title: 'Remote Control 세션 — claude.ai 에서 열립니다' },
};
function setKind(row, kind) {
  const badge = $('[data-kind]', row);
  row.dataset.kind = kind;
  badge.textContent = KIND[kind].label;
  badge.title = KIND[kind].title;
}
const CHAT_STATUS = { starting: '시작 중', busy: '작업 중', waiting: '승인 기다림', idle: '대기 중', ended: '종료됨' };

function ago(ms) {
  if (!ms) return '';
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  if (min < 1440) return `${Math.floor(min / 60)}시간 전`;
  return `${Math.floor(min / 1440)}일 전`;
}

function hostStatus(h) {
  if (h.online) return h.outdated ? '연결됨 · 도우미 업데이트 필요' : '연결됨';
  if (!h.lastSeenAt) return '연결을 기다리는 중';
  return `연결 안 됨 · ${formatDateTime(h.lastSeenAt).slice(5, 16)}`;
}

function sessionRow(host, s) {
  const row = $('#claude-session-row').content.firstElementChild.cloneNode(true);
  const link = $('a', row);
  // 새 창으로 연다: PWA 에서는 위에 겹친 창(또는 Claude 앱)으로 열려 뒤로가기로 돌아오고, 이 화면은 그대로 남는다.
  link.href = sessionUrl(s.id);
  row.dataset.status = s.status;
  setKind(row, 'rc');
  $('[data-name]', row).textContent = s.name || baseName(s.folder);
  $('[data-meta]', row).textContent = [STATUS[s.status], baseName(s.folder), s.status === 'busy' ? '' : ago(s.updatedAt || s.startedAt)]
    .filter(Boolean)
    .join(' · ');
  $('[data-action="session"]', row).addEventListener('click', () => openSessionDialog(host, s));
  return row;
}

// 이 화면에서 여는 대화. 누르면 claude.ai 가 아니라 대화 화면이 뜬다.
function chatRow(host, c) {
  const row = $('#claude-session-row').content.firstElementChild.cloneNode(true);
  const link = $('a', row);
  link.href = '#';
  link.removeAttribute('target');
  link.addEventListener('click', (e) => {
    e.preventDefault();
    openChat(host, c);
  });
  row.dataset.status = c.connected ? c.status : 'ended';
  // 중계가 끊겼어도 PC 가 붙어 있으면 열 때 대화를 이어 간다.
  const lost = c.online ? '쉬는 중 · 열면 이어짐' : 'PC 연결 끊김';
  setKind(row, 'chat');
  $('[data-name]', row).textContent = c.name;
  $('[data-meta]', row).textContent = [c.connected ? CHAT_STATUS[c.status] : lost, baseName(c.folder), c.status === 'busy' ? '' : ago(c.updatedAt)]
    .filter(Boolean)
    .join(' · ');
  $('[data-action="session"]', row).remove(); // 종료는 대화 화면 안에서
  return row;
}

function hostCard(host) {
  const node = $('#claude-host-row').content.firstElementChild.cloneNode(true);
  node.dataset.online = String(host.online);
  $('[data-label]', node).textContent = host.label;
  $('[data-status-text]', node).textContent = hostStatus(host);
  $('[data-action="settings"]', node).addEventListener('click', () => openHostDialog(host));

  const main = $('[data-action="new"]', node);
  main.disabled = !host.online;
  main.addEventListener('click', () => openNewDialog(host));

  const list = $('[data-sessions]', node);
  const chats = host.chats || [];
  if (host.sessions.length || chats.length) {
    list.append(...chats.map((c) => chatRow(host, c)), ...host.sessions.map((s) => sessionRow(host, s)));
  } else {
    const p = document.createElement('p');
    p.className = 'claude-none';
    p.textContent = host.online
      ? '열린 세션이 없습니다.'
      : 'PC를 켜고 Windows에 로그인하면 자동으로 연결됩니다.';
    list.append(p);
  }
  return node;
}

function render(hosts) {
  ctx.hosts = hosts;
  // 5초 폴링마다 DOM 을 갈아엎지 않는다. '몇 분 전' 때문에 1분에 한 번은 다시 그린다.
  const key = `${Math.floor(Date.now() / 60000)}${JSON.stringify(hosts)}`;
  if (key === ctx.lastKey) return;
  ctx.lastKey = key;
  if (!hosts.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = '등록된 PC가 없습니다. "PC 추가"에서 설치 파일을 받아 원격지 PC에서 실행하세요.';
    ctx.box.replaceChildren(p);
    return;
  }
  ctx.box.replaceChildren(...hosts.map(hostCard));
}

export async function refreshClaude() {
  if (!ctx.box) return;
  // 이 탭을 보고 있을 때만 PC 에 바로 새 상태를 달라고 한다.
  const visible = ctx.box.closest('.panel').classList.contains('is-active');
  const { hosts } = await api(`/api/claude${visible ? '?fresh=1' : ''}`);
  render(hosts);
  updateInstallState();
}

const send = (path, method, body) =>
  api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

// 실패하면 이유를 보이고 false.
async function attempt(fn) {
  try {
    await fn();
    return true;
  } catch (err) {
    alert(err.message);
    return false;
  } finally {
    refreshClaude().catch(() => {});
  }
}

// ── 설치 안내 ────────────────────────────────────────────────
let onlineBefore = new Set();

async function openInstallDialog() {
  await attempt(async () => {
    const { url, expiresAt } = await send('/api/claude/installer', 'POST');
    onlineBefore = new Set(ctx.hosts.filter((h) => h.online).map((h) => h.id));
    $('#claude-install-download').href = url;
    $('#claude-install-link').textContent = url;
    $('#claude-install-expires').textContent = formatDateTime(expiresAt).slice(5, 16);
    fillManual(url);
    $('#claude-install-dialog').showModal();
    updateInstallState();
  });
}

// 창을 연 뒤에 새로 연결된 PC 를 알려 준다.
function updateInstallState() {
  if (!$('#claude-install-dialog').open) return;
  const added = ctx.hosts.filter((h) => h.online && !onlineBefore.has(h.id)).map((h) => h.label);
  const el = $('#claude-install-state');
  el.dataset.online = String(added.length > 0);
  el.textContent = added.length ? `✓ ${added.join(', ')} 연결됐습니다.` : '설치한 PC를 기다리는 중…';
}

// 다운로드 URL(.../api/claude-agent/download/<code>)에서 서버 주소와 설치 코드를 뽑아
// 백신에 .cmd 가 막힐 때 그 PC에서 바로 붙여넣을 수동 설치 명령을 채운다.
function fillManual(url) {
  const marker = '/api/claude-agent/download/';
  const at = url.indexOf(marker);
  const server = at >= 0 ? url.slice(0, at) : new URL(url, location.href).origin;
  const code = at >= 0 ? url.slice(at + marker.length) : '';
  const cmd = `powershell -NoProfile -ExecutionPolicy Bypass -Command "`
    + `[Net.ServicePointManager]::SecurityProtocol='Tls12'; `
    + `$f=Join-Path $env:TEMP 'ysadmin-claude-agent.ps1'; `
    + `Invoke-WebRequest -UseBasicParsing '${server}/claude-agent.ps1' -OutFile $f; `
    + `& $f -Install -Server '${server}' -Code '${code}'"`;
  $('#claude-manual-cmd').textContent = cmd;
  $('#claude-api-server').textContent = server;
}

async function copyEl(btn, el, resetLabel) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(el.textContent);
    ok = true;
  } catch {
    // http 접속이면 clipboard API 가 없다 → 글자를 골라 두고 옛 방식으로 복사
    getSelection().selectAllChildren(el);
    ok = document.execCommand('copy');
  }
  btn.textContent = ok ? '복사했습니다' : '직접 골라 복사하세요';
  setTimeout(() => { btn.textContent = resetLabel; }, 2000);
}

// ── PC 설정 ────────────────────────────────────────────────
let dialogHost = null;

function openHostDialog(host) {
  dialogHost = host;
  const form = $('#claude-host-form');
  $('[data-host-info]', form).textContent = [host.hostname, host.claudeVersion && `Claude Code ${host.claudeVersion}`]
    .filter(Boolean)
    .join(' · ');
  form.label.value = host.label;
  $('#claude-host-dialog').showModal();
}

// ── 새 세션 ─────────────────────────────────────────────────
let newHost = null;

function openNewDialog(host) {
  newHost = host;
  const form = $('#claude-new-form');
  form.reset();
  setNewStep('form');
  $('h3', form).textContent = `${host.label} · 새 세션`;
  form.folder.replaceChildren(...host.folders.map((f) => new Option(f, f)));
  const last = localStorage.getItem(FOLDER_KEY + host.id);
  if (host.folders.includes(last)) form.folder.value = last;
  $('[data-no-folder]', form).hidden = host.folders.length > 0;
  $('[type="submit"]', form).disabled = !host.folders.length;
  $('#claude-new-dialog').showModal();
}

function setNewStep(step) {
  const form = $('#claude-new-form');
  form.dataset.step = step;
  $('[data-step-form]', form).hidden = step === 'done';
  $('[data-step-done]', form).hidden = step !== 'done';
  $('[type="submit"]', form).hidden = step === 'done';
  $('[type="submit"]', form).disabled = step === 'busy';
  $('[type="submit"]', form).textContent = step === 'busy' ? '여는 중…' : '열기';
  $('[data-dialog-cancel]', form).textContent = step === 'form' ? '취소' : '닫기';
  form.elements.name.disabled = form.folder.disabled = form.where.disabled = step === 'busy';
}

function defaultName(folder) {
  return `${baseName(folder)} ${formatDateTime(Date.now()).slice(5, 16)}`;
}

async function submitNew(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const host = newHost;
  const folder = form.folder.value;
  const name = form.elements.name.value.trim() || defaultName(folder);
  localStorage.setItem(FOLDER_KEY + host.id, folder);
  setNewStep('busy');
  if (form.where.value === 'chat') {
    let chat = null;
    const made = await attempt(async () => {
      ({ chat } = await send(`/api/claude/hosts/${host.id}/chats`, 'POST', { name, folder }));
    });
    if (newHost !== host || form.dataset.step !== 'busy') return;
    if (!made) return setNewStep('form');
    $('#claude-new-dialog').close();
    return openChat(host, chat);
  }
  let session = null;
  const ok = await attempt(async () => {
    ({ session } = await send(`/api/claude/hosts/${host.id}/sessions`, 'POST', { name, folder }));
  });
  if (newHost !== host || form.dataset.step !== 'busy') return; // 그사이 창을 닫았다
  if (!ok) return setNewStep('form');
  $('[data-done-name]', form).textContent = session.name;
  $('[data-done-link]', form).href = sessionUrl(session.id);
  setNewStep('done');
}

// ── 세션 설정 ────────────────────────────────────────────────
let dialogSession = null;

function openSessionDialog(host, s) {
  dialogSession = { host, s };
  const form = $('#claude-session-form');
  form.elements.name.value = s.name;
  $('[data-session-info]', form).textContent = `${host.label} · ${s.folder}`;
  $('[data-dialog-delete]', form).hidden = !s.closable;
  $('[data-not-closable]', form).hidden = s.closable;
  $('#claude-session-dialog').showModal();
}

export function setupClaudeDialogs() {
  for (const id of ['host', 'install', 'new', 'session']) {
    const dlg = $(`#claude-${id}-dialog`);
    $('[data-dialog-cancel]', dlg).addEventListener('click', () => dlg.close());
  }
  setupChat(() => refreshClaude().catch(() => {}));
  $('#add-claude-host-btn').addEventListener('click', openInstallDialog);
  $('#claude-install-copy').addEventListener('click', (e) => copyEl(e.currentTarget, $('#claude-install-link'), '링크 복사'));
  $('#claude-manual-copy').addEventListener('click', (e) => copyEl(e.currentTarget, $('#claude-manual-cmd'), '명령 복사'));
  $('#claude-new-dialog').addEventListener('close', () => {
    newHost = null;
  });
  $('[data-done-link]').addEventListener('click', () => $('#claude-new-dialog').close());

  const hostForm = $('#claude-host-form');
  hostForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { label: hostForm.label.value };
    if (await attempt(() => send(`/api/claude/hosts/${dialogHost.id}`, 'PATCH', body))) {
      $('#claude-host-dialog').close();
    }
  });
  $('[data-dialog-delete]', hostForm).addEventListener('click', async () => {
    const host = dialogHost;
    if (!confirm(`정말 삭제하시겠습니까?\n${host.label}\n\nPC가 연결돼 있으면 설치한 도우미도 함께 지웁니다. 열려 있는 세션은 그대로 있습니다.`)) return;
    if (await attempt(() => send(`/api/claude/hosts/${host.id}`, 'DELETE'))) $('#claude-host-dialog').close();
  });

  $('#claude-new-form').addEventListener('submit', submitNew);

  const sessionForm = $('#claude-session-form');
  sessionForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { host, s } = dialogSession;
    const name = sessionForm.elements.name.value;
    if (await attempt(() => send(`/api/claude/hosts/${host.id}/sessions/${s.id}`, 'PATCH', { name }))) {
      $('#claude-session-dialog').close();
    }
  });
  $('[data-dialog-delete]', sessionForm).addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const { host, s } = dialogSession;
    if (!confirm(`세션을 종료하시겠습니까?\n${s.name}\n\n하던 작업이 있으면 중단됩니다.`)) return;
    btn.disabled = true;
    const ok = await attempt(() => send(`/api/claude/hosts/${host.id}/sessions/${s.id}`, 'DELETE'));
    btn.disabled = false;
    if (ok) $('#claude-session-dialog').close();
  });
}
