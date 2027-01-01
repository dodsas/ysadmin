# ysadmin

코드에 변경이 서버의 재시작이 필요한 사항이면 항상 로컬에 서버를 재시작한다.

## 정적 파일 위치

- `public/` 하위 (`index.html`, `app.js`, `styles.css`) — Express `express.static` 으로 서빙됨
- 정적 파일 변경은 **서버 재시작 불필요**, 브라우저 새로고침만으로 반영됨
- 서버 재시작이 필요한 코드: `server.js`, `lib/*.js`, `package.json`, 환경변수

## 테마

- 기본은 다크(`styles.css` 의 `:root`), 다른 테마는 `html[data-theme='<id>']` 블록에서 변수만 바꾼다. 지금은 `dark` · `naver`
- 목록과 전환은 `public/js/theme.js`(`THEMES`), 고르는 곳은 탭 줄 오른쪽의 반달 아이콘. 고른 값은 브라우저마다 `localStorage.theme` 에 둔다
- 새 테마: `THEMES` 에 한 줄 + `styles.css` 에 변수 블록 하나. 색을 새로 쓸 때는 값을 직접 적지 않고 변수로 둔다 (옅은 색은 `color-mix(in srgb, var(--primary) 12%, transparent)` 꼴)
- 첫 테마는 `index.html` `<head>` 의 인라인 스크립트가 그리기 전에 정한다 (늦으면 새로고침 때 다크가 번쩍인다)
- 네이버 테마의 색은 naver.com 메인 CSS(`greenLight`)의 값이다. 경고색만 흰 바탕에서 읽히게 조금 어둡다

## iOS PWA

iOS 홈 화면에 추가해서 standalone 으로 쓰는 게 주된 사용 시나리오. WebKit 의
알려진 버그/제약(스크롤 컨테이너 + sticky detach, iframe ITP, history 오염,
safe-area 등) 과 채택한 대응책은 `docs/ios-pwa.md` 참고. PWA 에서만 재현되는
이슈는 그 문서 7번 디버깅 체크리스트부터 본다.

## 로그 위치

- 운영(컨테이너 안): `/app/logs/ysadmin.log` — JSON 라인 포맷
- 운영(호스트 바인드 마운트): `/home/dodsas/work/ysadmin/logs/ysadmin.log`
- 5MB 단위 자동 rotation, 최대 5개 보관 (`LOG_MAX_BYTES`, `LOG_KEEP` 환경변수로 조정)
- 로컬 개발: `./logs/ysadmin.log` (cwd 기준)
- `console.log` 도 그대로 유지되므로 `podman logs ysadmin` 으로도 조회 가능

## SSH 끄기 기능

- 컨테이너 안에 `openssh-client`, `sshpass` 포함
- 두 가지 인증 방식 지원:
  - **암호 기반** (내부망 권장): 설정 모달에서 SSH 암호 입력. `data/computers.json` 에 평문 저장됨
  - **키 기반**: 호스트의 `secrets/ssh_key` 를 `/app/secrets/ssh_key:ro` 로 마운트
- `data/computers.json` 의 각 항목 `shutdown` 필드: enabled / sshUser / sshPort / sshPassword / command
- macOS/Linux 기본 명령: `sudo shutdown -h now` (sudoers `NOPASSWD` 필요)
- Windows 기본 명령: `shutdown /s /t 0 /f` (OpenSSH 서버 + 관리자 권한 계정)
- 실패 시 로그(`logger.error('shutdown', ...)`)에 hint 포함:
  암호 오류 / 키 거부 / 연결 거부 / 타임아웃 등 자동 분류

## 도메인 탭 (Caddy 맵핑)

- `https://<도메인>` → `http(s)://<대상>` 리버스 프록시를 Caddy admin API 로 실시간 반영 (`lib/caddy.js`)
- 진실의 원천은 `data/caddy-mappings.json`. Caddy 재기동으로 설정이 사라져도 15초 주기 동기화가 다시 넣는다
- ysadmin 이 넣은 항목은 `@id` 가 `ysadmin-` 로 시작. Caddyfile 로 정의된 사이트는 읽기만 하고 건드리지 않는다
- 인증서: Caddyfile 의 DNS-01(duckdns) 발급 설정을 찾아 새 도메인에도 같은 issuer 를 적용 (`ysadmin-tls` 정책)
- 환경변수: `CADDY_ADMIN_URL`(기본 `http://127.0.0.1:2019`), `CADDY_PROBE_ADDR`(인증서 확인용, 기본 `127.0.0.1:8443`),
  `CADDY_HTTPS_PORT`(기본 `443`), `CADDY_SYNC_INTERVAL_MS`(기본 15000)
- Caddy 쪽 요구사항: Caddyfile 전역 옵션 `admin :2019` + compose 에 `127.0.0.1:2019:2019` 게시
- admin API 호출은 `fetch` 가 아니라 `node:http` — fetch 의 `Sec-Fetch-Mode` 헤더 때문에 Caddy 가 403 을 낸다

## Claude 탭 (원격지 PC 의 Claude Code 세션)

- PC 에 설치한 도우미(`public/claude-agent.ps1`)가 `POST /api/claude-agent/poll` 로 **먼저 접속**(long-poll, PC 별 Bearer 토큰)해
  열린 세션을 보고하고 명령을 받아 간다 (`lib/claude-hosts.js`). 그래서 회사망 PC 도 포트를 열 필요가 없다
- 설치: "PC 추가" 가 만든 링크(`/api/claude-agent/download/<코드>`, 하루 유효, 로그인 불필요)에서 `ysadmin-claude-setup.cmd` 를 받아 실행 →
  `/api/claude-agent/enroll` 이 PC 를 목록에 올리고 전용 토큰을 준다. 같은 PC(MachineGuid+사용자)면 기존 항목을 이어 쓴다. cmd 파일도 ASCII 만 쓴다
- 도우미가 하는 일: 세션 목록 보고, 신뢰된 폴더에서 세션 열기, 자기가 연 세션 닫기, 대화 중계 (목록에서 PC 를 지우면 스스로 제거).
  도우미가 ysadmin 의 명령을 직접 실행하는 기능이나 자동 업데이트는 넣지 않는다
- **대화**(이 화면에서 입출력, `lib/claude-chats.js` · `public/js/claude-chat.js`): 도우미가 `chat` 명령을 받으면 대화마다 중계 프로세스
  (`claude-agent.ps1 -Chat <id>`)를 띄우고, 그 프로세스가 `claude -p --input-format stream-json --output-format stream-json
  --include-partial-messages --permission-prompt-tool stdio` 의 출력 줄을 `/api/claude-agent/chat/<id>/out` 으로 올리고 입력 줄을 `/in`(long-poll)으로 받는다
  - 서버는 출력 줄을 화면용 이벤트(user/text/tool/result/ask/asked/done/error/end)로 줄여 `data/claude-chats/<id>.jsonl` 에 쌓고 브라우저에 SSE 로 보낸다.
    글자가 흘러나오는 `delta` 와 `status` 는 보관하지 않는다 (번호 `n` 이 없는 이벤트)
  - 권한 확인은 `control_request(can_use_tool)` 로 나오고 화면의 허용/거부가 `control_response` 로 들어간다. 허용할 때 원래 입력을 `updatedInput` 으로
    돌려줘야 해서 파일에 `pend` 줄로 따로 남긴다. `AskUserQuestion` 은 화면이 없어 꺼 둔다
  - 서버가 재시작해도 중계는 살아 있다: 첫 `out` 의 `from` 을 그대로 믿고(`resync`) 이어 받는다
  - PC 를 껐다 켜면 중계와 Claude 프로세스는 사라지지만 대화는 이어진다 (`revive`): 중계가 Claude 의 세션 번호를 PC 의 `chat-<id>.json` 에 적어 두고,
    서버가 도우미에게 같은 대화를 `resume` 으로 다시 열라고 하면 `claude --resume <세션>` 으로 새 중계가 뜬다. 되살리는 때는 화면이 대화를 열 때,
    열어 둔 대화의 PC 가 다시 연결될 때, 끊긴 대화에 메시지를 보낼 때. 새 프로세스라 모델·권한 모드는 서버가 다시 넣고, 걸려 있던 권한 요청은 취소한다 (`resume` 이벤트).
    중계가 살아 있으면 도우미는 `running` 이라고만 답한다. 끊긴 대화는 7일, 끝난 대화는 하루 뒤에 지운다. 도우미 3 이상
  - 모델·자동 모드는 `control_request`(`set_model` / `set_permission_mode`)로 넣고 `control_response` 가 오면 `cfg` 이벤트(번호 없음, 파일에는 `cfg` 줄)로 화면에 알린다.
    고를 수 있는 모델 목록은 대화를 열 때 첫 입력으로 넣는 `initialize` 의 답에서 받는다 (목록이 없는 대화는 화면을 열 때 다시 묻는다).
    새 대화는 이어서 `set_permission_mode auto` 도 넣어 자동 모드로 시작한다
  - 붙여 넣은 그림은 화면이 줄여서(JPEG, 긴 변 1568px) 보낸다. 도우미(PowerShell 5.1 `ConvertFrom-Json`)가 2MB 넘는 응답을 못 읽어서
    한 메시지의 그림 합계와 `/in` 한 번에 내려 주는 양을 묶어 둔다 (`MAX_IMAGE_CHARS`, `MAX_IN_CHARS`). 파일에는 미리보기만 남는다
  - 입력칸은 `textarea` 가 아니라 `contenteditable` 이다. 안드로이드 Chrome 은 이런 입력칸에만 키보드의 그림(화면 캡처 "붙여넣기" 추천)을 받고,
    받은 그림을 파일이 실린 `paste` 이벤트로 넘긴다 (Chromium `AndroidMediaInsertion` — 기본으로 꺼져 있으면 `chrome://flags` 의
    "Enable IME media insertion"). 글자만 다루도록 붙여넣기·끌어 놓기·서식 입력을 직접 처리한다. 그 옆 그림 버튼은 갤러리에서 고르는 길
  - 그 플래그가 없는 브라우저(예: Chromium 159 기반 Brave)를 위해 화면이 직접 권한다: 입력칸을 누르면 `navigator.clipboard.read()` 로 클립보드를 보고
    새 그림이 있으면 입력칸 위에 "붙여넣기" 칩을 띄운다 (`offerClip`). 권한을 묻는 창은 클립보드 버튼을 눌렀을 때만 뜨고, 허용한 뒤부터 저절로 권한다.
    https 에서만 된다. 붙였거나 닫은 그림은 `sessionStorage.chatClipDone` 의 표식으로 다시 권하지 않는다
  - 사용량(대화 머리 아래 한 줄): `control_request(get_usage)` 로 Claude 에게 물어 `usage` 이벤트(번호 없음, 파일에는 `usage` 줄)로 알린다.
    답의 `rate_limits.limits` 에서 `session`(5시간) · `weekly_all`(전체 주간) · `weekly_scoped`(Fable 같은 모델 전용 주간, 이름은 `scope.model.display_name`)를 읽는다.
    묻는 때는 화면이 대화를 열 때와 턴이 끝날 때(30초에 한 번까지). `rate_limit_event` 는 프로세스마다 처음과 값이 달라질 때만 나와서 그것만으로는 부족하다
  - 대화 세션은 Remote Control 세션이 아니라 claude.ai 목록에 안 보인다. "새 세션"의 "여는 곳"에서 둘 중 고른다
  - 화면까지 확인하려면 임시 폴더를 cwd 로 서버를 띄우고(`PORT=...`, data 가 cwd 기준) 가짜 poll + 실제 중계 프로세스로 돌린다 — 이 PC 의 도우미는 운영 서버에 붙어 있어 로컬 서버로는 안 온다
- 세션 목록은 `~/.claude/sessions/<pid>.json` 의 `bridgeSessionId` → `https://claude.ai/code/<bridgeSessionId>`.
  강제 종료된 세션은 파일이 남으므로 프로세스가 살아 있는지도 본다. claude.ai 에서 바꾼 이름은 PC 에 남지 않아 별칭(`aliases`)을 따로 둔다
- 새 세션은 숨긴 콘솔에서 `claude --remote-control "<이름>" --name "<이름>"`. `claude remote-control`(서버 모드)은 폴더마다 하나만 뜨고
  이전 세션에 다시 붙으려 하므로 쓰지 않는다. 폴더는 `~/.claude.json` 에서 신뢰한 것만
- `claude-agent.ps1` 은 **ASCII 만** 쓴다 (PowerShell 5.1 이 BOM 없는 파일을 cp949 로 읽음). 고치면 `$AgentVersion` 과 `AGENT_VERSION` 을 같이 올린다. 자동 업데이트가 없으므로 올린 뒤에는 PC 마다 설치 파일을 다시 실행해야 한다 (대화는 2 이상, 끊긴 대화 이어 가기는 3 이상).
  이 PC 에서 설치 파일을 다시 실행하면 떠 있던 중계가 모두 끝난다 (그 대화들은 열 때 다시 이어진다)
- PC 쪽 설치 위치: `%LOCALAPPDATA%\ysadmin-claude-agent` (`agent.log`), 자동 시작: `HKCU\...\Run\YsadminClaudeAgent`. 제거: 그 폴더의 스크립트를 `-Uninstall` 로 실행
- `data/claude-hosts.json`(토큰)·`data/claude-installers.json`(설치 코드)에는 sha256 만 저장. 환경변수 `PUBLIC_URL`(기본 `https://admin.dodsas.duckdns.org`)이 설치 파일이 접속할 주소가 된다
