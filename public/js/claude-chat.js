// Claude 대화 화면 — 원격지 PC 의 Claude Code 와 이 화면에서 직접 주고받는다.
// 내용은 SSE(/events)로 받고, 입력·권한 답·중단은 POST(/input)로 보낸다.
import { $, api } from './util.js';

const STATUS = { starting: '시작 중', busy: '작업 중', waiting: '승인 기다림', idle: '대기 중', ended: '종료됨' };
const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;

let cur = null; // { host, chat, es, live, tools, asks, status }
let onChange = () => {};

const dlg = () => $('#claude-chat-dialog');
const logEl = () => $('[data-chat-log]', dlg());
const path = () => `/api/claude/hosts/${cur.host.id}/chats/${cur.chat.id}`;

// ── 아주 작은 마크다운 ───────────────────────────────────────
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function md(text) {
  const out = [];
  text.split('```').forEach((part, i) => {
    if (i % 2) {
      out.push(`<pre><code>${esc(part.replace(/^[\w+-]*\n/, ''))}</code></pre>`);
      return;
    }
    let list = null;
    const para = [];
    const endPara = () => {
      if (para.length) out.push(`<p>${para.join('<br>')}</p>`);
      para.length = 0;
    };
    const endList = () => {
      if (list) out.push(`</${list}>`);
      list = null;
    };
    for (const line of part.split('\n')) {
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      const li = /^\s*(?:[-*]|(\d+)\.)\s+(.*)$/.exec(line);
      if (h) {
        endPara();
        endList();
        out.push(`<h4>${inline(h[2])}</h4>`);
      } else if (li) {
        endPara();
        const tag = li[1] ? 'ol' : 'ul';
        if (list !== tag) {
          endList();
          out.push(`<${tag}>`);
          list = tag;
        }
        out.push(`<li>${inline(li[2])}</li>`);
      } else if (!line.trim()) {
        endPara();
        endList();
      } else {
        endList();
        para.push(inline(line));
      }
    }
    endPara();
    endList();
  });
  return out.join('');
}

// ── 그리기 ──────────────────────────────────────────────────
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 맨 아래를 보고 있을 때만 새 내용을 따라 내려간다.
function add(node) {
  const box = logEl();
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  if (cur.live && node !== cur.live) box.insertBefore(node, cur.live);
  else box.append(node);
  if (stick) box.scrollTop = box.scrollHeight;
}

function dropLive() {
  cur.live?.remove();
  cur.live = null;
  cur.liveText = '';
}

function showStatus({ status, connected }) {
  cur.status = status;
  cur.connected = connected;
  const d = dlg();
  d.dataset.status = status;
  const label = connected ? STATUS[status] || '' : 'PC 연결 끊김';
  $('[data-chat-meta]', d).textContent = [cur.host.label, baseName(cur.chat.folder), label].filter(Boolean).join(' · ');
  const working = connected && (status === 'busy' || status === 'waiting');
  $('[data-chat-stop]', d).hidden = !working;
  const off = status === 'ended' || !connected;
  $('[data-chat-form] textarea', d).disabled = off;
  $('[data-chat-form] [type="submit"]', d).disabled = off;
  $('[data-chat-form] textarea', d).placeholder = status === 'ended' ? '종료된 대화입니다' : connected ? '메시지 입력' : 'PC와 연결되기를 기다리는 중…';
  if (status !== 'busy') dropLive();
}

function onEvent(ev) {
  switch (ev.t) {
    case 'status':
      showStatus(ev);
      break;
    case 'user':
      add(el('div', 'chat-msg chat-user', ev.text));
      break;
    case 'delta': // 아직 끝나지 않은 답 — 완성본(text)이 오면 지운다
      if (!cur.live) {
        cur.live = el('div', 'chat-msg chat-text chat-live');
        cur.liveText = '';
        add(cur.live);
      }
      cur.liveText += ev.text;
      cur.live.innerHTML = md(cur.liveText);
      add(cur.live);
      break;
    case 'text': {
      dropLive();
      const node = el('div', 'chat-msg chat-text');
      node.innerHTML = md(ev.text);
      add(node);
      break;
    }
    case 'tool': {
      dropLive();
      const node = el('details', `chat-tool${ev.sub ? ' chat-sub' : ''}`);
      const head = el('summary');
      head.append(el('b', '', ev.name), el('span', '', ev.summary));
      node.append(head, el('pre', '', ev.summary));
      cur.tools.set(ev.id, node);
      add(node);
      break;
    }
    case 'result': {
      const node = cur.tools.get(ev.id);
      if (!node) break;
      node.dataset.state = ev.error ? 'error' : 'ok';
      $('pre', node).textContent = ev.text || '(출력 없음)';
      break;
    }
    case 'ask': {
      dropLive();
      const node = el('div', 'chat-ask');
      node.append(el('div', 'chat-ask-title', `권한 요청 · ${ev.tool}`), el('div', 'chat-ask-summary', ev.summary));
      const more = el('details');
      more.append(el('summary', '', '자세히'), el('pre', '', ev.detail));
      const row = el('div', 'chat-ask-actions');
      const deny = el('button', 'btn btn-ghost', '거부');
      const allow = el('button', 'btn btn-primary', '허용');
      deny.type = allow.type = 'button';
      const answer = (ok) => async () => {
        deny.disabled = allow.disabled = true;
        try {
          await post({ answer: { id: ev.id, allow: ok } });
        } catch (err) {
          deny.disabled = allow.disabled = false;
          alert(err.message);
        }
      };
      deny.addEventListener('click', answer(false));
      allow.addEventListener('click', answer(true));
      row.append(deny, allow);
      node.append(more, row);
      cur.asks.set(ev.id, node);
      add(node);
      break;
    }
    case 'asked': {
      const node = cur.asks.get(ev.id);
      if (!node) break;
      node.dataset.state = ev.allow ? 'allow' : 'deny';
      $('.chat-ask-actions', node).replaceChildren(el('span', '', ev.cancelled ? '취소됨' : ev.allow ? '✓ 허용함' : '✕ 거부함'));
      break;
    }
    case 'done':
      dropLive();
      // 답을 못 받고 끝난 권한 요청은 더 누를 수 없게 한다.
      for (const node of cur.asks.values()) {
        if (!node.dataset.state) {
          node.dataset.state = 'deny';
          $('.chat-ask-actions', node).replaceChildren(el('span', '', '취소됨'));
        }
      }
      if (ev.error) add(el('div', 'chat-note chat-error', ev.text || '실패했습니다.'));
      break;
    case 'error':
      add(el('div', 'chat-note chat-error', ev.text));
      break;
    case 'end':
      dropLive();
      add(el('div', 'chat-note', `대화가 종료됐습니다${ev.code ? ` (코드 ${ev.code})` : ''}. PC에서 Claude Code 가 로그인돼 있는지 확인하세요.`));
      break;
    case 'gone':
      closeView();
      break;
    default:
  }
}

const post = (body) => api(`${path()}/input`, { method: 'POST', body: JSON.stringify(body) });

function connect() {
  const es = new EventSource(`${path()}/events`);
  cur.es = es;
  es.onmessage = (m) => {
    if (cur?.es === es) onEvent(JSON.parse(m.data));
  };
  es.onerror = () => {
    if (cur?.es !== es) return;
    dropLive();
    // 서버가 대화를 모르면(404) 브라우저가 다시 붙지 않는다.
    if (es.readyState === EventSource.CLOSED) {
      add(el('div', 'chat-note chat-error', '대화를 불러오지 못했습니다. 이미 종료됐을 수 있습니다.'));
      showStatus({ status: 'ended', connected: true });
    }
  };
}

export function openChat(host, chat) {
  closeStream();
  cur = { host, chat, es: null, live: null, liveText: '', tools: new Map(), asks: new Map(), status: chat.status, connected: true };
  const d = dlg();
  $('[data-chat-name]', d).textContent = chat.name;
  logEl().replaceChildren();
  showStatus(chat);
  fitViewport();
  if (!d.open) {
    d.showModal();
    history.pushState({ claudeChat: true }, ''); // 뒤로 가기(스와이프)가 이 화면만 닫게
  }
  connect();
  if (!matchMedia('(pointer: coarse)').matches) $('[data-chat-form] textarea', d).focus();
}

function closeStream() {
  cur?.es?.close();
  cur = null;
}

function closeView() {
  const d = dlg();
  if (d.open) d.close();
}

// iOS 는 키보드가 올라와도 창 높이가 그대로라, 보이는 영역 높이에 맞춘다.
function fitViewport() {
  const vv = window.visualViewport;
  dlg().style.setProperty('--chat-h', vv ? `${vv.height}px` : '100dvh');
  dlg().style.setProperty('--chat-top', vv ? `${vv.offsetTop}px` : '0px');
}

async function submit(e) {
  e.preventDefault();
  const area = $('[data-chat-form] textarea', dlg());
  const text = area.value.trim();
  if (!text || !cur) return;
  area.value = '';
  grow(area);
  try {
    await post({ text });
    const box = logEl();
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    area.value = text;
    grow(area);
    alert(err.message);
  }
}

function grow(area) {
  area.style.height = 'auto';
  area.style.height = `${Math.min(area.scrollHeight, 160)}px`;
}

export function setupChat(changed) {
  onChange = changed;
  const d = dlg();
  const form = $('[data-chat-form]', d);
  const area = $('textarea', form);
  form.addEventListener('submit', submit);
  area.addEventListener('input', () => grow(area));
  area.addEventListener('keydown', (e) => {
    // 데스크탑: Enter 전송, Shift+Enter 줄바꿈. 터치 기기는 Enter 가 줄바꿈. 한글 조합 중에는 보내지 않는다.
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || matchMedia('(pointer: coarse)').matches) return;
    e.preventDefault();
    form.requestSubmit();
  });
  $('[data-chat-stop]', d).addEventListener('click', () => post({ interrupt: true }).catch((err) => alert(err.message)));
  $('[data-chat-back]', d).addEventListener('click', closeView);
  $('[data-chat-end]', d).addEventListener('click', async () => {
    if (!cur) return;
    const ended = cur.status === 'ended';
    if (!ended && !confirm(`대화를 종료하시겠습니까?\n${cur.chat.name}\n\n하던 작업이 있으면 중단되고, 대화 내용은 이 화면에서 지워집니다.`)) return;
    try {
      await api(path(), { method: 'DELETE' });
    } catch (err) {
      alert(err.message);
    }
    closeView();
  });
  d.addEventListener('cancel', (e) => {
    e.preventDefault(); // Esc 로 닫아도 같은 길로
    closeView();
  });
  d.addEventListener('close', () => {
    closeStream();
    if (history.state?.claudeChat) history.back();
    onChange();
  });
  window.addEventListener('popstate', () => {
    if (d.open) d.close();
  });
  window.visualViewport?.addEventListener('resize', fitViewport);
  window.visualViewport?.addEventListener('scroll', fitViewport);
}
