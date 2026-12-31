# Git 원격을 추적하는 관리형 데몬

Git 업데이트는 **기기마다 별도 설치**에 명시적으로 켜는 기능이다. 기존 `npm link`, 개발 체크아웃, `aoz serve`, login 서비스는 바뀌지 않는다. [서명된 보관함 설치](UPDATE.md)와 Git 설치는 서로 다른 형식이다. Git을 선택해도 보관함의 서명 검사가 꺼지거나 Git이 보관함의 대체 경로가 되지 않는다. macOS·Linux 일반 사용자용이며 Windows와 root에서는 관리형 설치를 거부한다.

기존 비관리형 `serve`와 데이터를 그대로 유지하고 사용자가 요청할 때만 적용하려면 [일회성 업데이트](ONCE-UPDATE.md)를 사용한다.

## 새 설치 또는 기존 `serve`/LaunchAgent에서 전환

Node.js 22.18 이상, 패치된 Git, npm, SSH 원격을 쓸 경우 OpenSSH가 필요하다. 감독 프로그램은 갱신 대상과 별개다. 이 기능이 들어 있는 **검토한 AOZ 사본**을 고정 경로에 준비한다. 그 사본에서 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`만 실행해 감독 명령의 의존성을 설치한다. 기존 서비스를 등록하는 `install.sh`와 `npm link`는 이 절차에 필요하지 않다. 이 사본과 그 Node/Git/npm 실행 파일이 들어 있는 `PATH`는 사용자만 제어하게 한다. 자동 교체되는 `releases/` 안의 `aoz`를 감독 프로그램의 시작 명령으로 쓰지 않는다.

1. **이전 설치를 가져올 때만**: 모든 기기·프로젝트에서 대화, 작업, 대기열이 비었는지 확인하고 새 작업 유입을 중지한다. 링크된 작업 기기는 먼저 상위 허브에서 배정을 멈춘다. 기존 로그인 서비스와 자동 재시작을 중지한다. macOS LaunchAgent는 사용자가 기존 plist의 경로와 레이블을 확인한 다음 `launchctl bootout "gui/$(id -u)" /절대/경로/기존.plist`로 내리고, 전환 완료 전 재로그인을 피한다. systemd 사용자 서비스는 `systemctl --user disable --now agent-office-zeta`를 쓸 수 있다. 수동 `serve`는 해당 터미널에서 정상 종료한다. 이미 읽었던 `/api/state`의 `dataDir` 또는 기존 서비스의 `AOZ_HOME`을 사용한다. 전체 디렉터리를 복사하므로 링크/특수 파일, 실행 중 잠금, DB 손상이나 미완료 대화·작업이 있으면 거부한다. 기존 서비스를 다시 켜는 외부 도구까지 이 명령이 잠그는 것은 아니다.
2. 확인한 원격과 **아직 없는 새 경로**를 지정한다. 경로의 부모 디렉터리는 있어야 한다. 새 설치는 `--from-home`, `--service-file`을 빼면 된다. 기존 서비스 정의를 복사할 필요가 없다면 `--service-file`만 뺀다.

   ```sh
   AOZ=/absolute/reviewed/aoz/bin/aoz.mjs
   MANAGED="$HOME/aoz-git-managed"
   SOURCE=/absolute/path/to/a/checkout   # 또는 https://host/org/repo.git, ssh://git@host:2222/org/repo.git
   node "$AOZ" update git-init "$MANAGED" "$SOURCE" \
     --from-home "$HOME/.agent-office-zeta" --service-file /absolute/path/to/old.plist
   node "$AOZ" update git-preview "$MANAGED"
   ```

   `--branch <이름>`을 생략하면 원격 HEAD가 가리키는 브랜치를 감지한다. 입력이 로컬 Git 체크아웃이면 그 저장소의 **origin URL**을 읽어 고정한다. 체크아웃의 미커밋 파일, 로컬 HEAD, 원격 추적 브랜치는 설치 소스가 아니다. `git-init`은 기존 파일을 제자리에서 열어 마이그레이션하지 않는다. 등록 정의(지정한 경우)와 데이터는 `backups/unmanaged-import/`에 검증 가능한 형태로 남고 새 데이터 경로에는 별도 사본을 둔다.
3. 원격·브랜치·전체 SHA와 그 커밋의 소스를 직접 대조한다. 설치할 커밋 자체에도 이 Git 관리형 데몬 프로토콜이 들어 있어야 한다. 이전 `serve`의 버전만 보고 SHA를 추정하지 않는다. 관리자가 **처음 실행할 정확한 커밋**을 지정한다. 미리 본 뒤 원격이 움직였다면 새 SHA를 다시 확인해야 한다. 기존 허브를 대체할 때는 기존 서비스가 내려간 후에만 같은 포트를 쓴다. 다른 포트에 복제된 허브로 시험할 때는 복사된 링크/기기 신원이 동시에 작동하지 않도록 원본을 계속 중지한다.

   ```sh
   node "$AOZ" update supervise "$MANAGED" --port 17790 --bootstrap --commit <확인한-40자리-SHA>
   # 성공 이후 재기동 (bootstrap, commit 플래그 없이)
   node "$AOZ" update supervise "$MANAGED" --port 17790
   # 다른 로컬 터미널/CLI에서 같은 데몬을 선택
   export AOZ_HOME="$MANAGED/data"
   node "$AOZ" update status --port 17790
   ```

4. `http://localhost:17790`의 **기기** 화면에서 커밋·설정·데이터를 확인한다. 계속 포그라운드로 운영해도 된다. 로그인 자동 시작이 필요하면 성공 확인 뒤 관리자가 **별도의** 사용자 서비스에 아래 시작 명령을 등록한다. 기존 plist/유닛과 그 실행 사본은 복구용으로 보관하되 동시에 자동 시작되지 않게 한다. 예를 들어 macOS에서는 다른 레이블의 `~/Library/LaunchAgents/<새 레이블>.plist`에 `Label`, `RunAtLoad`, `KeepAlive`, `ThrottleInterval`(예: 30), 아래 `ProgramArguments`와 필요한 `EnvironmentVariables`를 선언한 다음 `plutil -lint`로 검사하고 `launchctl bootstrap "gui/$(id -u)" <새 plist>`로 등록한다. systemd는 user unit의 `ExecStart`에 같은 인자, `Restart=on-failure`, `RestartSec=30`을 쓴다. 경로는 모두 관리자 소유 절대 경로를 쓴다.

   ```text
   /absolute/path/to/node
   /absolute/reviewed/aoz/bin/aoz.mjs
   update
   supervise
   /absolute/path/to/aoz-git-managed
   --port
   17790
   --service-file
   /absolute/path/to/new-managed-service.plist
   ```

   `--service-file`은 선택 사항이다. 지정한 관리형 plist/유닛은 업데이트 때마다 데이터와 함께 해시를 검증해 보관하되, 등록이나 원본 파일은 수정하지 않는다. 로그인 서비스의 환경에서도 `node`/`git`/`npm`과 AI CLI를 찾을 수 있는 신뢰한 `PATH`를 지정한다. 이 감독 명령은 `data/`를 직접 선택하므로 서비스에 기존 `AOZ_HOME`을 줄 필요가 없다. SSH 에이전트의 소켓이 로그인 서비스에서도 접근 가능한지 확인한다. Git 승인 코드는 별도의 사용자 터미널에서 생성하므로 감독 프로그램에 TTY가 필요 없다. `aoz install`로 새 서비스 등록을 대체하면 다시 비관리형 `serve`가 되므로 사용하지 않는다.

## 장치 설정·승인

- 정책은 **수동**(`manual`, 기본), **알림만**(`notify`, 주기적으로 확인해 화면/상태에 표시하고 설치하지 않음), **유휴 시 자동**(`idle`)이다. 기본 확인 주기 30분, 1–1440분을 설정할 수 있다. OS 푸시 알림은 보내지 않는다. 화면에서 **Git 연결 및 최신 확인** 또는 `aoz update check`로 즉시 확인할 수 있다. Git 확인은 백그라운드에서 진행되며 `status`/화면에서 완료를 본다. 버전 문자열이 같아도 SHA가 다르면 새 커밋이다.
- 로컬 화면에서 입력한 설정이나 적용 요청을 열고, 표시된 정확한 인자로 관리 터미널에서 코드(2분, 1회)를 만든다. 코드는 해당 감독 실행, 설정 내용/대상 브랜치·전체 SHA에 묶인다. 신뢰할 원격과 확인한 SHA를 먼저 대조하고 코드를 입력한다. CLI에서도 같은 코드와 인자를 사용한다(아래 예). 주소나 경로에 공백이 있으면 인용한다. 브랜치 `-`는 원격 기본 브랜치 자동 감지다.

   ```sh
   node "$AOZ" update code "$MANAGED" git-config "$SOURCE" - idle 30
   node "$AOZ" update git-config "$SOURCE" - idle 30 --port 17790
   node "$AOZ" update code "$MANAGED" git-apply <확인한-전체-SHA>
   node "$AOZ" update git-apply <확인한-전체-SHA> --port 17790
   node "$AOZ" update code "$MANAGED" git-cancel
   node "$AOZ" update git-cancel --port 17790
   ```

- 원격/경로·추적 브랜치 변경에는 설정 코드가 필요하고, 적용할 첫 커밋은 **별도의 적용 코드**를 받아야 한다. 자동 감지한 원격 HEAD가 다른 브랜치를 가리키거나, 이전에 확인한 끝/설치 SHA에서 fast-forward가 아니거나, 표시 버전이 낮아지면 자동 적용을 중단한다. 경로의 origin이나 로컬 파일 원격의 정체가 바뀌면 접속 자체를 중단하므로 같은 경로라도 새 원격을 로컬에서 다시 승인해야 한다. 새로 예약한 SHA가 준비 중 바뀌면 기존 승인을 다른 커밋에 쓰지 않는다. 수동 예약은 감독 프로그램 재기동 시 초기화된다. 취소한 커밋은 같은 SHA가 계속 최신인 동안 자동 재예약하지 않는다.
- 실제 변경·확인은 해당 기기 localhost에서만, Git 설정·예약·취소는 별도의 OS 사용자 승인까지 거친다. 작업 Control, 페어링 RPC 및 원격 화면에서 Git 명령을 실행하거나 다른 기기의 원격을 지정할 수 없다. 원격에는 공급원/브랜치 상세를 제외한 상태만 표시한다. **다른 허브에 링크된 기기는 적용하지 않는다.** 저장된 링크가 오프라인이어도 마찬가지다. 안전하게 적용하려면 상위 허브 배정을 중지해서 모두 비운 후 기기에서 명시적으로 링크를 해제하고, 완료 뒤 다시 연결한다. 관리형 허브는 연결된 기기에서 실행·대기 중인 허브 작업도 모두 비워야 한다.

## 공급망과 운영 제한

- Git 소스는 **서명 릴리스가 아니다**. 원격의 승인 대상에 코드를 쓸 수 있는 사람이 이 기기의 사용자 권한으로 데몬을 실행할 수 있다. 본인이 신뢰하는 저장소와 보호된 브랜치만 사용한다. 같은 OS 사용자로 이미 임의 코드를 실행할 수 있는 프로세스와 격리하는 샌드박스는 아니다. 관리자 코드나 관리 포트를 역방향 프록시, 공유 로그 또는 작업 세션에 주지 않는다.
- 일반 공개 HTTPS(시스템 CA 검증, 리디렉션과 HTTPS 계정/토큰/저장된 credential helper 미지원), SSH(`ssh://…` 또는 일반 SCP식 `git@host:path`, 비대화형 공개키/SSH 에이전트와 **기존 known_hosts** 필요, 키와 Host alias 등은 데몬을 돌리는 사용자의 `~/.ssh/config`를 따름)를 지원한다. Git URL rewrite, 시스템/사용자 Git 설정, 저장소 포함 설정/훅, 외부 remote helper, 서브모듈, 옵션 문자열, `http://`, `git://`, 비밀번호·쿼리·fragment 등을 사용하지 않는다. 로컬 경로는 기기의 절대 경로(단일 로컬 설정 `remote.origin.url`, linked worktree 지원)다. 로컬 bare 파일 원격은 `file:///…` 또는 체크아웃 origin의 로컬 경로로 지정할 수 있으며 현재 사용자 소유여야 한다. 일반 Git SHA-1 저장소와 제한된 브랜치/URL 경로 문자만 지원한다. 사설 HTTPS는 현재 SSH 공개키 연결로 대체해야 한다.
- 준비 단계는 원격에서 고정 SHA를 격리해 가져오고, `bin/`, `src/`, `web/`의 일반 실행 파일과 고정된 npm v3 잠금 파일만 읽는다. 운영 의존성은 공개 npm 레지스트리 HTTPS 및 잠금 파일 무결성으로만 `npm ci --ignore-scripts`하며, 저장소 `.npmrc`, 라이프사이클 스크립트, Git 의존성, 네이티브 모듈은 사용하지 않는다. npm 접속이 필요할 수 있다. 기존 체크아웃에서 `pull`, `reset`, `checkout`, 빌드를 하지 않는다. 격리 팩·릴리스에는 크기 제한이 있고 너무 큰 저장소는 거부한다. 보안·시간 제한 오류가 나면 자동으로 같은 SHA를 반복 적용하지 않는다.

## 교체·복구

- 감독 프로그램은 별도 프로세스로 살아 있고 설치별 잠금을 잡는다. 적용 직전에 대화·작업·대기열·요청을 다시 확인하고 같은 이벤트 루프에서 새 작업 유입을 막는다. 기존 프로세스가 정상 종료된 뒤에만 DB/WAL, 환경설정, 기기 토큰, 프로젝트 파일 등 `data/`를 검증·백업한다. 이전 실행 버전과 서비스 등록은 제자리 보존한다. 새 버전이 실제로 마이그레이션한 뒤에도 시험 중에는 외부 작업을 받지 않는다. 버전·전체 SHA·자식 PID·로컬 건강 응답을 검증해 활성 포인터를 기록한 뒤에만 작업을 다시 받는다.
- 실패하면 새 프로세스를 끄고 백업 무결성을 검증하여 **데이터 스키마와 이전 실행 버전을 함께** 되돌린다. 감독 프로그램이 시험 도중 끊긴 경우 정상 감독 명령으로 다시 시작하면 미완료 적용을 복원하고 이전 릴리스를 시작한다. 첫 초기화가 실패했다면 초기 SHA를 명시해 다시 시작한다. 원인은 화면/`aoz update status`에 남고 중단 상태는 `aoz update git-info "$MANAGED"`로 오프라인에서도 읽을 수 있다. 손상된 백업이나 해제되지 않은 자식 잠금을 만나면 덮어쓰지 않고 멈춘다. 실행 중인 데몬에서 상태 파일을 편집하거나 백업을 교체하지 않는다.
- 이미 새 버전이 일을 받은 **성공 이후**의 문제까지 자동으로 예전 DB를 덮어쓰지는 않는다. 작업을 멈추고 현재 관리형 데이터도 별도로 보관한 뒤 어떤 데이터·버전으로 복구할지 결정한다. 전환 자체를 취소하려면 새 감독 서비스와 프로세스를 먼저 완전히 정지시키고, 보존한 비관리형 서비스 정의와 원본 데이터로 이전 서비스를 다시 시작할 수 있다. 복사된 관리형 데이터에만 기록된 새 작업은 원래 데이터에 자동 합쳐지지 않는다. 업데이트 백업·이전 실행 파일은 개인정보가 있는 로컬 자산이다. 실행별 격리 Git 캐시는 정상 종료 시 정리한다. 용량을 모니터하고 보존 정책을 별도로 정한다.
- 시험/백업이 보호하는 범위는 AOZ의 `data/`와 관리형 실행 경로다. 외부 작업 폴더, AI CLI 홈, 운영체제 변경까지 되돌리는 기능은 아니다. Windows에서는 [일회성 업데이트](ONCE-UPDATE.md)나 기존 `install.ps1`을 사용한다. 이 기능은 자동으로 Windows 서비스, 원격 기기, 기존 서명 설치, GitHub 또는 릴리스 채널을 변경하지 않는다.

격리 검증: `node --test test/update-git.test.ts test/update-backup.test.ts test/git-update-integration.test.ts`. `AOZ_TEST_CHROME=/path/to/chromium npm test`로 Git 설정 화면과 기존 서명 릴리스 화면을 포함한 회귀 테스트를 실행할 수 있다.
