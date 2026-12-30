import { spawn } from 'node:child_process';

// A transport/installer may start helpers. Its small IPC guardian survives an abrupt
// supervisor exit just long enough to terminate the whole process group, even on macOS.
const [, , program, ...args] = process.argv;
if (!process.connected || (program !== 'git' && program !== 'npm')) process.exit(1);
const child = spawn(program, args, { detached: true, stdio: 'inherit' });
const stop = (): void => {
  if (!child.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
};
process.on('disconnect', stop);
process.on('SIGTERM', stop);
if (!process.connected) stop();
child.once('error', () => process.exit(1));
child.once('exit', (code) => process.exit(code ?? 1));
