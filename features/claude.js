// Claude feature — 원격지 PC 의 Claude Code 세션 목록 / 새 세션 열기 / 이 화면에서 대화
import express from 'express';
import {
  AGENT_VERSION,
  listHosts,
  createInstallCode,
  isInstallCode,
  enrollHost,
  renameHost,
  removeHost,
  openSession,
  closeSession,
  renameSession,
  authenticateAgent,
  agentPoll,
} from '../lib/claude-hosts.js';
import {
  listChats,
  createChat,
  getChat,
  chatInput,
  closeChat,
  dropHostChats,
  subscribe,
  relayOut,
  relayIn,
} from '../lib/claude-chats.js';
import { logger } from '../lib/logger.js';

// 도우미가 접속할 주소. 토큰이 오가므로 https 여야 한다.
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://admin.dodsas.duckdns.org').replace(/\/+$/, '');

// 원격지 PC 에서 더블클릭하는 설치 파일. cmd.exe 는 시스템 코드 페이지로 읽으므로 ASCII 만 쓴다.
// 한글 안내는 enroll 응답의 message 로 준다.
function installerFile(code) {
  return [
    '@echo off',
    'setlocal',
    'title ysadmin Claude agent',
    `set "YS_URL=${PUBLIC_URL}"`,
    `set "YS_CODE=${code}"`,
    'echo Installing ysadmin Claude agent...',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "' +
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; " +
      "[Net.ServicePointManager]::SecurityProtocol='Tls12'; " +
      "$f=Join-Path $env:TEMP 'ysadmin-claude-agent.ps1'; " +
      "Invoke-WebRequest -UseBasicParsing ($env:YS_URL+'/claude-agent.ps1') -OutFile $f; " +
      '& $f -Install -Server $env:YS_URL -Code $env:YS_CODE"',
    'if errorlevel 1 echo. & echo INSTALL FAILED. See the message above.',
    'echo.',
    'pause',
    '',
  ].join('\r\n');
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
};

function register(app) {
  app.get('/api/claude', handle(async (req, res) => {
    const hosts = await listHosts({ fresh: req.query.fresh === '1' });
    for (const h of hosts) h.chats = await listChats(h.id);
    res.json({ hosts, agentVersion: AGENT_VERSION });
  }));

  // 설치 파일 다운로드 링크. 원격지 PC 에서 로그인 없이 받을 수 있게 코드가 주소에 들어간다.
  app.post('/api/claude/installer', handle(async (_req, res) => {
    const { code, expiresAt } = await createInstallCode();
    logger.info('claude', '설치 파일 링크 생성', {});
    res.status(201).json({ url: `${PUBLIC_URL}/api/claude-agent/download/${code}`, expiresAt });
  }));

  app.patch('/api/claude/hosts/:id', handle(async (req, res) => {
    res.json({ host: await renameHost(req.params.id, req.body?.label) });
  }));

  app.delete('/api/claude/hosts/:id', handle(async (req, res) => {
    await removeHost(req.params.id);
    await dropHostChats(req.params.id);
    logger.info('claude', 'PC 삭제', { id: req.params.id });
    res.status(204).end();
  }));

  app.post('/api/claude/hosts/:id/sessions', handle(async (req, res) => {
    try {
      const session = await openSession(req.params.id, req.body || {});
      logger.info('claude', '세션 열기', { host: req.params.id, session: session.id });
      res.status(201).json({ session });
    } catch (err) {
      logger.warn('claude', '세션 열기 실패', { host: req.params.id, error: err.message });
      throw err;
    }
  }));

  app.patch('/api/claude/hosts/:id/sessions/:sid', handle(async (req, res) => {
    await renameSession(req.params.id, req.params.sid, req.body?.name);
    res.json({ ok: true });
  }));

  app.delete('/api/claude/hosts/:id/sessions/:sid', handle(async (req, res) => {
    await closeSession(req.params.id, req.params.sid);
    logger.info('claude', '세션 닫기', { host: req.params.id, session: req.params.sid });
    res.status(204).end();
  }));

  // ── 대화: 이 화면에서 Claude 와 직접 주고받는다 ──────────────
  app.post('/api/claude/hosts/:id/chats', handle(async (req, res) => {
    try {
      const chat = await createChat(req.params.id, req.body || {});
      logger.info('claude', '대화 열기', { host: req.params.id, chat: chat.id });
      res.status(201).json({ chat });
    } catch (err) {
      logger.warn('claude', '대화 열기 실패', { host: req.params.id, error: err.message });
      throw err;
    }
  }));

  app.post('/api/claude/hosts/:id/chats/:cid/input', handle(async (req, res) => {
    await chatInput(req.params.id, req.params.cid, req.body || {});
    res.status(204).end();
  }));

  app.delete('/api/claude/hosts/:id/chats/:cid', handle(async (req, res) => {
    await closeChat(req.params.id, req.params.cid);
    logger.info('claude', '대화 종료', { host: req.params.id, chat: req.params.cid });
    res.status(204).end();
  }));

  // 대화 내용 스트림(SSE). 다시 붙으면 브라우저가 Last-Event-ID 로 마지막에 받은 번호를 알려 준다.
  app.get('/api/claude/hosts/:id/chats/:cid/events', handle(async (req, res) => {
    await getChat(req.params.id, req.params.cid);
    const last = Number(req.headers['last-event-id'] ?? -1);
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 2000\n\n');
    const write = (ev) => {
      res.write(`${ev.n === undefined ? '' : `id: ${ev.n}\n`}data: ${JSON.stringify(ev)}\n\n`);
      if (ev.t === 'gone') res.end();
    };
    const off = await subscribe(req.params.id, req.params.cid, Number.isFinite(last) ? last : -1, write);
    const hb = setInterval(() => res.write(': hb\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(hb);
      off();
    });
  }));

  app.get('/api/claude-agent/download/:code', handle(async (req, res) => {
    if (!(await isInstallCode(req.params.code))) {
      return res.status(410).type('text/plain; charset=utf-8')
        .send('만료된 링크입니다. ysadmin 의 Claude 탭에서 새 링크를 만드세요.');
    }
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="ysadmin-claude-setup.cmd"',
      'Cache-Control': 'no-store',
    });
    res.send(installerFile(req.params.code));
  }));

  app.post('/api/claude-agent/enroll', handle(async (req, res) => {
    const { host, token } = await enrollHost(req.body || {});
    logger.info('claude', 'PC 등록', { id: host.id, label: host.label });
    res.status(201).json({
      token,
      message: `설치했습니다. ysadmin 의 Claude 탭에 "${host.label}" 이(가) 보입니다.\n`
        + 'PC를 껐다 켜도 Windows 에 로그인하면 자동으로 다시 연결됩니다. 이 창은 닫아도 됩니다.',
    });
  }));

  // 도우미 전용 — 세션 쿠키 대신 PC 별 Bearer 토큰 (server.js SELF_AUTHED_PREFIXES)
  const agentOf = async (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const host = await authenticateAgent(m?.[1]);
    if (!host) throw Object.assign(new Error('토큰이 올바르지 않습니다.'), { status: 401 });
    return host;
  };

  // 대화 중계: Claude 의 출력 줄(NDJSON)을 올린다. ?from= 은 첫 줄의 번호.
  app.post('/api/claude-agent/chat/:cid/out', express.text({ type: () => true, limit: '8mb' }), handle(async (req, res) => {
    const host = await agentOf(req);
    const lines = typeof req.body === 'string' ? req.body.split('\n').filter((l) => l.trim()) : [];
    res.json(await relayOut(host, req.params.cid, Number(req.query.from) || 0, lines));
  }));

  // 대화 중계: 입력(메시지·권한 답·중단)을 기다린다 (long-poll).
  app.post('/api/claude-agent/chat/:cid/in', handle(async (req, res) => {
    const host = await agentOf(req);
    res.json(await relayIn(host, req.params.cid, req.body || {}, (cb) => res.on('close', cb)));
  }));

  app.post('/api/claude-agent/poll', handle(async (req, res) => {
    const host = await agentOf(req);
    const commands = await agentPoll(host, req.body || {}, (cb) => res.on('close', cb));
    res.json({ commands });
  }));
}

export const claudeFeature = {
  id: 'claude',
  label: 'Claude',
  description: '원격지 PC 의 Claude Code 세션 목록 조회와 새 세션 열기',
  register,
};
