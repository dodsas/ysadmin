import { $ } from './util.js';

// 테마 목록. 색은 styles.css 의 :root(다크)와 html[data-theme='<id>'] 에 있다.
// 새 테마는 여기에 한 줄, styles.css 에 변수 블록 하나를 더한다.
// swatch 는 고르는 화면의 미리보기(바탕·카드·강조색), chrome 은 브라우저 주소창 색.
const THEMES = [
  { id: 'dark', name: '다크', scheme: 'dark', chrome: '#0F1115', swatch: ['#0f1115', '#1e2330', '#4c8dff'] },
  { id: 'naver', name: '네이버', scheme: 'light', chrome: '#FFFFFF', swatch: ['#edf0f4', '#ffffff', '#03c75a'] },
];
const DEFAULT_THEME = 'dark';
const KEY = 'theme';

function stored() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function currentTheme() {
  return THEMES.find((t) => t.id === stored()) ?? THEMES.find((t) => t.id === DEFAULT_THEME);
}

// 첫 테마는 index.html <head> 의 인라인 스크립트가 그리기 전에 정한다. 여기서는 나머지를 맞춘다.
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme.id;
  $('meta[name="theme-color"]').content = theme.chrome;
  $('meta[name="color-scheme"]').content = theme.scheme;
}

function renderList(list) {
  const current = currentTheme().id;
  list.innerHTML = '';
  for (const theme of THEMES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-option';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(theme.id === current));
    const swatch = document.createElement('span');
    swatch.className = 'theme-swatch';
    swatch.style.background = theme.swatch[0];
    for (const color of theme.swatch.slice(1)) {
      const bar = document.createElement('i');
      bar.style.background = color;
      swatch.appendChild(bar);
    }
    const name = document.createElement('span');
    name.textContent = theme.name;
    btn.append(swatch, name);
    btn.addEventListener('click', () => {
      try {
        localStorage.setItem(KEY, theme.id);
      } catch {
        /* 저장이 막힌 브라우저에서는 이번 화면에만 적용 */
      }
      applyTheme(theme);
      for (const el of list.children) el.setAttribute('aria-checked', String(el === btn));
    });
    list.appendChild(btn);
  }
}

export function setupTheme() {
  applyTheme(currentTheme());
  const dlg = $('#theme-dialog');
  const btn = $('#theme-link');
  if (!dlg || !btn) return;
  btn.addEventListener('click', () => {
    renderList($('#theme-list'));
    dlg.showModal();
  });
  dlg.querySelector('[data-dialog-close]').addEventListener('click', () => dlg.close());
  // 다른 탭에서 바꾸면 이 탭도 따라간다
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) applyTheme(currentTheme());
  });
}
