// 도메인 feature (프론트엔드) — Caddy 도메인 맵핑
import {
  refreshCaddy,
  setCaddyContainer,
  setupCaddyAddForm,
  setupCaddySyncButton,
  setupCaddySettingsDialog,
} from '../js/caddy.js';
import { $ } from '../js/util.js';

export const caddyFeature = {
  id: 'caddy',
  label: '도메인',
  description: 'Caddy 리버스 프록시 도메인 맵핑',
  panelId: 'caddy',
  init() {
    setCaddyContainer($('#caddy-tbody'));
    setupCaddyAddForm();
    setupCaddySyncButton();
    setupCaddySettingsDialog();
  },
  onEnter: refreshCaddy,
  refresh: refreshCaddy,
};
