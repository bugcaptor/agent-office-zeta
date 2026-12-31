import { execFileSync } from 'node:child_process';
import { renameSync, rmSync, type Stats } from 'node:fs';
import { join } from 'node:path';

export const WINDOWS = process.platform === 'win32';

/** The current user's, without the given POSIX permission bits. Node reports neither owner nor
 * mode on Windows; the paths that matter are checked by their access lists (windowsPrivate). */
export const owned = (s: Stats, forbidden: number): boolean => WINDOWS || (s.uid === process.getuid?.() && (s.mode & forbidden) === 0);

const nap = new Int32Array(new SharedArrayBuffer(4));
/** Windows refuses to open or replace a file while another process (a reader, a virus scanner) has it open. */
export function patient<T>(fn: () => T): T {
  for (let n = 0; ; n++) {
    try { return fn(); }
    catch (e) {
      if (!WINDOWS || n >= 100 || !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      Atomics.wait(nap, 0, 0, 50);
    }
  }
}
export const rename = (from: string, to: string): void => patient(() => renameSync(from, to));
export const removeTree = (path: string): void => patient(() => rmSync(path, { recursive: true, force: true }));

// Rights that let someone change the contents, the access list or the owner.
const ACL = `$ErrorActionPreference='Stop'
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$own=@($me,'S-1-5-18','S-1-5-32-544')
$in=$env:AOZ_ACL|ConvertFrom-Json
foreach($p in $in.lock){
  $a=New-Object Security.AccessControl.DirectorySecurity
  $a.SetAccessRuleProtection($true,$false)
  foreach($s in $own){$a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $s),'FullControl','ContainerInherit,ObjectInherit','None','Allow')))}
  [IO.Directory]::SetAccessControl($p,$a)
}
foreach($p in $in.check){
  $a=[IO.Directory]::GetAccessControl($p)
  if($own -notcontains $a.GetOwner([Security.Principal.SecurityIdentifier]).Value){exit 3}
  foreach($r in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
    if($r.AccessControlType -eq 'Allow' -and ($own+@('S-1-3-0','S-1-3-4')) -notcontains $r.IdentityReference.Value -and ([int]$r.FileSystemRights -band 0x500D0156)){exit 3}
  }
}`;
/** Refuse directories that another account may write to. `lock` first closes a directory we just created to everyone else. */
export function windowsPrivate(check: string[], lock: string[] = []): void {
  if (!WINDOWS) return;
  try {
    execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', ACL],
      { env: { ...process.env, AOZ_ACL: JSON.stringify({ check, lock }) }, stdio: 'ignore', windowsHide: true, timeout: 20_000 });
  } catch (e) {
    throw new Error((e as { status?: number }).status === 3 ? `다른 Windows 계정이 쓸 수 있는 폴더입니다. 폴더의 보안 설정을 확인하세요: ${check.join(', ')}` : 'Windows 폴더의 접근 권한을 확인하지 못했습니다');
  }
}
