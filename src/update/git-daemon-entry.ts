import { pathToFileURL } from 'node:url';
import { holdDaemonLease } from './git-runtime.ts';

// This file belongs to the fixed supervisor, not the trial release.
const entry = process.argv[2];
if (!entry) throw new Error('실행할 Git 데몬 파일이 없습니다');
await holdDaemonLease(Number(process.env.AOZ_UPDATE_LEASE_PORT));
process.argv.splice(1, 1);
await import(pathToFileURL(entry).href);
