# 데몬 업데이트

기기마다 신뢰할 Git 저장소와 브랜치를 한 번 등록해 두고, 요청할 때만 그 브랜치의 최신 커밋으로 바꾼다. 쓰던 데이터와 포트는 그대로다. 저절로 확인하거나 업데이트하지 않으며, 등록하지 않은 설치는 바뀌지 않는다. 명령과 파일 이름의 `once`는 이 방식을 가리킨다.

## 웹 설정에서 등록

`aoz install`로 등록해 켠 데몬이면 아래의 수동 절차 대신 **설정 > 데몬 업데이트**에서 등록한다. 현재 커밋과 기준 저장소의 최신 커밋도 여기서 본다.

1. 이 컴퓨터의 `localhost` 화면에서 **기준 저장소 등록**을 누른다. 저장소와 브랜치는 지금 설치한 폴더의 `origin`과 현재 브랜치로 채워져 있다. 폴더를 적으면 그 폴더의 `origin`을 쓴다.
2. 화면에 나온 원격 주소, 브랜치, 커밋을 확인하고 등록한다. 지금 실행 중인 커밋이 들어 있지 않은 브랜치는 받지 않는다. 푸시하지 않은 커밋으로 데몬을 돌리고 있으면 먼저 푸시한다.
3. 데몬은 시작 프로그램의 고정 사본을 준비하고 새 배정을 보류한 채 하던 일이 끝나기를 기다린다(30분, 그 전에는 취소할 수 있다). 그다음 떨어진 프로세스가 데몬을 멈추고 `once-init`과 같은 일을 한 뒤 로그인 서비스(macOS의 LaunchAgent, Windows의 시작프로그램 `agent-office-zeta.vbs`, Linux의 `systemd --user` 서비스)의 시작 명령을 `once-serve`로 바꾼다. 1분쯤 끊긴다.

- 새 데몬이 켜지지 않으면 데이터를 되돌리고 이전 시작 명령으로 다시 켠다. 옮기는 중에 컴퓨터가 꺼지면 다음에 켜질 때 되돌리거나 남은 일을 마친다.
- 파일은 데이터 폴더 옆의 `<데이터 폴더>-update/`에 있다. `at_…/launcher`가 고정 시작 프로그램, `at_…/once`가 `ROOT`다. 데몬 로그는 `ROOT/daemon.log`(Linux는 `journalctl --user -u agent-office-zeta`), 등록 기록은 `enroll.json`과 `enroll.log`다.
- 등록한 뒤에는 같은 화면에서 최신 커밋을 확인해 바로 업데이트하거나 기준을 바꿀 수 있다. 기준을 바꿔도 커밋은 바뀌지 않으며, 지금 실행 중인 커밋이 들어 있는 브랜치만 받는다.
- 등록, 변경, 취소, 업데이트 버튼은 이 컴퓨터의 `localhost` 화면에서만 된다. tailnet이나 LAN 화면에서는 상태를 보고 최신 커밋을 확인하는 것만 된다. 작업 세션의 요청은 받지 않는다.
- 다른 허브에 연결된 기기도 등록할 수 있다. 허브가 그 기기에 새 일을 미루고, 하던 일의 결과를 받은 뒤에 옮긴다. 이 약속을 모르는 이전 버전의 허브면 기다리다가 그만두므로 **허브를 먼저 업데이트한다**.
- Windows에서 데이터 폴더나 그 바로 위 폴더에 다른 계정이 쓸 수 있으면 등록하지 않는다. 이유는 화면에 나온다.
- 이전 설치로 돌아가려면 데몬이 쉬고 있을 때 `aoz update once-uninstall ROOT`로 멈추고, `ROOT/backups/<첫 백업>/service-config`를 원래 시작 파일로 되돌리고, 데이터 폴더의 `.aoz-once-v1`을 지운 뒤 다시 켠다(macOS는 `bootstrap`, Windows는 그 `.vbs` 실행, Linux는 `systemctl --user daemon-reload`와 `systemctl --user enable --now agent-office-zeta`). 이전 폴더의 코드가 지금 데이터의 스키마를 지원해야 한다.

### 터미널에서 등록

화면이 없는 서버에서는 localhost 화면 대신 그 컴퓨터의 터미널에서 같은 일을 한다. 세 운영체제에서 모두 된다. 작업 세션에서는 실행할 수 없다.

```sh
aoz update register                       # 저장소, 브랜치, 커밋을 보여 주기만 한다
aoz update register --commit <전체 SHA>    # 확인한 커밋으로 등록하고 끝날 때까지 기다린다
```

다른 저장소나 브랜치는 `aoz update register <저장소> --branch <이름>`으로 고른다. 이미 등록했으면 같은 명령이 기준을 바꾼다.

SSH 원격은 사용자의 `~/.ssh/config`에 있는 키와 별칭을 그대로 쓴다. 다만 비대화형이므로 암호를 물어보는 키는 에이전트에 들어 있어야 하고, 호스트 키는 미리 `known_hosts`에 있어야 한다.

## 최초 1회를 직접 하기: 기존 macOS LaunchAgent에서 시작 경로 준비

기존 `serve`(예: `dev.bugcaptor.agent-office-zeta`의 0.4.11)는 자신에게 새 배정만 막거나 독립 프로세스로 인계할 수 없다. **첫 적용은 기기 사용자의 로컬 관리 터미널과 점검 시간**이 필요하다. 그 이후에는 같은 LaunchAgent와 데이터를 사용한다. 아래 작업은 서비스를 실제로 전환하려는 사용자만 실행한다.

1. 검토한 커밋의 AOZ 사본을 기존 실행본·데이터와 별개의 고정 경로에 준비한다. 감독/시작 코드가 여기서 실행되므로 신뢰하는 사용자만 이 경로와 `PATH`를 변경할 수 있어야 한다. `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`로 의존성을 설치한다. `install.sh`, `aoz install` 또는 `npm link`를 쓰지 않는다. 기존 LaunchAgent 정의 및 기존 실행본은 제자리에 백업/보관한다. `launchctl print`와 현재 상태에서 실제 데이터 경로(`AOZ_HOME` 또는 `/api/state`의 `dataDir`)와 포트를 확인한다. Node 22.18+, 패치된 Git, npm 및 SSH 원격의 경우 기존 known_hosts와 비대화형 키가 필요하다. 원격·**고정 브랜치**·최초 커밋 전체 SHA를 신뢰하는 소스와 대조한다.
2. 기존 허브에 새 작업과 요청을 보내는 곳을 먼저 멈춘다. 기존 버전에는 배정 차단 기능이 없으므로 **진행 중인 작업/대화/요청이 없고 중지 직전 새로 배정될 작업이 없을 때만** 해당 LaunchAgent를 내린다. 강제 종료로 유휴 상태를 만들지 않는다. 오프라인 기기나 의존성을 기다리는 등 아직 실행되지 않는 대기 항목은 남아 있어도 된다. 다른 허브에 연결된 기기라면 그 허브가 이 기기에 시킨 일도 없어야 한다. `bootout` 이후 기존 `serve`/자동 재실행 도구가 다시 시작하지 않도록 한다. 실패한 `bootout`을 무시하고 다음 단계로 가면 안 된다.

   ```sh
   NODE=/absolute/path/to/node
   AOZ=/absolute/reviewed/aoz/bin/aoz.mjs
   ROOT="$HOME/aoz-once"              # 아직 없는 경로; AOZ_HOME과 서로 포함하지 않음
   DATA=/absolute/path/to/existing/aoz-data
   PLIST="$HOME/Library/LaunchAgents/dev.bugcaptor.agent-office-zeta.plist"
   SOURCE=ssh://git@trusted-host:2222/owner/agent-office-zeta.git
   SHA='검토한-40자리-SHA'             # 실행 전에 실제 값으로 바꿀 것
   PORT=7790                          # 기존 포트로 바꿀 것

   launchctl bootout "gui/$(id -u)" "$PLIST"
   "$NODE" "$AOZ" update once-init "$ROOT" "$SOURCE" --branch main --commit "$SHA" \
     --from-home "$DATA" --port "$PORT" --service-file "$PLIST"
   ```

   `once-init`은 로컬 사용자가 이 브랜치에 대해 **앞으로 `daemon update`를 요청할 때마다**, 활성 SHA와 마지막으로 신뢰한 SHA 모두에 대해 동일/상향 표시 버전의 fast-forward만 한 번씩 실행할 수 있게 승인하는 명령이다. 실행 중 DB, 데이터/부모 경로 권한, 파일 링크 및 무결성 문제가 있으면 적용하지 않는다. 초기 실행본은 격리해서 준비하고 검증한다. 기존 데이터와 plist를 백업한 다음 신규 실행을 막은 시험 데몬으로 건강을 확인하고 다시 정상 종료시킨다. 성공 시 기존 데이터에 `.aoz-once-v1` 시작 표지와 활성 커밋을 기록한다. 시험 실패 시 백업을 복구하고 서비스는 등록하지 않는다. 기존 실행본/정의는 이 명령으로 수정하지 않는다. 최초 전환은 이전 버전이 실제로 디스크에 저장한 상태만 가져올 수 있다. 전환 이후에는 대기 지시의 세션 이어가기 정보와 도구 호출 한도도 함께 저장한다.
3. 성공 후 사용자가 기존 LaunchAgent 정의를 검토해 `ProgramArguments`를 아래 배열로 **교체**한다. 레이블, `RunAtLoad`, `KeepAlive`는 유지한다. 기존 `serve`·`--port`·셸 래퍼·`--keep`는 새 인자에 넣지 않는다. `PATH`에 신뢰하는 Git/npm 및 AI CLI가 있는지, SSH 에이전트가 필요하면 실제 LaunchAgent 환경에서 접근 가능한지 확인한다. `StandardOutPath`와 `StandardErrorPath`는 **`AOZ_HOME` 밖**의 사용자 전용 경로로 옮긴다(복구 때 데이터 디렉터리를 통째로 교체하므로 열린 로그 파일은 이전 디렉터리에 남을 수 있다). 둘 다 기존 plist를 별도 보관한 뒤 편집한다.

   ```text
   /absolute/path/to/node
   /absolute/reviewed/aoz/bin/aoz.mjs
   update
   once-serve
   /absolute/path/to/aoz-once
   ```

   ```sh
   plutil -lint "$PLIST"
   launchctl bootstrap "gui/$(id -u)" "$PLIST"
   "$NODE" "$AOZ" daemon update-status --port "$PORT"
   ```

   plist를 직접 고치는 대신 `"$NODE" "$AOZ" update once-install "$ROOT"`로 같은 등록 파일을 새 시작 명령으로 바꾸고 켤 수도 있다. 이때 로그와 실행 스크립트는 `ROOT`에 둔다. 사용자가 plist에 따로 넣은 설정은 남지 않는다.

   기존 레이블과 새 경로의 데몬을 동시에 시작하지 않는다. `once-serve`는 선택한 실행본을 **같은 프로세스**에서 연다. 종료 뒤 다시 실행하는 것은 기존 LaunchAgent의 `KeepAlive`다. 정상 운영 중 별도 감독 자식이나 Git 폴링은 없다. 단순 터미널 `once-serve`는 첫 시작을 점검하는 데 쓸 수 있지만, 자동 재시작 주체가 없으므로 이후 예약용으로는 지원하지 않는다. Windows와 Linux는 아래의 절차를 따른다. root는 지원하지 않는다.

## 최초 1회: Windows

PowerShell에서 아래 순서로 한다. 앞의 1번과 2번에 적은 확인(신뢰하는 원격·브랜치·커밋, 진행 중인 일이 없을 것)은 같다. 지금 쓰는 Git 체크아웃을 고정 시작 프로그램(`$AOZ`)으로 계속 써도 된다. 데이터나 `$ROOT`와 겹치지만 않으면 되고, 이후 업데이트는 이 폴더를 고치지 않는다.

```powershell
$AOZ  = 'C:\path\to\agent-office-zeta\bin\aoz.mjs'
$ROOT = "$HOME\aoz-once"                    # 아직 없는 경로
$DATA = "$HOME\.agent-office-zeta"
node $AOZ uninstall                         # 시작프로그램 등록을 풀고 데몬을 끈다. 데이터는 남는다
node $AOZ update once-init $ROOT 'ssh://git@trusted-host:2222/owner/agent-office-zeta.git' --branch main --commit '검토한-40자리-SHA' --from-home $DATA --port 7790
node $AOZ update once-install $ROOT         # 로그인할 때 켜지게 등록하고 바로 켠다
node $AOZ daemon update-status
```

- `once-init`이 실패하면 `node $AOZ install --no-open`으로 이전 방식대로 다시 켠다.
- `once-install`은 시작프로그램의 `agent-office-zeta.vbs`를 바꾼다. launchd가 없으므로 `once-serve --keep`이 데몬을 자식으로 두고 다시 켠다. 데몬은 켤 때의 환경 변수를 물려받으므로, AI 도구 안의 셸이 아니라 일반 터미널에서 실행한다.
- 로그는 `$ROOT\daemon.log`다. Windows에서는 열린 파일이 있는 폴더를 바꿀 수 없어 데이터 폴더 밖에 둔다. 복구할 때 데이터 폴더를 연 프로그램이 있으면 잠시 기다렸다가 멈추므로, 닫은 뒤 `once-recover`를 실행한다.
- 소유자와 권한 비트 대신 접근 제어 목록을 본다. 데이터 폴더, 그 바로 위 폴더, `$ROOT`에 이 계정·SYSTEM·관리자 말고 쓸 수 있는 계정이 있으면 거부한다. `$ROOT`는 만들 때 다른 계정에 닫는다.
- SSH 원격은 Git for Windows의 ssh가 사용자의 `.ssh`(config, known_hosts, 암호 없는 키)를 읽는다. Windows의 ssh-agent는 쓰지 못한다. `.ssh\config`도 읽지만, 호스트 키 확인과 비대화형 설정은 업데이트 쪽 값이 앞선다.
- 끄고 등록을 풀 때는 `update once-uninstall $ROOT`를 쓴다(macOS도 같다). 예전 방식으로 돌아가려면 그 뒤에 데이터의 `.aoz-once-v1`을 지우고 `install.ps1`을 실행한다.

## Linux

Linux는 `aoz install`이 만든 systemd 사용자 서비스(`~/.config/systemd/user/agent-office-zeta.service`)만 등록한다. 관리자 권한은 쓰지 않는다.

- **새로 설치**: `install.sh`를 실행한 뒤 웹 설정이나 `aoz update register`로 등록한다.
- **쓰던 설치**: [아래](#쓰던-linux-설치에-처음-적용)의 순서를 한 번만 따른다.
- **예전에 `once-init`으로 직접 등록한 설치**: 새 버전을 받은 폴더에서 `node bin/aoz.mjs update once-install "$ROOT"`로 서비스를 다시 등록한다. 직접 만든 다른 이름의 서비스가 있으면 먼저 끈다. 고정 시작 프로그램은 예전 것이 그대로 쓰이므로, 아래의 저절로 되돌리기까지 쓰려면 등록을 풀고 처음부터 다시 등록한다.
- **처음부터 직접 등록**: `aoz uninstall`로 멈추고, 위의 Windows 절차와 같은 순서로 `once-init`과 `once-install`을 실행한다.

systemd는 서비스를 멈출 때 그 cgroup의 프로세스를 모두 끝내고, 떨어져 나간 자식도 가리지 않는다. 그래서 등록과 업데이트를 맡는 프로세스는 `systemd-run --user --scope`로 데몬의 서비스와 다른 scope에서 돈다. 그 프로세스는 자기가 서비스의 cgroup 안에 있으면 아무것도 하지 않고 그만둔다. 등록한 서비스는 `Restart=always`, `RestartSec=3`, `TimeoutStopSec=20`으로 바뀌고 재시작 횟수에 한도를 두지 않는다. `on-failure`로는 데몬이 업데이트하려고 정상 종료한 뒤 새 커밋이 켜지지 않는다. 추가 설정으로 한도를 둔 서비스에서 켜지지 않는 커밋이 한도를 채우면, 업데이트 프로세스가 되돌린 뒤 `reset-failed`와 `start`로 다시 켠다. 사람이 멈춘 서비스는 켜지 않는다.

등록하거나 업데이트하기 전에 사용자 버스와 `systemd-run`을 실제로 불러 보고, 안 되면 데몬을 멈추지 않고 까닭을 알린다. systemd 버전이 아는 옵션만 쓰며, 명령의 `$`를 바꿔 넣는 버전(254부터)에서는 그 기능을 끈다.

- **끊겼을 때**: 로그아웃, 재부팅, 정전으로 업데이트와 데몬이 함께 끊기면 그때 또는 다음에 켜질 때 저절로 되돌린다. 업데이트 프로세스만 죽었으면 살아 있는 데몬이 몇 초 안에 알아챈다. 아직 데몬을 멈추기 전이었으면 미뤄 둔 일을 이어서 하고, 새 커밋을 시험하던 중이었으면 시험 데몬이 스스로 끝나고 다시 켜질 때 백업으로 되돌린다. 업데이트를 다시 시도하지는 않는다.
- **한 번만 되돌리기**: 업데이트와 복구는 같은 잠금을 끝까지 잡고, 죽으면 운영체제가 푼다. 잠금이 풀렸는데 끝내지 못한 기록이 남았을 때만 주인이 죽은 것으로 본다. `once-recover`를 함께 실행해도 한쪽만 되돌린다. 되돌리지 못하면 멈춰서 기다리며 까닭을 로그에 남긴다.
- **등록하다 끊겼을 때**: 다음에 로그인하거나 재부팅하면 저절로 되돌리거나 남은 일을 마친다. 바로 하려면 `systemctl --user start agent-office-zeta`를 실행한다.
- **로그아웃**: linger를 켜지 않으면 로그아웃할 때 데몬과 업데이트가 함께 꺼진다. 허브에서 업데이트할 서버는 `loginctl enable-linger`를 해 둔다.
- **그룹 쓰기**: umask가 002인 배포판에서는 데이터 폴더 안에 그룹이 쓸 수 있는 파일이 생긴다. 데이터 폴더 자체가 다른 계정에 닫혀 있으면(기본 0700) 백업하기 전에 그 안의 그룹·다른 계정 쓰기 권한을 닫는다. 데이터 폴더나 그 바로 위 폴더에 다른 계정이 쓸 수 있으면 등록하지 않는다.

### 쓰던 Linux 설치에 처음 적용

이전 버전의 데몬은 등록을 받지 못하므로 새 코드로 한 번 바꿔 켜야 한다. 이때 한 번은 데몬이 꺼지므로 그 기기에 도는 작업과 대화가 없을 때 한다. 다른 허브에 연결된 기기면 **허브를 먼저 업데이트**한다.

1. 그 계정으로 직접 로그인한 터미널(SSH 포함)에서 확인한다. Node.js를 mise나 nvm으로 깔았으면 그 `node`와 `npm`이 잡히는 셸이어야 한다.

   ```sh
   systemctl --user is-active agent-office-zeta    # active
   loginctl show-user "$USER" -p Linger            # 서버면 yes. 아니면 loginctl enable-linger
   node --version; npm --version
   ```

2. 데이터를 따로 보관한다. 처음 바꾸는 이 단계는 업데이트 기능의 자동 백업 밖에 있다. 멈춘 뒤에 복사해야 온전하다.

   ```sh
   systemctl --user stop agent-office-zeta
   cp -a ~/.agent-office-zeta ~/.agent-office-zeta-before-update
   cp -a ~/.config/systemd/user/agent-office-zeta.service ~/agent-office-zeta.service.before
   ```

3. 받은 폴더에서 새 코드로 바꿔 켠다. 기본 포트(7790)가 아니면 `--port`를 붙인다. 데이터, 기기 연결, 대기 중인 일은 그대로다.

   ```sh
   cd ~/agent-office-zeta
   git rev-parse HEAD                  # 되돌릴 때 쓸 커밋
   git pull --ff-only && sh install.sh --no-open
   ```

4. 등록한다. 여기서부터는 실패하면 데이터와 이전 서비스로 저절로 돌아온다.

   ```sh
   aoz update register                       # 저장소, 브랜치, 커밋을 확인
   aoz update register --commit <전체 SHA>
   aoz daemon update-status                  # phase가 updated이고 currentSha가 그 커밋
   ```

5. 허브에서 `daemon update-status`로 그 기기가 보이는지 확인한다. 보관한 사본에는 대화가 들어 있으니 확인한 뒤 지운다.

3번에서 켜지지 않으면 `journalctl --user -u agent-office-zeta`로 까닭을 본 뒤 `git checkout <이전 커밋>`, `sh install.sh --no-open`으로 돌아간다. 새 데몬이 이미 데이터를 연 뒤라 이전 코드가 켜지지 않으면, 멈추고 2번의 사본을 되돌린다.

서비스는 `aoz install`을 실행한 Node.js의 경로를 기억한다. mise나 nvm에서 그 버전을 지우면 데몬이 켜지지 않는다. 새 버전으로 옮길 때는 지우기 전에, 새 `node`가 잡히는 셸에서 `aoz update once-install <ROOT>`를 실행한다. 업데이트에 쓰는 npm은 그 Node.js에 딸린 것을 먼저 쓰므로 mise의 대리 명령(shim)이 PATH에 있어도 된다.

등록할 수 없는 환경이면 까닭을 화면과 명령에서 알려 준다.

| 환경 | 할 일 |
| --- | --- |
| systemd가 없는 배포판, systemd 없이 도는 컨테이너 | `aoz serve`를 그 환경의 서비스 관리자로 켜고, 업데이트는 `git pull`로 한다 |
| systemd를 켜지 않은 WSL | `/etc/wsl.conf`의 `[boot]`에 `systemd=true`를 적고 WSL을 다시 켠다 |
| `su`나 `sudo`로 바꾼 계정 | 그 계정으로 직접 로그인한 터미널(SSH 포함)에서 실행한다 |
| root, 시스템 서비스(`/etc/systemd/system`), 터미널에서 켠 `aoz serve` | 끄고, 일반 사용자로 `aoz install`을 실행한 뒤 등록한다 |
| 추가 설정(`systemctl --user edit`)으로 ExecStart, Restart, Type을 바꾼 서비스 | 그 줄을 지우고 다시 켠 뒤 등록한다 |
| 오래된 systemd | 등록할 때 실제로 되는지 확인한다. 시험한 버전은 249, 255, 263이다 |
| npm이 없는 Node.js | npm을 함께 설치하고 `aoz install`을 다시 실행한다 |

## 이후 일회성 요청·확인

- 이 허브의 총괄 대화에서 “이 허브 데몬을 한 번 업데이트해 줘”라고 말한다. 총괄이 아래 명령을 실행한다. 특정 SHA를 요구하면 `args`에 `"sha":"<전체 SHA>"`도 넣는다. 작업 세션은 예약할 수 없다. 최초 등록이 원격과 브랜치를 승인한 것이므로 이후 별도 승인은 필요하지 않다. 총괄의 답이 끝나고 도는 작업이 없을 때 적용한다.

   ```aoz
   {"do":"aoz","run":"daemon update"}
   ```

- 기기 로컬에서 직접 예약하려면 `aoz daemon update [--sha <전체-SHA>] --port <포트>`를 쓴다. 명시 SHA는 현재 고정 브랜치 끝과 일치해야 한다. 생략하면 확인한 최초 SHA 하나를 고정하고 준비/종료 대기 사이에 원격이 움직였는지도 재확인한다. 저장한 origin이 달라졌거나 브랜치 변경, 이력 역행, 표시 버전 하락이라면 이 경로에서 승인할 수 없다. Git URL, SSH 및 의존성 검증은 [아래](#공급망과-제한)에 적었다. 승인한 원격의 쓰기 권한자는 이 기기에서 실행할 코드를 배포할 수 있다. OS 사용자 계정을 공유하는 프로세스에 대한 샌드박스는 아니다. 작업·다른 기기의 원격 호출·원격 CLI에는 관리 명령을 열지 않는다.
- 허브에 연결된 기기는 `args`에 `"device":"<기기 이름이나 id>"`를 넣는다(CLI는 `--device`). 그 기기에서 위의 최초 등록을 마쳤어야 하고, 허브와 기기 모두 이 기능이 있는 버전이어야 한다. 허브는 "한 번 업데이트하라"와 기대하는 SHA만 보낸다. 원격과 브랜치는 기기에 고정한 값이고 허브에서 바꿀 수 없다. 따라서 이 등록은 그 기기가 연결된 허브의 사용자 요청도 함께 승인하는 것이다. 여러 대를 바꿀 때는 연결된 기기를 먼저, 허브를 마지막에 한다. 허브가 다시 켜지는 동안에는 다른 기기에 요청할 수 없다.
- `daemon update-status`로 예약 ID, 대상 SHA, 현재 SHA와 상태를 본다. 총괄 대화에서도 `daemon update-status`를 조회할 수 있고, `device`로 연결된 기기를 본다. 실패한 까닭은 그 기기에서만 보인다. 데몬에 접속하지 못할 때는 고정 사본에서 `aoz update once-info "$ROOT"`로 확인한다. **예약 반환은 성공이 아니다.** 적용을 확인하려면 그 예약 ID의 `updated`와 현재 SHA를 확인한다. 같은 시점에는 하나만 예약되며 실패 SHA를 자동 재시도하지 않는다.

## 인계·복구와 범위

- 예약하면 채팅 및 작업 큐에서 **새 배정만** 차단한다. 계속 들어온 메시지/작업은 기존 DB에 대기하고 실행 중인 로컬/연결 기기 작업, 처리 중인 HTTP 및 기기 호출, 종료 후속 동작은 끝까지 기다린다. 직접 새 실행을 여는 요약·이미지 요청은 일시적으로 거부한다. 안전한 종료를 확인할 수 없거나 대기가 30분을 넘으면 강제 종료하지 않고 이전 데몬에서 작업 배정을 재개한다. 데몬을 닫는 동안 요청은 잠시 503 또는 연결 오류가 날 수 있다.
- 연결된 기기를 갱신할 때는 허브가 그 기기에 새 일을 보내지 않겠다고 답하고, 끝난 일의 결과를 허브가 받은 것까지 확인한 뒤에 데몬을 닫는다. 그동안 허브에 들어온 일은 허브의 대기열에 남고, 기기가 다시 붙거나 업데이트를 그만두면 이어진다. 허브가 이 약속을 모르는 이전 버전이면 답이 없어 30분 뒤 적용하지 않고 끝난다.
- 독립 갱신 프로세스가 종료 확인과 데이터 잠금 해제 후 DB/WAL·프로젝트 파일·기기 신원·설정을 스냅샷으로 보관한다([시안](#시안과-백업)은 제외). 이전 실행본과 별도 해시도 그대로 유지한다. LaunchAgent가 기동한 새 데몬은 스키마와 로컬 건강(PID·버전·SHA·준비 상태)이 확인되어 활성 SHA를 내구성 있게 기록하기 전에는 외부 요청이나 작업을 받지 않는다. 성공 또는 복구 후 원래 데이터의 순서·의존성·세션으로부터 재개한다. 실행본이나 작업 폴더에 `pull/reset`하지 않는다.
- 활성화 전 시험 실패 시 시험 데몬이 데이터 잠금을 해제한 뒤 검증한 백업을 복원하고 이전 SHA를 다시 시작한다. 독립 프로세스 자체가 강제 종료되었으면 자동으로 다른 시도를 하지 않으며, 다음 기동은 미완료 기록을 보고 멈추어 기다린다([Linux](#linux)는 다음 기동이 저절로 되돌린다). 관리자는 `once-info`로 확인한 뒤 같은 기기의 고정 사본으로 `aoz update once-recover "$ROOT"`를 실행한다. 살아 있는 갱신 프로세스가 잠금을 잡고 있으면 복구 명령은 거부한다. 백업이 손상되었거나 시험이 잠금을 계속 잡으면 덮어쓰지 않는다. 최초 준비가 실패했다면 미완료 복구부터 끝내고, 기존 정의로 재개하거나 새 빈 업데이트 경로로 최초 절차를 다시 검토한다.
- 성공 기록 뒤에 새 데몬이 이미 받은 일을 잃게 할 수 있으므로 **활성화 이후 문제는 백업으로 자동 되감지 않는다.** 운영자는 새 데이터도 보존하고 별도로 복구 여부를 판단한다. `ROOT/backups`와 `ROOT/releases`는 자동 정리하지 않는다. 백업에는 개인정보가 있으므로 임의로 공유하지 말고 디스크 용량과 보존 기한을 관리한다. 외부 작업 폴더, AI CLI 홈, 운영체제 및 서비스 관리자 설정은 롤백 범위 밖이다. 이 기능을 모르는 예전 `serve` 실행본은 새 시작 표지를 확인하지 못하므로 예전 로그인/재기동 도구를 함께 돌리면 안 된다.

## 시안과 백업

[시안과 첨부한 파일](../README.md#시안-공유)은 데이터 폴더에 최대 한도(기본 20GB)까지 쌓이므로 백업에 복사하지 않고 제자리에 둔다. `artifacts.json`의 기록, 폴더의 표시, 파일의 크기가 모두 맞는 것만 빼고, 확인하지 못한 것은 전처럼 모두 복사한다.

- 업데이트에 성공하면 시안은 그대로다. 실패해 되돌리면 백업한 데이터를 되살리고 시안을 그 안으로 옮겨 놓는다. 옮기는 도중에 꺼져도 `once-recover`가 남은 것부터 잇는다. 백업한 뒤 밖에서 지워진 시안이 있으면 개수를 결과에 적는다.
- 데이터 폴더 밖에 둔 시안은 백업하지도 바꾸지도 않는다.
- **백업은 시안의 사본이 아니다.** 시안 파일을 잃으면 `ROOT/backups`에서 되살릴 수 없다.
- 백업을 손으로 되돌릴 때는 `snapshot.json`의 `format`을 먼저 본다. `2`면 `data`만 복사해서는 시안이 빠진다. 지금 데이터 폴더를 지우지 말고, 그 안의 `aoz-artifacts-…`에서 `kept`에 적힌 파일을 되돌린 폴더의 같은 자리로 옮긴다. 옮기지 않고 켜면 데몬은 그 시안을 정리된 것으로 기록한다. 백업한 뒤에 만든 시안은 되돌린 기록에 없어 다음 정리 때 지워지므로 먼저 내려받는다.
- 백업과 복구는 등록할 때 만든 **고정 시작 프로그램**이 한다. 이 기능이 없는 버전으로 등록한 기기는 데몬을 업데이트해도 전처럼 시안까지 모두 복사한다. 안전하지만 느리고 디스크를 많이 쓴다. 고정 시작 프로그램을 새 버전으로 바꿔 다시 등록해야 달라진다. 이전에 만든 백업에 들어 있는 시안은 저절로 지우지 않는다.
- `get`으로 받은 사본(`transfers/`, 14일)과 대화에 올린 파일은 전처럼 백업에 들어간다.

## 공급망과 제한

- 승인한 브랜치에 쓸 수 있는 사람은 이 기기의 사용자 권한으로 코드를 실행할 수 있다. 직접 관리하거나 믿는 저장소와 보호된 브랜치만 등록한다.
- 원격은 HTTPS(시스템 인증서로 확인, 계정·토큰·리디렉션 없음), SSH(`ssh://…`나 `git@host:path`, 비대화형 키와 기존 `known_hosts`), 이 기기의 `file:///…` bare 저장소를 쓸 수 있다. 인증이 필요한 사설 저장소는 SSH로 등록한다. 사용자의 Git 설정, 훅, credential helper, 서브모듈은 쓰지 않는다.
- 커밋에서 `bin/`, `src/`, `web/`의 일반 파일과 잠금 파일만 읽는다. 의존성은 공개 npm 저장소에서 잠금 파일의 무결성 값으로 확인해 설치하고, 설치 스크립트와 네이티브 모듈은 쓰지 않는다. 등록할 때 쓴 체크아웃에는 `pull`, `reset`, 빌드를 하지 않는다.
