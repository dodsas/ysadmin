export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function formatTimestamp(iso) {
  if (!iso) return '아직 체크 전';
  return formatDateTime(iso);
}

// 'YYYY-MM-DD HH:mm:ss' — 좁은 화면에서도 한 줄에 들어가도록 모든 탭이 같은 표기를 쓴다.
export function formatDateTime(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function targetStatusLabel(status) {
  switch (status) {
    case 'up':
      return '정상';
    case 'down':
      return '응답 없음';
    default:
      return '확인 중';
  }
}

export function computerStatusLabel(s) {
  if (s === 'up') return '켜짐';
  if (s === 'down') return '꺼짐';
  return '미확인';
}

export async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...options,
  });
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || '인증이 필요합니다.');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `요청 실패 (${res.status})`);
  return data;
}
