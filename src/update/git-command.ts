import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { npmScript as besideNode } from './systemd.ts';

// A transport/installer may start helpers. Its small IPC guardian survives an abrupt
// parent exit just long enough to terminate the whole process group, even on macOS.
const [, , program, ...args] = process.argv;
if (!process.connected || (program !== 'git' && program !== 'npm')) process.exit(1);
const windows = process.platform === 'win32';
/** npm is a batch file on Windows and would need a shell. Run the script it wraps. */
function npmScript(): string {
  const dirs = [...(process.env.PATH ?? '').split(delimiter).filter((d) => d && existsSync(join(d, 'npm.cmd'))), dirname(process.execPath)];
  const found = dirs.map((d) => join(d, 'node_modules', 'npm', 'bin', 'npm-cli.js')).find((f) => existsSync(f));
  if (!found) process.exit(1);
  return found;
}
const script = program !== 'npm' ? null : windows ? npmScript() : besideNode();
const [file, given] = script ? [process.execPath, [script, ...args]] : [program, args];
// Windows has no process groups, and a detached program would open a console window for each of its own helpers.
const child = spawn(file, given, { detached: !windows, stdio: 'inherit', windowsHide: true });
const stop = (): void => {
  if (!child.pid) return;
  if (windows) { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); child.kill(); return; }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
};
process.on('disconnect', stop);
process.on('SIGTERM', stop);
if (!process.connected) stop();
child.once('error', () => process.exit(1));
child.once('exit', (code) => process.exit(code ?? 1));
