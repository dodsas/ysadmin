// 도메인 feature — Caddy 리버스 프록시 도메인 맵핑 (https://도메인 → 대상 주소)
import {
  getOverview,
  addMapping,
  updateMapping,
  removeMapping,
  syncNow,
  startCaddySync,
} from '../lib/caddy.js';

function register(app) {
  app.get('/api/caddy', async (_req, res) => {
    res.json(await getOverview());
  });

  // 수동 동기화 — Caddy 의 현재 설정을 다시 읽고 어긋나 있으면 맞춘다.
  app.post('/api/caddy/sync', async (_req, res) => {
    try {
      await syncNow();
    } catch {
      /* 실패 사유는 overview.status.error 로 전달 */
    }
    res.json(await getOverview());
  });

  app.post('/api/caddy/mappings', async (req, res) => {
    try {
      const out = await addMapping(req.body || {});
      res.status(201).json(out);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.patch('/api/caddy/mappings/:id', async (req, res) => {
    try {
      const out = await updateMapping(req.params.id, req.body || {});
      if (!out) return res.status(404).json({ error: '맵핑을 찾을 수 없습니다.' });
      res.json(out);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.delete('/api/caddy/mappings/:id', async (req, res) => {
    try {
      const out = await removeMapping(req.params.id);
      if (!out) return res.status(404).json({ error: '맵핑을 찾을 수 없습니다.' });
      res.json(out);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
}

export const caddyFeature = {
  id: 'caddy',
  label: '도메인',
  description: 'Caddy 리버스 프록시 도메인 맵핑 (https://도메인 → 대상 주소) 실시간 반영',
  register,
  startSchedulers: startCaddySync,
};
