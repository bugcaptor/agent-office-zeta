# Agent Office Zeta

여러 컴퓨터에 깔린 AI CLI(`claude`, `codex`, `pi`, `agy`)와 OpenRouter API를 웹 페이지 하나에서 쓰는 데몬이다. 프로젝트마다 하나의 긴 대화가 이어지고, 파일을 다루는 일은 연결한 기기의 폴더에서 작업으로 실행한다.

동작 원리와 실측값은 [docs/DESIGN.md](docs/DESIGN.md)에 있다.

## 설치

먼저 있어야 하는 것:

- Node.js 22.18 이상, Git, 그리고 쓰려는 AI CLI(설치하고 로그인해 둔다)

macOS, Linux:

```sh
git clone https://github.com/bugcaptor/agent-office-zeta.git ~/agent-office-zeta && sh ~/agent-office-zeta/install.sh
```

Windows (PowerShell):

```powershell
git clone https://github.com/bugcaptor/agent-office-zeta.git "$HOME\agent-office-zeta"; powershell -ExecutionPolicy Bypass -File "$HOME\agent-office-zeta\install.ps1"
```

스크립트는 Node.js 버전을 확인하고, 패키지를 설치하고, `aoz` 명령을 등록한다(`npm link`). 그런 다음 `aoz install`로 로그인할 때 켜지는 사용자 서비스로 등록해 바로 켜고(launchd, systemd --user, Windows 시작프로그램), 브라우저로 처음 설정 화면을 연다. 데몬이 도중에 죽으면 다시 켜진다. macOS의 로그인 항목과 활성 상태 보기에는 "Agent Office Zeta"로 나온다. 끄려면 `aoz uninstall`을 쓴다. 관리자 권한은 쓰지 않는다. `aoz` 명령을 등록하지 못했다면 `aoz` 대신 `node ~/agent-office-zeta/bin/aoz.mjs`로 쓴다.

macOS와 Windows에서 써 왔다. Linux에서는 아직 실제로 설치해 돌려 보지 않았다.

데몬은 받은 폴더에서 그대로 실행되므로 설치한 뒤에 폴더를 옮기거나 지우지 않는다. Linux에서 로그아웃한 뒤에도 켜 두려면 `loginctl enable-linger`가 필요하다.

**기기** 화면이나 `aoz status`에서 각 기기의 현재 버전을 볼 수 있다. 기존 Git 체크아웃과 로그인 서비스에는 자체 업데이트를 적용하지 않는다. 수동으로 바꿀 때는 각 컴퓨터에서 작업을 끝내고 로컬 수정 사항을 보존한 뒤, 출처와 내용을 직접 확인한 Git 참조를 선택하고 설치 스크립트를 다시 실행한다. 개발 브랜치의 HEAD나 `package.json` 버전은 공식 안정 릴리스가 아니다.

macOS·Linux의 별도 관리형 설치는 서명된 안정 릴리스를 확인하고 유휴 시 교체할 수 있다. `aoz update --help`와 [관리형 업데이트·릴리스 절차](docs/UPDATE.md)를 참고한다. 기존 설치의 자동 전환, Windows 자체 업데이트, 원격 기기 강제 적용은 지원하지 않는다. 자동 적용은 기본 꺼짐이며 공식 서명 릴리스 보관함을 별도로 준비해야 한다.

지우려면 `aoz uninstall`과 `npm rm -g agent-office-zeta`를 실행하고 받은 폴더를 지운다. 대화와 기억은 `~/.agent-office-zeta`에 남는다. 등록하지 않고 써 보려면 폴더에서 `npm ci --omit=dev`를 실행한 뒤 `node bin/aoz.mjs serve`를 실행하고 `http://localhost:7790`을 연다.

## 처음 설정

첫 화면이 설치된 AI 도구를 찾아 연결한다. 이어서 폴더 등록, 다른 기기 연결, 첫 프로젝트 만들기를 차례로 안내하고, 모두 건너뛸 수 있다. 같은 항목은 나중에 **기기**와 **설정**에서 바꾼다.

OpenRouter 키도 화면에서 넣는다. 서비스로 켜면 셸의 환경 변수를 읽지 못한다.

## 다른 기기에서 쓰기

처음에는 이 컴퓨터의 `http://localhost:7790`에서만 열린다. **설정**에서 "tailnet에 열기"를 누르면(또는 `aoz tailnet on`) `https://<컴퓨터 이름>.<tailnet>.ts.net:7790`에서도 열린다. 같은 Tailscale 사용자의 기기만 들어올 수 있고, 켜고 끄는 일은 그 컴퓨터에서만 할 수 있다. Windows에서 방화벽이 물으면 Node.js의 연결을 허용한다.

HTTPS 인증서는 Tailscale이 내주고 데몬이 알아서 갱신한다. tailnet에서 처음 쓴다면 Tailscale 관리 화면의 **DNS > HTTPS Certificates**를 켠다. 그러면 이 컴퓨터의 tailnet 이름이 공개 인증서 기록에 남는다. 인증서를 받지 못하면 http로 열리고 **설정**에 까닭이 나온다. 같은 포트가 http도 받으므로 http 주소로 연결해 둔 기기는 다시 연결하지 않아도 된다.

### Tailscale이 없는 LAN에서

**설정 > LAN에서 접속**에서 열 네트워크를 고르거나 `aoz lan on`을 실행하면 `https://<LAN 주소>:7790`에서도 열린다. 고른 네트워크에 붙어 있을 때만 열린다.

- **브라우저**: 처음 한 번 등록한다. 설정에서 **브라우저 등록**을 누르거나 `aoz lan code`를 실행해 나온 코드를 넣는다. 30일 동안 쓰지 않으면 풀리고, 설정에서 언제든 해제할 수 있다.
- **인증서 경고**: 이 컴퓨터가 직접 만든 인증서라 처음에 브라우저가 경고한다. 등록 화면에 나온 SHA-256 지문과 같은지 보고 계속하거나, 인증서 파일을 그 기기에 설치한다.
- **다른 컴퓨터**: 기기 추가에 나오는 주소와 코드를 그대로 쓴다. 주소에 허브의 인증서를 알아볼 값이 들어 있어 경고 없이 안전하게 연결된다.

다른 컴퓨터에 일을 맡기려면 허브로 쓸 컴퓨터에서 **기기 > 기기 추가**를 누르고, 나오는 명령을 그 컴퓨터에서 실행한다. 이미 설치한 컴퓨터라면 **설정 > 허브에 연결**에 주소와 코드를 붙여 넣는다. 명령으로는 `aoz link <허브 주소> <코드>`.

허브는 연결된 기기의 폴더 등록과 작업 실행을 모두 할 수 있다. 자기 컴퓨터끼리만 연결한다.

## 캐릭터

캐릭터는 모든 프로젝트가 함께 쓴다. 왼쪽 아래 **캐릭터**에서 이름, 역할, 프로필 사진을 정한다. 사진은 올리거나 Codex, Antigravity로 시안을 그려 고른다.

프로젝트마다 총괄 캐릭터 한 명을 고른다(프로젝트의 **캐릭터** 탭, 또는 대화 위의 사진). 총괄은 그 프로젝트의 대화가 쓰는 얼굴이고, 같은 캐릭터가 여러 프로젝트의 총괄이어도 된다. 작업에는 총괄과도 다른 작업과도 되도록 겹치지 않는 얼굴이 저절로 붙어, 얼굴만 보고 어느 작업인지 알 수 있다. 캐릭터가 모자라면 쓴 지 오래된 얼굴부터 다시 쓴다. 작업 화면에서 바꿀 수 있다.

기존 Agent Office에서 내보낸 캐릭터 파일(`.aoc.json`)과 묶음 zip을 가져오고, 같은 포맷으로 다시 내보낸다. 성격이나 스프라이트처럼 여기서 쓰지 않는 값은 보관했다가 내보낼 때 그대로 넣고, 대화에는 넣지 않는다.

프로젝트 없이 캐릭터와 이야기만 할 수도 있다. 왼쪽 **대화** 옆의 + 를 누르거나 캐릭터 화면에서 **대화하기**를 누른다. 캐릭터마다 대화 하나가 이어지고, 요약과 기억은 프로젝트 대화와 같다. 폴더가 없으므로 파일을 다루는 일은 프로젝트에 맡긴다.

## 대화에서 미디어 보기

메시지 입력창의 **+ (미디어 보내기)**로 파일 하나를 고르면 별도 메시지로 전송합니다. 작성 중인 글은 그대로 남습니다. 파일은 프로젝트에 보관하며 파일당 최대 100 MiB입니다. AI에는 본문의 파일명과 참조만 전달하며, 이미지나 음성을 모델 입력으로 보내지는 않습니다.

- PNG·JPEG·WebP·GIF·SVG는 비율을 유지한 미리보기를 누르면 상세 보기로 엽니다. 화면 맞춤, 원본 크기, 확대/축소, 끌어서 이동을 지원합니다. 영상(MP4·WebM·Ogg)은 대화 안에서 재생하거나 크게 열 수 있고, 오디오(MP3·WAV·Ogg·M4A·AAC·FLAC)도 대화 안에서 재생할 수 있습니다. 영상·음성 코덱은 브라우저에 따라 다릅니다. 자동 재생은 하지 않습니다.
- 상세 보기에서 `Esc`로 닫고 `←`/`→`로 현재 불러온 대화의 미디어 사이를 이동합니다(접힌 작업 보고서는 제외). 이미지에서 `F`는 화면 맞춤, `0`은 원본 크기, `+`/`−`는 확대/축소, `Shift`+방향키는 이미지 이동입니다.
- 사용자·AI·작업 보고서의 마크다운에서 같은 프로젝트에 올린 파일의 참조 (`![설명](/api/projects/…/media/…)` 또는 `[설명](/api/projects/…/media/…)`)를 다시 사용할 수 있습니다. 기존에 본문에 포함된 작은 base64 래스터 이미지와 정해진 캐릭터 사진·시안 주소도 지원합니다. 이전 기록을 불러와도 같은 규칙을 적용합니다.
- 외부 이미지와 외부 미디어는 직접 여는 링크로만 표시합니다. 작업 폴더나 연결한 기기의 파일, `file:` 및 `sandbox:` 경로는 브라우저에 공개하지 않습니다. 필요한 결과물은 파일을 직접 골라 올려야 합니다. 올린 SVG는 이미지로만 표시하며 스크립트나 외부 리소스를 실행/로드하지 않습니다.

## 상단 바와 하단 바

상단 바는 연결한 컴퓨터마다 CPU와 메모리를 5초마다 보여 준다. 화면이 열려 있을 때만 잰다. 하단 바는 구독 한도와 API로 오늘 쓴 돈을 보여 준다. 누르면 기기와 사용량 화면으로 간다.

## 구독 사용량이 모자랄 때

작업을 시작하기 전에 실행할 기기에서 그 AI의 구독 한도를 보고, 모자랄 것 같으면 시작하지 않고 세워 둔다. 한도가 초기화되거나 회복되면 저절로 시작한다. 새 작업과 이어서 시킨 작업(`task send`)에 모두 적용한다. 대화와 이미 도는 작업은 멈추지 않고, 다른 AI나 계정으로 바꾸지도 않는다.

| AI | 보는 한도 |
|---|---|
| Claude Code | 5시간, 주간, 그 작업의 모델에 따로 있는 주간 한도 |
| Codex | 5시간, 주간. 한도가 따로 있는 모델은 그 모델의 한도만 |
| Antigravity | 그 작업의 모델이 속한 묶음의 한도 |
| Pi, OpenRouter | 보지 않는다. 자체 구독이 없거나 쓴 만큼 낸다 |

- 남은 양이 **여유(기본 5%)**보다 적으면 기다린다. 비슷한 작업이 실제로 쓴 양을 세 번 이상 잰 자료가 있으면 그 필요량을 여유에 더해 보고, 그때만 예상 필요량을 보여 준다. API 요금으로 어림하지 않는다.
- 한도를 읽지 못하거나 값이 오래되면 기다리지 않고 시작한다. 한도를 다 쓴 것이 확인되었으면 초기화 시각까지 기다린다.
- 기다리는 작업은 **사용량 회복 대기**로 표시하고, 남은 양과 초기화 시각을 작업 탭, 대화 아래의 작업 요약, `aoz task show`에 보여 준다. 작업 화면의 **지금 실행**은 그 한 번만 예상을 무시한다. 한도를 다 썼으면 쓸 수 없다. 취소는 **작업 중단**으로 한다.

**설정 > 구독 사용량과 작업**에서 끄거나 여유를 바꾼다. 명령으로도 된다. 설정은 허브에 하나다.

```sh
aoz limits policy                       # 지금 설정
aoz limits set --hold on --reserve 10   # 10%를 남겨 둔다 (0~50)
aoz limits set --hold off               # 기다리지 않는다
aoz task run 12                         # 12번 작업을 이번 한 번만 바로 시작
```

이미 시작한 작업이 도중에 한도에 닿으면 지금까지처럼 실패로 끝난다. 저절로 다시 하지 않는다. Claude의 추가 사용량(extra usage)을 켜 두었어도 구독 한도를 다 쓰면 기다리므로, 추가 사용량으로 계속하려면 이 설정을 끈다.

## AI에게 관리 맡기기

Claude Code나 Codex 같은 에이전트에게 `aoz guide`를 읽으라고 하면 명령으로 데몬을 관리한다. 붙여 넣을 글은 **설정**에 있다.

```sh
aoz project create "게임" --folder ~/dev/game
aoz session list
aoz session send "게임" "빌드가 되는지 확인해 줘" --wait
aoz character create "하루" --role "프로그래머"
aoz project update "게임" --character "하루"
```

결과는 JSON이다. 명령마다 `--help`가 있다. 지우거나 권한을 올리는 명령은 `--confirmed`가 있어야 실행된다. 기기로 연결된 컴퓨터에서 허브를 관리하려면 `--hub`를 붙인다.

데몬이 돌리는 대화와 작업도 같은 기능을 쓸 수 있고, 연결된 다른 컴퓨터의 것까지 서로 메시지를 주고받는다. "문서 프로젝트에 물어봐"처럼 말하면 된다.

## 폴더 권한

| 권한 | CLI | OpenRouter |
|---|---|---|
| 읽기만 | 읽기 도구만 | 읽기, 목록, 검색 |
| 읽고 고치기 | CLI의 자동 승인과 샌드박스에 맡김 | 파일 쓰기와 고치기까지, 명령은 안 됨 |
| 제한 없음 | Claude는 기본 `auto`. 다른 CLI는 기존 제한 없음 정책 | 명령 실행까지 |

Pi에는 샌드박스가 없어 "읽고 고치기"에서도 명령을 제한 없이 실행한다.

Claude 작업은 새로 열거나 `task send`로 이어 갈 때마다 실행 기기의 현재 폴더 권한을 적용한다. `read`는 기존 읽기 전용 (`Read`, `Grep`, `Glob`)이다. `work`와 별도 모드를 지정하지 않은 `full`(기존 폴더 포함)은 Claude에 동일하게 `--permission-mode auto --permission-prompts none`을 넘긴다. 두 경우 모두 `.claude/settings.json`, `.claude/settings.local.json` 등의 허용·거부 규칙과 자동 판단을 Claude에 맡긴다. AOZ가 명령 허용 규칙을 추가하거나 승인 요청을 자동 수락하지 않는다.

**기기 → 폴더 등록 또는 폴더 목록**에서 `full`(제한 없음) 폴더의 **Claude 권한 모드**를 고를 수 있다. `bypassPermissions`는 권한 확인을 건너뛰도록 요청하므로 필요한 폴더에서만 명시적으로 고른다. 관리 정책을 무시하지 않으며, `auto`가 불가하거나 차단돼도 AOZ는 `bypassPermissions`로 재시도하지 않는다. `read`나 `work`로 낮추면 선택값이 지워지고 다시 `full`로 올릴 때는 `auto`가 기본이다. 다른 백엔드와 총괄 대화에는 이 설정이 적용되지 않는다. 구형 원격 AOZ는 설정 없이도 Claude `full`에서 bypass를 쓰므로, 이 허브에서 Claude `full`을 실행하려면 실행 기기의 AOZ도 업데이트해야 한다.

```sh
aoz folder add ~/dev/game --access full --confirmed   # auto
aoz folder update game --claude-permission-mode bypassPermissions --confirmed
aoz folder update game --claude-permission-mode auto
```

등록 명령에도 `--claude-permission-mode`를 쓸 수 있다. 기기 API(`POST /api/devices/:id/call`)의 `folders.add`·`folders.update`에서는 `params.claudePermissionMode`, CLI가 사용하는 `POST /api/control`에서는 `params.claude_permission_mode`를 준다. 설정 확인은 `aoz device list`에서 한다. `full` 폴더에 `claudePermissionMode`가 없으면 `auto`다.

`aoz task show <번호>`의 `requestedPermissionMode`는 실행에 넘긴 모드, `permissionMode`는 Claude가 시작할 때 보고한 모드다. `claudeLaunch`에는 실행 파일·실행 방식·작업 디렉터리·CLI가 보고한 버전이 나온다. `status: "blocked"`는 복구가 확인되지 않은 도구 거부를 뜻한다. Claude가 구조화된 거부 사유를 보내면 `permissionDenialDetails`에 표시한다. `done`은 기다림이 끝났는지, `ok`는 작업 상태가 `done`인지 나타낸다.

## 명령과 데이터

`aoz status`, `aoz tailnet on|off`, `aoz lan on|off|code`, `aoz pair`, `aoz unlink`, `aoz uninstall`. 전체는 `aoz --help`.

데이터는 `~/.agent-office-zeta`에 있다(`AOZ_HOME`으로 바꾼다). 단가표는 같은 폴더의 `prices.json`으로 덮어쓸 수 있다.

## 개발

```sh
npm ci
npm test
npm run typecheck
```

빌드 단계가 없다. 서버는 Node.js가 TypeScript를 바로 실행하고, 웹은 브라우저가 모듈을 바로 읽는다.

## 라이선스

[MIT](LICENSE)
