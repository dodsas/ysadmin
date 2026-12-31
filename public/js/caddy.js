// 도메인 feature (프론트엔드) — Caddy 도메인 맵핑 표 렌더링
import { $, api } from './util.js';

const ctx = { tbody: null, lastJson: '' };

export function setCaddyContainer(el) {
  ctx.tbody = el;
}

const STATE_LABEL = {
  active: '동작 중',
  cert: '인증서 대기',
  pending: '미반영',
  conflict: '충돌',
  disabled: '꺼짐',
};

function renderRow(m) {
  const tr = document.createElement('tr');
  tr.dataset.id = m.id;
  tr.classList.toggle('is-disabled', !m.enabled);

  const stateCell = document.createElement('td');
  stateCell.className = 'apisite-icon-cell caddy-state';
  stateCell.dataset.state = m.state;
  stateCell.title = m.stateText || '';
  const dot = document.createElement('span');
  dot.className = 'dot';
  stateCell.appendChild(dot);

  const hostCell = document.createElement('td');
  hostCell.className = 'apisite-name-cell';
  const link = document.createElement('a');
  link.className = 'apisite-name';
  link.href = `https://${m.host}`;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.textContent = m.host;
  const badge = document.createElement('span');
  badge.className = 'caddy-badge';
  badge.dataset.state = m.state;
  badge.textContent = STATE_LABEL[m.state] || m.state;
  badge.title = m.stateText || '';
  hostCell.append(link, badge);

  const upCell = document.createElement('td');
  upCell.className = 'apisite-url-cell';
  const up = document.createElement('span');
  up.className = 'apisite-url';
  up.textContent = `→ ${m.upstream}`;
  upCell.appendChild(up);

  const memoCell = document.createElement('td');
  memoCell.className = 'apisite-purpose-cell';
  const notes = [];
  if (m.memo) notes.push(m.memo);
  if (m.state !== 'active' && m.state !== 'disabled' && m.stateText) notes.push(m.stateText);
  memoCell.textContent = notes.join(' · ') || '—';

  const actionsCell = document.createElement('td');
  actionsCell.className = 'apisite-actions-cell';
  const toggleBtn = document.createElement('button');
  toggleBtn.className = 'btn btn-ghost';
  toggleBtn.type = 'button';
  toggleBtn.textContent = m.enabled ? '끄기' : '켜기';
  toggleBtn.addEventListener('click', () =>
    mutate(`/api/caddy/mappings/${m.id}`, 'PATCH', { enabled: !m.enabled }),
  );
  const editBtn = document.createElement('button');
  editBtn.className = 'btn btn-ghost';
  editBtn.type = 'button';
  editBtn.title = '설정';
  editBtn.textContent = '⚙';
  editBtn.addEventListener('click', () => openDialog(m));
  const delBtn = document.createElement('button');
  delBtn.className = 'btn btn-danger';
  delBtn.type = 'button';
  delBtn.textContent = '삭제';
  delBtn.addEventListener('click', () => {
    if (!confirm(`정말 삭제하시겠습니까?\nhttps://${m.host} → ${m.upstream}`)) return;
    mutate(`/api/caddy/mappings/${m.id}`, 'DELETE');
  });
  actionsCell.append(toggleBtn, editBtn, delBtn);

  tr.append(stateCell, hostCell, upCell, memoCell, actionsCell);
  return tr;
}

function render(data) {
  // 5초 폴링마다 DOM 을 갈아엎지 않도록, 내용이 그대로면 건너뛴다.
  const json = JSON.stringify(data);
  if (json === ctx.lastJson) return;
  ctx.lastJson = json;

  const { status, mappings, external } = data;
  const statusEl = $('#caddy-status');
  statusEl.dataset.state = status.ok ? 'ok' : 'error';
  $('#caddy-status-text').textContent = status.ok
    ? `Caddy 연결됨 (${status.adminUrl})` +
      (status.dnsChallenge ? '' : ' · DNS 챌린지 설정 없음 — 인증서는 기본 방식으로 발급')
    : status.error || 'Caddy 에 연결할 수 없습니다.';

  const base = status.baseDomains?.[0];
  if (base) $('#caddy-base-example').textContent = `autogame.${base}`;

  const wrap = $('#caddy-table-wrap');
  const empty = $('#caddy-empty');
  ctx.tbody.innerHTML = '';
  wrap.hidden = !mappings.length;
  empty.hidden = Boolean(mappings.length);
  mappings.forEach((m) => ctx.tbody.appendChild(renderRow(m)));

  const extBox = $('#caddy-external');
  const extList = $('#caddy-external-list');
  extList.innerHTML = '';
  extBox.hidden = !external.length;
  for (const e of external) {
    const li = document.createElement('li');
    const hosts = document.createElement('span');
    hosts.className = 'caddy-external-host';
    hosts.textContent = e.hosts.join(', ');
    const up = document.createElement('span');
    up.className = 'caddy-external-up';
    up.textContent = `→ ${e.upstream}`;
    li.append(hosts, up);
    extList.appendChild(li);
  }
}

export async function refreshCaddy() {
  if (!ctx.tbody) return;
  render(await api('/api/caddy'));
}

async function mutate(path, method, body) {
  try {
    const out = await api(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    await refreshCaddy();
    if (out?.warning) alert(out.warning);
    return true;
  } catch (err) {
    alert(err.message);
    return false;
  }
}

export function setupCaddySyncButton() {
  const btn = $('#caddy-sync-btn');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      render(await api('/api/caddy/sync', { method: 'POST' }));
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
    }
  });
}

export function setupCaddyAddForm() {
  const form = $('#add-caddy-form');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    const ok = await mutate('/api/caddy/mappings', 'POST', {
      host: form.host.value,
      upstream: form.upstream.value,
      memo: form.memo.value,
    });
    submit.disabled = false;
    if (ok) form.reset();
  });
}

function openDialog(m) {
  const dlg = $('#caddy-settings-dialog');
  const form = $('#caddy-settings-form');
  form.host.value = m.host;
  form.upstream.value = m.upstream;
  form.memo.value = m.memo || '';
  form.tlsInsecure.checked = Boolean(m.tlsInsecure);
  form.dataset.id = m.id;
  dlg.showModal();
}

export function setupCaddySettingsDialog() {
  const dlg = $('#caddy-settings-dialog');
  const form = $('#caddy-settings-form');
  if (!dlg || !form) return;
  form.querySelector('[data-dialog-cancel]').addEventListener('click', () => dlg.close());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = form.dataset.id;
    if (!id) return;
    const ok = await mutate(`/api/caddy/mappings/${id}`, 'PATCH', {
      host: form.host.value,
      upstream: form.upstream.value,
      memo: form.memo.value,
      tlsInsecure: form.tlsInsecure.checked,
    });
    if (ok) dlg.close();
  });
}
