import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { WebSocket } from 'ws';
import type { Workspace } from '../src/cli/workspace.ts';
import { eventually, fixture, pretend } from './fixture.ts';

export const PATH = '/srv/repo', REPO = `${PATH}/.git`;
export const place = (path = PATH, n = 1): Workspace => ({ folderPath: path, folderId: `7:${n}1`, checkout: path, gitDir: `${path}/.git`, repo: `${path}/.git`, repoId: `7:${n}2` });
export const HEAD = (c: string) => c.repeat(40);

interface Call { n: number; method: string; params: any }
/** 정해 준 답을 하는 기기와 실제 허브. 통합을 기다리는 쪽의 판단만 본다. */
export async function bench(t: TestContext, more: object = {}) {
  const f = fixture(t), hub = await f.daemon('hub'), starts: Call['params'][] = [], merges: Call['params'][] = [];
  await hub.api('POST', '/setup', { done: true });
  let ws: WebSocket, merge: (p: any, n: number) => object | null = (p) => ({ value: { key: p.worktree.key, repo: p.worktree.repo, status: 'integrated', head: HEAD('f'), baseBranch: 'main' } });
  const inspect: { value: object } = { value: { repo: REPO, workspace: place() } };
  const connect = async () => {
    ws = await pretend(t, hub, 'sim', { workspaceLeases: 1, worktrees: true, worktreeParallel: 1, isolation: 1, claudeFolderPermissions: true, backends: [{ id: 'claude', label: 'Claude Code', kind: 'cli', ready: true, detail: null }],
      folders: [{ id: 'f', name: 'repo', path: PATH, access: 'work' }, { id: 'g', name: 'other', path: '/srv/other', access: 'work' }], ...more }, ({ method, params, n }: Call) => {
      if (method === 'run.start') starts.push(params);
      if (method === 'worktree.integrate') { merges.push(params); return merge(params, n); }
      return { value: method === 'workspace.inspect' ? { workspace: params.folderId === 'f' ? place() : place('/srv/other', 2) } : method === 'worktree.inspect' ? inspect.value : method === 'limits.get' ? { backend: params.backend, at: Date.now(), now: Date.now(), windows: [] } : {} };
    });
    await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === 'sim' && d.online), '기기 연결');
  };
  await connect();
  const open = async (name: string) => (await hub.api('POST', '/projects', { name, backend: 'claude', folders: [{ device_id: 'sim', folder_id: 'f', label: 'repo' }, { device_id: 'sim', folder_id: 'g', label: 'other' }] })).id as string;
  // Worktree를 켠 프로젝트는 원본에서 고치지 않는다. 원본 작업은 같은 폴더를 쓰는, 끈 프로젝트에서 한다.
  const pid = await open('sim'), plain = await open('plain');
  await hub.api('PUT', `/projects/${pid}/worktree`, { enabled: true, max: 4 });
  const show = async (id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
  const until = (id: number, check: (x: any) => unknown, label: string) => eventually(async () => { const x = await show(id); if (!check(x)) throw new Error(JSON.stringify(x)); return x; }, label);
  const create = async (project: string, title: string, o: object): Promise<number> => (await hub.api('POST', `/projects/${project}/tasks`, { folder: 'repo', title, instructions: title, ...o })).id;
  const add = (title: string, o: object = {}) => create(plain, title, o);
  const tree = (title: string, path = title, o: object = {}) => create(pid, title, { paths: [path], ...o });
  const running = (id: number, label = '실행') => until(id, (x) => x.status === 'running', label);
  const spec = async (id: number) => (await eventually(() => starts.findLast((s) => s.delivery.owner === String(id)), `작업 ${id}의 시작`));
  const seqs = new Map<string, number>();
  const emit = (runId: string, event: object) => { const seq = (seqs.get(runId) ?? 0) + 1; seqs.set(runId, seq); ws.send(JSON.stringify({ t: 'event', runId, seq, event })); };
  const end = async (id: number, head?: string, status = 'success') => {
    const s = await spec(id);
    if (head) emit(s.runId, { t: 'worktree', worktree: { key: s.worktree.key, repo: REPO, status: 'ready', branch: `aoz/${s.worktree.key}`, baseBranch: 'main', base: HEAD('0'), head, changedPaths: s.worktree.paths } });
    emit(s.runId, { t: 'end', ok: true, text: `보고\n\n\`\`\`aoz\n${JSON.stringify({ do: 'task.result', status })}\n\`\`\`` });
    return until(id, (x) => x.status !== 'running', '실행이 끝남');
  };
  /** 턴만 끝낸다. 기본은 결과를 정하지 않고 데몬 명령의 답을 기다린다. */
  const turn = async (id: number, action: object = { do: 'aoz', run: 'task queue' }) => emit((await spec(id)).runId, { t: 'end', ok: true, text: `\`\`\`aoz\n${JSON.stringify(action)}\n\`\`\`` });
  /** 커밋을 마쳐 통합할 수 있는 Worktree 작업 */
  const ready = async (title: string, head: string) => { const id = await tree(title); await running(id); assert.equal((await end(id, head)).goal.outcome, 'integration'); return id; };
  const approve = (id: number, head?: string, expected = 200) => hub.api('POST', `/tasks/${id}/integrate`, { head }, expected);
  return { f, hub, pid, starts, merges, inspect, connect, drop: () => ws.terminate(), reply: (n: number, m: object) => ws.send(JSON.stringify({ t: 'result', n, ...m })),
    onMerge: (fn: typeof merge) => { merge = fn; }, show, until, add, tree, running, spec, emit, end, turn, ready, approve,
    runs: (id: number) => starts.filter((s) => s.delivery.owner === String(id)).length, told: async () => (await hub.api('GET', `/projects/${pid}/messages`)).filter((m: any) => m.meta.kind === 'task').map((m: any) => m.body as string) };
}
