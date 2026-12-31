// Claude 대화 화면 — 원격지 PC 의 Claude Code 와 이 화면에서 직접 주고받는다.
// 내용은 SSE(/events)로 받고, 입력·권한 답·중단은 POST(/input)로 보낸다.
import { $, api } from './util.js';

const STATUS = { starting: '시작 중', busy: '작업 중', waiting: '승인 기다림', idle: '대기 중', ended: '종료됨' };
const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;

// 도우미가 2MB 넘는 입력을 못 받아서, 그림은 보내기 전에 줄인다 (서버의 MAX_IMAGE_CHARS 안쪽으로).
const MAX_IMAGES = 3;
const IMAGE_CHARS = 440_000; // 한 장의 base64 길이
const IMAGE_EDGE = 1568; // 긴 변(px) — Claude 가 보는 최대 크기
const FALLBACK_MODELS = [
  { value: 'default', label: '기본 모델' },
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' },
];

let cur = null; // { host, chat, es, live, tools, asks, status, cfg, images }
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
  if (cur.typer) cancelAnimationFrame(cur.typer.raf);
  cur.typer = null;
  cur.live?.remove();
  cur.live = null;
}

// 글자는 중계 주기에 맞춰 뭉텅이로 도착한다. 받은 만큼 바로 그리면 뚝뚝 끊겨 보이므로
// 화면 주사율에 맞춰 조금씩 풀어 쓴다. 밀린 양이 많을수록 빨라져 뒤처지지 않는다.
function typeInto(node) {
  const t = { target: '', shown: 0, drawn: -1, final: false, raf: 0, last: 0 };
  const frame = (now) => {
    t.raf = 0;
    const box = node.parentNode;
    if (!box) return;
    const dt = Math.min(Math.max(now - t.last, 0), 100);
    t.last = now;
    const left = t.target.length - t.shown;
    const rate = Math.max(left / (t.final ? 150 : 300), t.final ? 0.2 : 0.04); // 글자/ms
    t.shown = Math.min(t.target.length, t.shown + rate * dt);
    let n = Math.floor(t.shown);
    const code = t.target.charCodeAt(n - 1);
    if (code >= 0xd800 && code <= 0xdbff && n < t.target.length) n += 1; // 이모지를 반으로 자르지 않는다
    if (n !== t.drawn) {
      const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      node.innerHTML = md(t.target.slice(0, n));
      t.drawn = n;
      if (stick) box.scrollTop = box.scrollHeight;
    }
    if (t.shown < t.target.length) t.raf = requestAnimationFrame(frame);
    else if (t.final) node.classList.remove('chat-live');
  };
  t.run = () => {
    if (t.raf) return;
    t.last = performance.now();
    t.raf = requestAnimationFrame(frame);
  };
  return t;
}

function showStatus({ status, connected }) {
  cur.status = status;
  cur.connected = connected;
  const d = dlg();
  d.dataset.status = status;
  const label = connected ? STATUS[status] || '' : 'PC 연결 끊김';
  $('[data-chat-meta]', d).textContent = ['직접 연결', cur.host.label, baseName(cur.chat.folder), label].filter(Boolean).join(' · ');
  const working = connected && (status === 'busy' || status === 'waiting');
  $('[data-chat-stop]', d).hidden = !working;
  const off = status === 'ended' || !connected;
  $('[data-chat-input]', d).contentEditable = off ? 'false' : 'true';
  $('[data-chat-form] [type="submit"]', d).disabled = off;
  $('[data-chat-model]', d).disabled = off;
  $('[data-chat-auto]', d).disabled = off;
  $('[data-chat-pick]', d).disabled = off;
  $('[data-chat-input]', d).dataset.placeholder = status === 'ended' ? '종료된 대화입니다' : connected ? '메시지 입력' : 'PC와 연결되기를 기다리는 중…';
  if (status !== 'busy') dropLive();
}

// 'claude-opus-5-6' → 'Opus 5.6' (목록에 없는 모델을 쓰고 있을 때 보여 줄 이름)
const modelName = (id) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : id;
};

// 모델 선택과 자동 모드 버튼을 지금 설정대로.
function showCfg(cfg) {
  cur.cfg = cfg;
  const d = dlg();
  const select = $('[data-chat-model]', d);
  const models = cfg.models?.length ? cfg.models.slice() : FALLBACK_MODELS.slice();
  if (cfg.model && !models.some((m) => m.value === cfg.model)) models.push({ value: cfg.model, label: modelName(cfg.model) });
  const option = (m) => {
    const opt = el('option', '', m.label);
    opt.value = m.value;
    return opt;
  };
  select.replaceChildren(...models.filter((m) => !m.old).map(option));
  const old = models.filter((m) => m.old);
  if (old.length) {
    const group = el('optgroup');
    group.label = '이전 버전';
    group.append(...old.map(option));
    select.append(group);
  }
  if (!cfg.model) {
    const none = el('option', '', '모델');
    none.value = '';
    none.hidden = true;
    select.prepend(none);
  }
  select.value = cfg.model || '';
  $('[data-chat-auto]', d).setAttribute('aria-pressed', String(cfg.mode === 'auto'));
}

// ── 그림 붙여넣기 ────────────────────────────────────────────
function draw(source, edge, fill) {
  const scale = Math.min(1, edge / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext('2d');
  if (fill) {
    ctx.fillStyle = '#fff'; // JPEG 에는 투명이 없다
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// 파일 → { type, data(base64), thumb(data URL) }. 한도에 들 때까지 화질, 그다음 크기를 낮춘다.
async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  try {
    let edge = IMAGE_EDGE;
    let url = '';
    for (let i = 0; i < 8; i += 1) {
      const canvas = draw(bitmap, edge, true);
      for (const q of [0.85, 0.7, 0.55]) {
        url = canvas.toDataURL('image/jpeg', q);
        if (url.length - 23 <= IMAGE_CHARS) break;
      }
      if (url.length - 23 <= IMAGE_CHARS) break;
      edge = Math.round(edge * 0.8);
    }
    return { type: 'image/jpeg', data: url.slice(url.indexOf(',') + 1), thumb: draw(bitmap, 200, true).toDataURL('image/jpeg', 0.7) };
  } finally {
    bitmap.close?.();
  }
}

function showImages() {
  const box = $('[data-chat-attach]', dlg());
  box.replaceChildren(...cur.images.map((item) => {
    const node = el('div', 'chat-thumb');
    if (!item.thumb) {
      node.dataset.busy = '';
      node.textContent = '…';
      return node;
    }
    const img = el('img');
    img.src = item.thumb;
    img.alt = '붙여 넣은 그림';
    const drop = el('button', '', '✕');
    drop.type = 'button';
    drop.title = '빼기';
    drop.addEventListener('click', () => {
      cur.images = cur.images.filter((x) => x !== item);
      showImages();
    });
    node.append(img, drop);
    return node;
  }));
  box.hidden = !cur.images.length;
}

async function addImages(files) {
  const mine = cur;
  for (const file of files) {
    if (mine.images.length >= MAX_IMAGES) {
      alert(`그림은 한 번에 ${MAX_IMAGES}장까지 보낼 수 있습니다.`);
      break;
    }
    const item = {};
    mine.images.push(item);
    if (cur === mine) showImages();
    try {
      Object.assign(item, await shrink(file));
    } catch {
      mine.images = mine.images.filter((x) => x !== item);
      if (cur === mine) alert('그림을 읽지 못했습니다.');
    }
    if (cur === mine) showImages();
  }
}

// files 가 비어 있으면 items 에서도 찾는다 (안드로이드 키보드가 넘긴 그림처럼 브라우저가 만들어 넣은 항목 대비).
function imageFiles(data) {
  let files = [...(data?.files || [])];
  if (!files.length) files = [...(data?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  return files.filter((f) => f.type.startsWith('image/'));
}

function onEvent(ev) {
  switch (ev.t) {
    case 'status':
      showStatus(ev);
      break;
    case 'cfg':
      showCfg(ev);
      break;
    case 'user': {
      const node = el('div', 'chat-msg chat-user');
      const thumbs = (ev.images || []).filter(Boolean);
      if (ev.images?.length) {
        const row = el('div', 'chat-imgs');
        for (const src of thumbs) {
          const img = el('img');
          img.src = src;
          img.alt = '보낸 그림';
          row.append(img);
        }
        if (thumbs.length < ev.images.length) row.append(el('span', '', `그림 ${ev.images.length - thumbs.length}장`));
        node.append(row);
      }
      if (ev.text) node.append(el('div', '', ev.text));
      add(node);
      break;
    }
    case 'delta': // 아직 끝나지 않은 답 — 완성본(text)이 오면 지운다
      if (!cur.live) {
        cur.live = el('div', 'chat-msg chat-text chat-live');
        cur.typer = typeInto(cur.live);
        add(cur.live);
      }
      cur.typer.target += ev.text;
      cur.typer.run();
      break;
    case 'text': {
      // 쓰고 있던 답이면 지우고 다시 그리지 않고, 그 자리에서 마저 써서 완성본으로 만든다.
      if (cur.live && cur.typer) {
        const t = cur.typer;
        cur.live = null;
        cur.typer = null;
        if (!ev.text.startsWith(t.target.slice(0, Math.max(t.drawn, 0)))) t.shown = ev.text.length;
        t.target = ev.text;
        t.final = true;
        t.run();
        break;
      }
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
  cur = { host, chat, es: null, live: null, typer: null, tools: new Map(), asks: new Map(), status: chat.status, connected: true, cfg: {}, images: [] };
  const d = dlg();
  $('[data-chat-name]', d).textContent = chat.name;
  logEl().replaceChildren();
  showStatus(chat);
  showCfg({});
  showImages();
  fitViewport();
  if (!d.open) {
    d.showModal();
    history.pushState({ claudeChat: true }, ''); // 뒤로 가기(스와이프)가 이 화면만 닫게
  }
  connect();
  if (!matchMedia('(pointer: coarse)').matches) $('[data-chat-input]', d).focus();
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
  const area = $('[data-chat-input]', dlg());
  const text = area.innerText.replace(/\u00a0/g, ' ').trim();
  if (!cur) return;
  const mine = cur;
  const images = mine.images;
  if (images.some((i) => !i.data)) return; // 아직 줄이는 중
  if (!text && !images.length) return;
  area.textContent = '';
  mine.images = [];
  showImages();
  try {
    await post(images.length ? { text, images } : { text });
    const box = logEl();
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    if (cur !== mine) return;
    area.textContent = text;
    mine.images = [...images, ...mine.images].slice(0, MAX_IMAGES);
    showImages();
    alert(err.message);
  }
}

export function setupChat(changed) {
  onChange = changed;
  const d = dlg();
  const form = $('[data-chat-form]', d);
  const area = $('[data-chat-input]', form);
  form.addEventListener('submit', submit);
  // 글자만 다루는 입력칸으로 유지한다: 다 지우면 남는 <br> 을 치워 안내 문구가 다시 보이게 하고, 굵게 같은 서식은 막는다.
  area.addEventListener('input', (e) => {
    if (!e.isComposing && !area.innerText.trim() && area.innerHTML) area.textContent = '';
  });
  area.addEventListener('beforeinput', (e) => {
    if (e.inputType.startsWith('format')) e.preventDefault();
  });
  area.addEventListener('keydown', (e) => {
    // 데스크탑: Enter 전송, Shift+Enter 줄바꿈. 터치 기기는 Enter 가 줄바꿈. 한글 조합 중에는 보내지 않는다.
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || matchMedia('(pointer: coarse)').matches) return;
    e.preventDefault();
    form.requestSubmit();
  });
  // 클립보드의 그림(화면 캡처 등)을 붙여 넣거나 끌어다 놓으면 메시지에 싣는다.
  // 안드로이드 키보드가 권하는 화면 캡처도 Chrome 이 paste 이벤트(파일)로 넘겨 준다. 글은 서식 없이 넣는다.
  area.addEventListener('paste', (e) => {
    e.preventDefault();
    if (!cur) return;
    const files = imageFiles(e.clipboardData);
    if (files.length) return void addImages(files);
    const text = e.clipboardData?.getData('text/plain');
    if (text) document.execCommand('insertText', false, text);
  });
  // 키보드의 화면 캡처 붙여넣기는 Chrome 설정에 따라 안 될 수 있어서, 갤러리에서 고르는 버튼도 둔다.
  const file = $('[data-chat-file]', d);
  $('[data-chat-pick]', d).addEventListener('click', () => file.click());
  file.addEventListener('change', () => {
    const files = imageFiles(file);
    file.value = '';
    if (files.length && cur) addImages(files);
  });
  d.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault();
  });
  d.addEventListener('drop', (e) => {
    const files = imageFiles(e.dataTransfer);
    e.preventDefault(); // 입력칸에 서식 있는 글·그림 태그가 그대로 들어가지 않게
    if (!cur) return;
    if (files.length) return void addImages(files);
    const text = e.dataTransfer?.getData('text/plain');
    if (text && e.target === area) {
      area.focus();
      document.execCommand('insertText', false, text);
    }
  });
  const setting = (body) => post(body).catch((err) => {
    alert(err.message);
    if (cur) showCfg(cur.cfg);
  });
  $('[data-chat-model]', d).addEventListener('change', (e) => {
    if (cur && e.target.value) setting({ model: e.target.value });
  });
  $('[data-chat-auto]', d).addEventListener('click', (e) => {
    if (!cur) return;
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    e.currentTarget.setAttribute('aria-pressed', String(on)); // 답이 오면 실제 값으로 다시 맞춘다
    setting({ mode: on ? 'auto' : 'default' });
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
