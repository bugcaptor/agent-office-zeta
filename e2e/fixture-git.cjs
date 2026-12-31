// Slow real Git worktree adds enough to detect overlapping creation calls on the same fixture repo.
const { spawnSync } = require('node:child_process');
const { appendFileSync, mkdirSync, rmdirSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

async function main() {
  const { AOZ_FIXTURE_GIT: git, AOZ_FIXTURE_GATES: gates } = process.env;
  const lock = join(gates, 'git-add-active'), log = join(gates, 'git-adds');
  try { mkdirSync(lock); }
  catch (error) {
    if (error.code === 'EEXIST') appendFileSync(log, 'overlap\n');
    throw error;
  }
  try {
    appendFileSync(log, 'add\n');
    await sleep(700);
    const result = spawnSync(git, process.argv.slice(2), { stdio: 'inherit', timeout: 8000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally { rmdirSync(lock); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
