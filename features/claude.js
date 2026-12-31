// Claude feature — 원격지 PC 의 Claude Code 세션 목록 / 새 세션 열기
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
    res.json({ hosts: await listHosts({ fresh: req.query.fresh === '1' }), agentVersion: AGENT_VERSION });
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
  app.post('/api/claude-agent/poll', handle(async (req, res) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const host = await authenticateAgent(m?.[1]);
    if (!host) return res.status(401).json({ error: '토큰이 올바르지 않습니다.' });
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
