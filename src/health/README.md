# 기기 로컬 AI CLI 건강 점검

`src/health/index.ts`에서 `createCliHealth(deps?)`로 기기별 서비스를 만든다. 기존 `Device.detect()`나 `ready`, 스케줄러, RPC, UI는 바꾸지 않는다. 보고서는 설치 경로·원문·계정 정보를 포함하지 않으며 기기 ID, 관측 시각, 저장 및 동시성 제어는 호출자가 담당한다.

```ts
import { createCliHealth } from './health/index.ts';

// 경로를 지정해야 한다면 운영자가 확인한 실행 파일의 절대 경로만 로컬 설정에서 받는다.
const health = createCliHealth();
const report = await health.probe('codex', { timeoutMs: 3_000, retries: 1, rediscover: true });
```

## 지원 범위

| 백엔드 ID | 기본 로컬 점검 | 변경을 수반하는 복구 |
| --- | --- | --- |
| `codex` | `codex --version`, `codex login status` | 수동. 원래 설치 경로가 npm, Homebrew, 직접 설치 중 무엇인지 추측하지 않는다. |
| `claude` | `claude --version`, `claude auth status`의 기본 JSON | POSIX 공식 네이티브 레이아웃에 한해 동의 후 `claude update`. 그 외 수동. |
| `pi` | `pi --version` | 공급자별 인증에 공통 상태 명령을 가정하지 않는다. 수동. |
| `agy` | `agy --version` | 비대화형 로컬 인증 상태 명령을 가정하지 않는다. 수동. |
| `openrouter` | API 백엔드. 로컬 CLI·버전·인증 점검은 미지원. `openRouterConfigured`로 이미 확보한 키 존재 여부만 전달할 수 있다. | 수동. 이 모듈은 키 저장소나 자격증명 파일을 읽거나 변경하지 않는다. |

명령 참고: [Codex CLI 명령 참조](https://developers.openai.com/codex/cli/reference), [Claude Code CLI 명령 참조](https://code.claude.com/docs/en/cli-reference), [Claude Code 설치](https://code.claude.com/docs/en/setup).

- `auth.state: 'reported-present'`는 CLI가 **로컬 인증이 구성되어 있다고 보고**한 것이다. 유효한 원격 세션, 구독, 토큰 갱신 가능성, 모델 실행 성공을 입증하지 않는다. 종료 코드와 정해진 형태의 응답이 맞아야 `signed-out`으로 분류한다. `expired`와 `invalid`도 명시적 메시지가 있는 경우에만 표시한다. 버전만 확인됐거나 형식을 모르면 로그인 성공으로 처리하지 않는다.
- 설치, 버전, 인증은 각각 별도 상태다. `unsupported`는 지원하지 않는 확인 방식, `unknown`은 신뢰할 판정 근거 부족, `not-checked`는 해당 명령을 실행하지 않았음을 뜻한다. `timeout`, `temporary-failure`, `launch-failed`, `command-failed`, `output-limit`는 구분된다. `retries`는 일시 장애·무응답·실행 오류와 (재탐색 시) 미설치 결과만 다시 확인하며, 인증 실패나 업데이트를 자동 재시도하지 않는다.
- `update.requirement: 'required'`는 실패한 버전/인증 명령에서 제품을 명시한 제한적인 차단 문구가 관측된 경우다. 이 문구는 안정적인 벤더 데이터 계약이 아니며, 관측하지 못하면 `unknown`이지 `not-required`가 아니다. 단순 최신 버전 알림과 별개다. `lookupLatest` 결과는 `required`를 바꾸지 않는다.
- 경로 우선순위는 기존 CLI의 `searchPath()`를 참고하되 상대 경로와 신뢰 목록 밖의 후보는 사용하지 않는다. 첫 후보가 신뢰되지 않으면 뒤의 다른 설치로 조용히 바꾸지 않는다. `pins`는 로컬 운영자가 지정한 절대 경로이며, 비표준 설치에 쓸 수 있다. Windows에서는 `.exe`만 실행한다. `.cmd`·`.bat` 등은 실행하지 않고 `unsupported-wrapper`로 보고한다. 래퍼 전용 설치는 운영자가 공식 네이티브 실행 파일을 확인하여 지정하거나 수동으로 점검한다.
- 실행 시 셸 없이 고정 인자·닫힌 stdin·명령마다 새 임시 cwd·stdout/stderr 합계 16 KiB 상한을 사용한다. 시간 초과나 출력 초과 시 POSIX 프로세스 그룹 또는 Windows의 절대 시스템 경로 `taskkill /T /F`로 정리한다. 이미 프로세스 그룹/트리에서 분리된 자식이나 Windows에서 부모가 먼저 종료된 트리까지 정리하는 작업 격리기(Job Object)는 아니다. 신뢰한 로컬 프로그램에만 이 실행기를 사용한다. 기본 점검은 Claude의 자동 업데이트/비필수 트래픽 비활성화 환경을 전달하고, 별도의 원격 조회나 AI·설치 명령을 호출하지 않는다. CLI 프로세스 자체를 네트워크 샌드박스에 가두지는 않는다.

## 동의와 복구

`update(backend, approval)`, `lookupLatest(backend, approval)`, `validateRemoteAuth(backend, approval)`, `testAi(backend, approval)`는 기본 비활성이다. 호출자는 **대상 기기**의 정책을 평가한 `allowed: true`와 해당 `backend`·`action`에 대한 일회성 동의(`confirmed: true`)를 함께 넘긴다. `action`은 각각 `update`, `remote-version`, `remote-auth`, `ai-test`로 서로 대체할 수 없다. UI/RPC 입력을 그대로 승인 객체나 `pins`, `locate`, `execute`, `optIn`에 전달하지 않는다.

- `update`는 경로를 다시 탐색하고 `~/.local/bin/claude`가 `~/.local/share/claude/versions/<버전>`을 가리키는 POSIX 네이티브 설치인 경우에만 1회 실행한다. 종료 코드가 0인 `completed`는 업데이트 또는 장애 복구가 완료됐다는 증명이 아니다. 필요한 경우 별도로 재점검한다. 업데이트 전후 작업 직렬화는 운영 연동의 책임이다. 그 외는 `manual`(`no-supported-updater` 또는 `unverified-installation`)이며, 원래 설치 관리자로 업데이트하도록 안내한다. 로그아웃·재로그인·자격증명 변경·강제 재설치·권한 상승은 자동화하지 않는다. `signed-out`/`expired`/`invalid`는 해당 기기에서 공식 CLI의 로그인 안내로 연결한다.
- `optIn` 콜백이 없으면 승인하더라도 원격/AI 조회를 실행하지 않고 `unsupported`를 반환한다. 연동하는 경우 서비스 및 모델 선택, 자격증명 처리, 타임아웃·취소, 외부 요청(특히 `ai-test` 과금 가능성)의 고지 및 정책 적용은 콜백이 소유한다. 이 모듈은 선택된 숫자 버전 또는 허용된 상태값 외의 원문/오류를 반환하지 않는다.
- 테스트는 `locate`/`execute`(타입 `LocateCli`/`ProbeExecutor`)로 경로·고정 인자·시간/출력 상한·응답을 주입한다. `ProbeRun` 원문은 실행기와 파서 사이에서만 쓰는 내부 데이터다. `node --test test/cli-health-probes.test.ts`는 로컬 Node 모의 프로세스만 실행한다.
