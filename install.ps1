# Windows 설치. 다시 실행하면 의존성과 서비스를 새로 맞춘다. 받은 인자는 aoz install에 넘긴다.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Fail($message) { Write-Host $message -ForegroundColor Red; exit 1 }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Fail 'Node.js 22.18 이상이 필요합니다. https://nodejs.org/ko/download 에서 설치하고 터미널을 새로 연 뒤 다시 실행하세요.'
}
$version = (& node --version).TrimStart('v')
if ([version]($version -split '-')[0] -lt [version]'22.18.0') {
  Fail "Node.js 22.18 이상이 필요합니다. 지금은 $version 입니다. https://nodejs.org/ko/download 에서 새 버전을 설치한 뒤 다시 실행하세요."
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { Fail 'npm이 없습니다. Node.js와 함께 설치한 뒤 다시 실행하세요.' }

Write-Host '필요한 패키지를 설치합니다.'
& npm.cmd ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error
if ($LASTEXITCODE -ne 0) { Fail '패키지를 설치하지 못했습니다.' }
& npm.cmd link --omit=dev --no-audit --no-fund --loglevel=silent | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "aoz 명령은 등록하지 못했습니다. 대신 node `"$PSScriptRoot\bin\aoz.mjs`" 로 쓰세요." }
# npm link가 bin/aoz.mjs의 줄바꿈을 바꾸면 git이 고친 파일로 보고 다음 pull을 막는다. 내용이 같으면 add는 그 표시만 지운다.
if ((Test-Path .git) -and (Get-Command git -ErrorAction SilentlyContinue)) { & git -c core.safecrlf=false add -- bin/aoz.mjs }
& node bin/aoz.mjs install @args
exit $LASTEXITCODE
