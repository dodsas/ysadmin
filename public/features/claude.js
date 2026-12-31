// Claude feature (프론트엔드) — 원격지 PC 의 Claude Code 세션
import { refreshClaude, setClaudeContainer, setupClaudeDialogs } from '../js/claude.js';
import { $ } from '../js/util.js';

export const claudeFeature = {
  id: 'claude',
  label: 'Claude',
  description: '원격지 PC 의 Claude Code 세션 목록과 새 세션 열기',
  panelId: 'claude',
  init() {
    setClaudeContainer($('#claude-hosts'));
    setupClaudeDialogs();
  },
  onEnter: refreshClaude,
  refresh: refreshClaude,
};
