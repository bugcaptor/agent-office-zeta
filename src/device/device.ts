import { access } from 'node:fs/promises';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, platform } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { EFFORTS } from '../../web/backends.js';
import { ADAPTERS } from '../cli/adapters.ts';
import { SKILL_ID, SKILL_QUERY_LIMIT } from '../cli/skills.ts';
import { track } from '../cli/orphans.ts';
import { READ_ONLY_PROTOCOL, validateReadOnlyRun } from '../cli/read-only.ts';
import { capture, childEnv, eachLine, kill, launch, usesCmdLauncher, which } from '../cli/process.ts';
import { API_IDS, CLI_IDS, effectiveAccess, isAccess, isApi, isClaudeFullPermissionMode, type Access, type BackendId, type ClaudeFullPermissionMode, type RunEvent, type RunSpec, type WorkModel, type WorktreeResult, type WorktreeSpec } from '../cli/types.ts';
import { listImageModels, listWorkModels, runApi, runImageApi } from '../api/openrouter.ts';
import { secretSource, setSecret } from '../api/secrets.ts';
import { LoadMeter } from './load.ts';
import { piSkillRun } from './pi-skill-run.ts';
import { listPiSkills, skillUnavailable, verifyPiSkill } from './skills.ts';
import { checkScopedEdit, DeviceWorktrees, inspectWorkspace, validateWorktreeSpec, worktreeRepo, type WorktreeCheckout } from './worktree.ts';
import { sameWorkspace } from '../cli/workspace.ts';
import { codexRpc, LimitsCache } from '../usage/limits.ts';
import { clip, dataDir, errorText, HttpError, id, imageType, log, machineName, VERSION, writeAtomic } from '../util.ts';
import { publicUpdate, type DaemonUpdates, type UpdateView } from '../update/daemon.ts';

interface FolderPermissions { access?: Access; claudePermissionMode?: ClaudeFullPermissionMode }
export interface Folder extends FolderPermissions { id: string; name: string; path: string; access: Access }
/** detail: CLI는 버전, API는 키를 어디서 읽었는지 */
export interface BackendInfo { id: BackendId; label: string; kind: 'cli' | 'api'; ready: boolean; detail: string | null; image?: true }
/** root: 데몬을 받은 폴더. 0.1.0은 보내지 않는다 */
export interface DeviceInfo { id: string; name: string; platform: string; version: string; root?: string; backends: BackendInfo[]; folders: Folder[]; claudeFolderPermissions?: true; worktrees?: true; workspaceLeases?: 1; readOnlyTasks?: typeof READ_ONLY_PROTOCOL; skillCatalog?: 1; update?: UpdateView;
  /** 업데이트하려고 새 일을 받지 않는 중. 허브는 알아들었다고 같은 값으로 답한다 */
  holding?: number }

const ROOT = resolve(import.meta.dirname, '../..');
type Sink = (runId: string, seq: number, event: RunEvent) => void;
interface Run { abort: AbortController; events: RunEvent[]; stopped: boolean; ended: boolean; endedAt?: number }

/** 이 컴퓨터에서 CLI를 실행하고 폴더 목록을 관리한다. 허브가 이 컴퓨터든 다른 컴퓨터든 같다. */
export class Device {
  readonly limits = new LimitsCache();
  updates?: DaemonUpdates;
  private meter = new LoadMeter();
  private identity: { id: string; name: string };
  private identitySaved: boolean;
  private folders: Folder[];
  /** 최근 등록한 경로. 등록을 풀어도 남아 다시 고를 수 있다. */
  private recent: string[];
  private backends: BackendInfo[] = [];
  private runs = new Map<string, Run>();
  private worktrees = new DeviceWorktrees(dataDir);
  private integrations = new Map<string, { folder: string; head: string; result: Promise<WorktreeResult> }>();
  private models = new Map<BackendId, { at: number; list: WorkModel[] }>();
  private piWindows = new Map<string, number>();
  onEvent: Sink = () => {};
  onChange: () => void = () => {};

  constructor(held = false) {
    const file = join(dataDir(), 'device.json');
    let saved: any = {};
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 처음 실행 */ }
    this.identity = { id: saved.id ?? id('dev'), name: saved.name ?? machineName() };
    this.folders = (saved.folders ?? []).map(({ claudePermissionMode, ...f }: Folder) => {
      const access = effectiveAccess(f.access);
      return { ...f, access, ...(access === 'full' && isClaudeFullPermissionMode(claudePermissionMode) ? { claudePermissionMode } : {}) };
    });
    this.recent = saved.recent ?? this.folders.map((f) => f.path).reverse();
    this.identitySaved = !!saved.id;
    if (!held) this.ensureIdentity();
  }

  ensureIdentity(): void { if (!this.identitySaved) this.save(); }

  private save(): void {
    writeAtomic(join(dataDir(), 'device.json'), JSON.stringify({ ...this.identity, folders: this.folders, recent: this.recent }, null, 2));
    this.identitySaved = true;
  }

  get id(): string { return this.identity.id; }

  info(): DeviceInfo {
    return { ...this.identity, platform: platform(), version: VERSION, root: ROOT, backends: this.backends, folders: this.folders, claudeFolderPermissions: true, worktrees: true, workspaceLeases: 1, readOnlyTasks: READ_ONLY_PROTOCOL, skillCatalog: 1, update: publicUpdate(this.updates?.currentView) ?? undefined, holding: this.updates?.refusing };
  }

  async detect(): Promise<void> {
    const clis = await Promise.all(CLI_IDS.map(async (cli): Promise<BackendInfo> => {
      const ready = !!which(cli);
      const detail = ready ? await capture(cli, ['--version'], { timeout: 10_000 }).then((r) => /\d+\.\d+[\w.-]*/.exec(r.out + r.err)?.[0] ?? null, () => null) : null;
      let image = false;
      if (detail && cli === 'codex') image = await capture(cli, ['features', 'list'], { timeout: 5_000 })
        .then(({ code, out }) => code === 0 && /^image_generation[ \t]+[^\r\n]+[ \t]+true[ \t]*\r?$/m.test(out), () => false);
      // Antigravity does not expose a local image-tool capability probe. Enable only on configured devices.
      if (detail && cli === 'agy') image = process.env.AOZ_AGY_IMAGE_GENERATION === '1';
      return { id: cli, label: ADAPTERS[cli].label, kind: 'cli', ready, detail, ...(image ? { image: true } : {}) };
    }));
    const apis = API_IDS.map((api): BackendInfo => {
      const detail = secretSource(api);
      return { id: api, label: 'OpenRouter API', kind: 'api', ready: !!detail, detail, ...(detail ? { image: true } : {}) };
    });
    this.backends = [...clis, ...apis];
    this.models.clear();
    this.onChange();
  }

  // ── 허브가 부르는 요청. 원격이면 WebSocket을 거쳐 온다.
  async call(method: string, p: any): Promise<unknown> {
    switch (method) {
      case 'update.check': return this.updates?.request({ action: 'check' }); // fixed, read-only remote capability; never forwards inputs
      // The hub vouches that its person asked. The source and branch were fixed on this device; the hub can only name the commit it expects.
      case 'update.once':
        if (!this.updates?.once) throw new HttpError(409, '이 기기에 일회성 업데이트 시작 경로가 설정되지 않았습니다');
        return { ...await this.updates.once.schedule(p?.sha), detail: null };
      case 'run.start':
        if (p?.readOnly !== undefined && p.readOnly !== false) throw new HttpError(400, '읽기 전용 실행에는 run.startReadOnly가 필요합니다');
        if (p?.scopedEdit !== undefined) throw new HttpError(400, '범위 제한 실행에는 run.startScopedEdit가 필요합니다');
        return this.start(p);
      case 'run.startReadOnly':
        if (p?.readOnly !== true || p.scopedEdit !== undefined || p.workspace !== undefined) throw new HttpError(400, '읽기 전용 실행 사양이 올바르지 않습니다');
        return this.start(p);
      case 'run.startScopedEdit': {
        if (!p?.scopedEdit?.workspace || p.mode !== 'work' || p.backend !== 'openrouter' || p.readOnly !== undefined || p.worktree !== undefined || p.workspace !== undefined || p.skill !== undefined)
          throw new HttpError(400, '범위 제한 실행 사양이 올바르지 않습니다');
        return this.start(p);
      }
      case 'workspace.inspect': {
        const f = this.folder(p.folderId), workspace = await inspectWorkspace(f.path);
        if (f.access !== 'work' || p.paths === undefined) return { workspace };
        try { return { workspace, fileIds: await checkScopedEdit(workspace, p.paths) }; }
        catch { return { workspace }; }
      }
      case 'run.stop': return this.stop(p.runId);
      case 'run.ack': return this.ack(p.runId);
      case 'worktree.inspect': {
        const f = this.folder(p.folderId);
        return this.worktrees.inspect(f.path, effectiveAccess(f.access) !== 'read');
      }
      case 'worktree.integrate': return this.integrateWorktree(p);
      case 'folders.add': return this.addFolder(p);
      case 'folders.update': return this.updateFolder(p);
      case 'folders.remove': return this.removeFolder(p.id);
      case 'dirs.list': return p.start ? this.startDirs() : this.listDirs(p.path, !!p.hidden);
      case 'limits.get': return { ...(await this.limits.get(backendId(p.backend), !!p.force)), now: Date.now() }; // 허브가 값의 나이를 알 수 있게 이 기기의 시각을 붙인다
      case 'skills.list': return this.skills(p);
      case 'load.get': return this.meter.get();
      case 'models.list': return p.efforts === true ? this.workModels(backendId(p.backend)) : this.listModels(backendId(p.backend));
      case 'image.models': return listImageModels();
      case 'secrets.set': setSecret(backendId(p.backend), String(p.key ?? '').trim()); await this.detect(); return this.info();
      case 'device.rename': this.identity.name = clip(String(p.name).trim(), 60, '') || machineName(); this.save(); this.onChange(); return this.info();
      case 'device.refresh': await this.detect(); return this.info();
      default: throw new HttpError(400, `모르는 요청: ${method}`);
    }
  }

  private skillTarget(folderId: string): string { return JSON.stringify([this.id, folderId]); }

  private skills(p: { folderId?: string; backend?: unknown; query?: unknown; offset?: unknown }) {
    const folder = this.folder(p?.folderId), backend = backendId(p.backend), query = p.query ?? '', offset = p.offset ?? 0;
    if (typeof query !== 'string' || query.length > SKILL_QUERY_LIMIT || typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 1000)
      throw new HttpError(400, '스킬 조회 인자가 올바르지 않습니다');
    if (effectiveAccess(folder.access) === 'read') return { status: 'permission-required' };
    if (backend !== 'pi') return { status: 'unsupported' };
    // A filesystem presence check only, with the same PATH as a worker. Never launch a CLI here.
    if (!which('pi')) return { status: 'not-installed' };
    return listPiSkills(this.skillTarget(folder.id), folder.path, query, offset);
  }

  private integrateWorktree(p: { folderId: string; worktree: WorktreeSpec; head: string }): Promise<WorktreeResult> {
    validateWorktreeSpec(p.worktree);
    const key = p.worktree.key, active = this.integrations.get(key);
    // A lost RPC reply is not cancellation. A repeated approval joins the in-flight operation.
    if (active) {
      if (active.folder !== p.folderId || active.head !== p.head) throw new HttpError(409, 'Different integration already in progress');
      return active.result;
    }
    const f = this.folder(p.folderId);
    const authorize = () => {
      if (effectiveAccess(this.folder(f.id).access) === 'read') throw new HttpError(403, 'Read-only folders cannot integrate worktrees');
    };
    authorize();
    const result = this.worktrees.integrate(f.id, f.path, p.worktree, p.head, authorize).finally(() => this.integrations.delete(key));
    this.integrations.set(key, { folder: f.id, head: p.head, result });
    return result;
  }

  addFolder(p: FolderPermissions & { path: string; name?: string }): Folder {
    const access = folderAccess(p.access) ?? 'work', claudePermissionMode = fullMode(p.claudePermissionMode, access), path = this.realDir(p.path);
    if (this.folders.some((f) => f.path === path)) throw new HttpError(409, '이미 등록된 폴더입니다');
    const folder: Folder = { id: id('dir'), path, name: clip((p.name || basename(path) || path).trim(), 60, ''), access,
      ...(claudePermissionMode === undefined ? {} : { claudePermissionMode }) };
    this.folders.push(folder);
    this.recent = [path, ...this.recent.filter((r) => r !== path)].slice(0, 8);
    this.save(); this.onChange();
    return folder;
  }

  updateFolder(p: FolderPermissions & { id: string; name?: string }): Folder {
    const f = this.folder(p.id), access = folderAccess(p.access) ?? f.access;
    const claudePermissionMode = fullMode(p.claudePermissionMode, access) ?? f.claudePermissionMode;
    if (p.name?.trim()) f.name = clip(p.name.trim(), 60, '');
    f.access = access;
    if (access === 'full' && claudePermissionMode !== undefined) f.claudePermissionMode = claudePermissionMode;
    else delete f.claudePermissionMode; // 낮춘 권한을 나중에 올려도 이전 bypass 선택을 복원하지 않는다.
    this.save(); this.onChange();
    return f;
  }

  removeFolder(fid: string): null {
    this.folders = this.folders.filter((f) => f.id !== fid);
    this.save(); this.onChange();
    return null;
  }

  private folder(fid: string | undefined): Folder {
    const f = this.folders.find((x) => x.id === fid);
    if (!f) throw new HttpError(404, '이 기기에 등록되지 않은 폴더입니다');
    return f;
  }

  private realDir(path: string): string {
    const full = path?.startsWith('~') ? join(homedir(), path.slice(1)) : path;
    if (!full || !isAbsolute(full)) throw new HttpError(400, '절대 경로를 입력하세요');
    try {
      const real = realpathSync(resolve(full));
      if (statSync(real).isDirectory()) return real;
    } catch { /* 아래에서 알린다 */ }
    throw new HttpError(400, `폴더를 찾을 수 없습니다: ${path}`);
  }

  /** 폴더 고르기를 여는 자리. 마지막에 등록한 폴더의 옆에서 시작한다. */
  private async startDirs(): Promise<unknown> {
    const recent = this.recent.filter(isDir), near = recent.length ? dirname(recent[0]) : homedir();
    // 끊긴 네트워크 드라이브는 오래 답하지 않는다.
    const there = (d: string): Promise<boolean> => Promise.race([access(d).then(() => true, () => false), new Promise<boolean>((r) => setTimeout(r, 700, false).unref())]);
    const drives = platform() === 'win32' ? [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `${c}:\\`) : [];
    const up = await Promise.all(drives.map(there));
    let at: ReturnType<Device['listDirs']>;
    try { at = this.listDirs(near, true); } catch { at = this.listDirs(homedir(), true); }
    return { ...at, recent, roots: drives.filter((_, i) => up[i]) };
  }

  listDirs(path?: string, hidden = false): { path: string; parent: string | null; dirs: string[] } {
    const at = this.realDir(path || homedir());
    let dirs: string[] = [];
    try {
      dirs = readdirSync(at, { withFileTypes: true })
        .filter((d) => (hidden || !d.name.startsWith('.')) && (d.isDirectory() || (d.isSymbolicLink() && isDir(join(at, d.name))))).map((d) => d.name).sort((a, b) => a.localeCompare(b));
    } catch (e) { throw new HttpError(403, `폴더를 읽을 수 없습니다: ${errorText(e)}`); }
    return { path: at, parent: at === parse(at).root ? null : dirname(at), dirs };
  }

  async listModels(cli: BackendId): Promise<string[]> { return (await this.workModels(cli)).map((m) => m.id); }

  private async workModels(cli: BackendId): Promise<WorkModel[]> {
    const old = this.models.get(cli);
    if (old && Date.now() - old.at < 3_600_000) return old.list;
    let list: WorkModel[];
    const model = (id: string, efforts: string[] = []): WorkModel => ({ id, efforts: EFFORTS[cli].filter((e) => efforts.includes(e)) });
    // 목록이 별칭/지원 여부만 알려 주면 확실한 값만 제공한다. 모르면 CLI 기본 effort를 쓴다.
    if (cli === 'claude') list = ['fable', 'opus', 'sonnet', 'haiku'].map((id) => model(id, id === 'opus' || id === 'sonnet' ? ['low', 'medium', 'high'] : []));
    else if (cli === 'codex') list = ((await codexRpc('model/list')).data ?? []).map((m: any) => model(m.id, Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map((e: any) => e?.reasoningEffort) : []));
    else if (cli === 'agy') list = (await capture('agy', ['models'])).out.split('\n').map((l) => l.split('\t')).filter((c) => c.length > 1).map((c) => model(c[0].trim()));
    else if (cli === 'openrouter') list = await listWorkModels();
    else {
      const rows = (await capture('pi', ['--list-models'])).out.trim().split('\n').map((l) => l.trim().split(/\s+/)), thinking = rows.shift()?.indexOf('thinking') ?? -1;
      const models = rows.filter((c) => c.length > 3);
      list = models.map((c) => model(`${c[0]}/${c[1]}`, /^yes$/i.test(c[thinking]) ? ['off', 'minimal', 'low', 'medium', 'high'] : ['off']));
      this.piWindows = new Map(models.map((c) => [`${c[0]}/${c[1]}`, readSize(c[2])]));
    }
    list = list.filter((m) => typeof m.id === 'string' && !!m.id);
    if (list.length) this.models.set(cli, { at: Date.now(), list });
    return list;
  }

  /** codex는 쓰는 모델을 출력하지 않는다. 비용을 셀 수 있도록 기본 모델을 알아내 지정한다. */
  private async codexModel(mode: RunSpec['mode']): Promise<string | undefined> {
    try {
      if (mode === 'work') { const c = await codexRpc('config/read', { includeLayers: false }); if (c.config?.model) return c.config.model; }
      return ((await codexRpc('model/list')).data ?? []).find((m: any) => m.isDefault)?.id;
    } catch { return undefined; }
  }

  start(spec: RunSpec): null {
    validateReadOnlyRun(spec);
    if (this.runs.has(spec.runId)) return null; // 재접속으로 두 번 온 요청
    if (spec.mode === 'image' && !this.backends.some((b) => b.id === spec.backend && b.image)) throw new HttpError(409, '이 기기에 선택한 이미지 생성 기능이 없습니다');
    const run: Run = { abort: new AbortController(), events: [], stopped: false, ended: false };
    const folder = spec.mode === 'work' ? this.folder(spec.folderId) : null;
    if (spec.skill !== undefined) {
      if (!folder || spec.backend !== 'pi' || typeof spec.skill !== 'string' || !SKILL_ID.test(spec.skill)) throw skillUnavailable();
      if (effectiveAccess(folder.access) === 'read') throw new HttpError(403, '스킬을 지정한 작업에는 work 또는 full 폴더가 필요합니다');
    }
    if (spec.scopedEdit && folder?.access !== 'work') throw new HttpError(403, '범위 제한 실행에는 원래 work 폴더가 필요합니다');
    if (spec.worktree !== undefined) {
      validateWorktreeSpec(spec.worktree);
      if (!folder || effectiveAccess(folder.access) === 'read') throw new HttpError(403, 'Worktrees require a writable work folder');
    }
    this.runs.set(spec.runId, run);
    void this.execute(spec, run, folder);
    return null;
  }

  private emit(runId: string, run: Run, event: RunEvent): void {
    if (run.ended) return;
    if (event.t === 'usage' && event.at === undefined) event = { ...event, at: Date.now() };
    run.events.push(event);
    if (event.t === 'end') { run.ended = true; run.endedAt = Date.now(); }
    this.onEvent(runId, run.events.length, event);
  }

  private end(runId: string, run: Run, event: RunEvent): void { this.emit(runId, run, event); }

  private async execute(spec: RunSpec, run: Run, folder: Folder | null): Promise<void> {
    const worktree = spec.worktree, initialFolder = folder;
    let release: (() => void) | undefined, checkout: WorktreeCheckout | undefined, result: WorktreeResult | undefined;
    let end: Extract<RunEvent, { t: 'end' }>;
    try {
      if (folder) {
        if (worktree) {
          const repo = await worktreeRepo(folder.path);
          if (repo !== worktree.repo) throw new Error('The registered Git repository has changed');
          release = this.worktrees.claim({ kind: 'worktree', path: folder.path, repo, key: worktree.key });
          const folderId = folder.id;
          const authorize = () => {
            if (run.stopped) throw new Error('중단됨');
            const current = this.folder(folderId);
            if (current.path !== initialFolder?.path || effectiveAccess(current.access) === 'read') throw new Error('Worktree folder authorization changed');
            return current;
          };
          authorize();
          checkout = await this.worktrees.open(folderId, folder.path, worktree, authorize);
          this.emit(spec.runId, run, { t: 'worktree', worktree: checkout.running });
          folder = { ...authorize(), path: checkout.path };
          if (!checkout.resumed && spec.session) spec = { ...spec, session: undefined };
        } else if (spec.readOnly !== true) {
          // Use fresh physical identity, including for direct runs from older hubs.
          const scoped = spec.scopedEdit, expected = scoped?.workspace ?? spec.workspace;
          const workspace = await inspectWorkspace(folder.path).catch(() => undefined);
          if (expected && (!workspace || !sameWorkspace(workspace, expected))) throw new Error('확인한 작업 폴더나 Git 저장소가 바뀌었습니다');
          if (scoped) {
            const files = await checkScopedEdit(workspace!, scoped.paths);
            if (files.length !== scoped.fileIds?.length || files.some((file, i) => file !== scoped.fileIds[i])) throw new Error('확인한 수정 파일이 바뀌었습니다');
          }
          const registered = this.folder(folder.id);
          if (registered.path !== folder.path || (scoped && registered.access !== 'work')) throw new Error('작업 폴더·권한이 바뀌었습니다');
          folder = registered;
          if (run.stopped) throw new Error('중단됨');
          release = this.worktrees.claim({ kind: 'direct', path: folder.path, workspace, scopedEdit: scoped });
        }
      }
      if (run.stopped) throw new Error('중단됨');
      if (checkout) spec = { ...spec, prompt: `This execution has its own disposable verification directory OUTSIDE the task checkout: ${JSON.stringify(checkout.scratch)}. Use it for authorized tests and generated files. The device removes it only if empty; never put user data there.\n\n${spec.prompt}` };
      end = await this.executeBackend(spec, run, folder);
      if (checkout) {
        if (end.ok && !run.stopped) {
          try { result = await checkout.finish(() => {
            if (run.stopped) throw new Error('중단됨');
            const current = this.folder(spec.folderId);
            if (current.path !== initialFolder?.path || effectiveAccess(current.access) === 'read') throw new Error('Worktree folder authorization changed');
          }); }
          catch (e) { result = checkout.fail(errorText(e)); }
        } else result = checkout.fail(end.error ?? 'The worker did not finish successfully');
        if (run.stopped) end = { ...end, ok: false, error: '중단됨' };
      }
    } catch (e) {
      const error = errorText(e);
      if (worktree) result = checkout?.fail(error) ?? { key: worktree.key, repo: worktree.repo, status: 'error', reason: error };
      end = { t: 'end', ok: false, text: '', error };
    } finally {
      const retainedScratch = checkout?.releaseScratch();
      if (result && retainedScratch) result = { ...result, retainedScratch };
      release?.();
    }
    if (result) this.emit(spec.runId, run, { t: 'worktree', worktree: result });
    this.end(spec.runId, run, run.stopped ? { ...end, ok: false, error: '중단됨', failure: 'interrupted' } : end);
  }

  private async executeBackend(spec: RunSpec, run: Run, folder: Folder | null): Promise<Extract<RunEvent, { t: 'end' }>> {
    const current = () => {
      if (spec.readOnly && folder) return { ...this.folder(folder.id), access: 'read' as const };
      if (spec.scopedEdit && folder) {
        const registered = this.folder(folder.id);
        if (registered.access !== 'work' || registered.path !== spec.scopedEdit.workspace.folderPath) throw new Error('수정 범위의 등록 폴더·권한이 바뀌었습니다');
        return registered;
      }
      if ((!spec.worktree && !spec.skill) || !folder) return folder;
      const registered = this.folder(folder.id);
      if (effectiveAccess(registered.access) === 'read') throw new Error(spec.worktree ? 'Read-only folders cannot use worktrees' : '스킬을 지정한 작업에는 work 또는 full 폴더가 필요합니다');
      return { ...registered, path: spec.worktree ? folder.path : registered.path };
    };
    if (spec.backend === 'openrouter' && spec.mode === 'image') {
      try {
        await runImageApi(spec.model ?? '', spec.prompt, run.abort.signal, (e) => { if (!run.stopped) this.emit(spec.runId, run, e); });
        return { t: 'end', ok: !run.stopped, text: '', error: run.stopped ? '중단됨' : undefined };
      } catch (e) { return { t: 'end', ok: false, text: '', error: run.stopped ? '중단됨' : errorText(e) }; }
    }
    if (isApi(backendId(spec.backend))) {
      const r = await runApi(spec, current(), run.abort.signal, (e) => this.emit(spec.runId, run, e), spec.scopedEdit ? current : undefined);
      return { t: 'end', ok: !run.stopped && !r.error, text: r.text, terminalText: true, error: run.stopped ? '중단됨' : r.error, failure: r.failure };
    }
    const cli = spec.backend as Exclude<BackendId, 'openrouter'>;
    const adapter = ADAPTERS[cli];
    const file = which(cli);
    if (!file) throw new Error(`이 기기에 ${adapter.label}(${cli})가 설치되어 있지 않습니다`);
    const drawing = spec.mode === 'image';
    if (cli === 'codex' && !spec.model && !drawing) spec = { ...spec, model: await this.codexModel(spec.mode) };
    if (run.stopped) throw new Error('중단됨');
    folder = current();
    if (drawing) {
      // The portrait prompt is sent unchanged, with a CLI-only transport instruction in a separate block.
      const root = join(dataDir(), 'tmp');
      mkdirSync(root, { recursive: true });
      const cwd = mkdtempSync(join(root, 'portrait-'));
      try { return await this.executeCli({ ...spec, system: IMAGE_CONTRACT, session: undefined }, run, null, cli, file, cwd); }
      finally { rmSync(cwd, { recursive: true, force: true }); }
    }
    const cwd = folder?.path ?? join(dataDir(), 'chat', safeName(spec.projectId ?? 'default'));
    if (!folder) mkdirSync(cwd, { recursive: true });
    return this.executeCli(spec, run, folder, cli, file, cwd);
  }

  private async executeCli(spec: RunSpec, run: Run, folder: Folder | null, cli: Exclude<BackendId, 'openrouter'>, file: string, cwd: string): Promise<Extract<RunEvent, { t: 'end' }>> {
    const adapter = ADAPTERS[cli], drawing = spec.mode === 'image', newSession = randomUUID();
    const env = childEnv({ AOZ_RUN: spec.runId }, drawing || !!spec.worktree);
    const verify = spec.skill && folder ? () => {
      const registered = this.folder(folder.id);
      if (effectiveAccess(registered.access) === 'read' || registered.access !== folder.access) throw skillUnavailable();
      return verifyPiSkill(this.skillTarget(folder.id), registered.path, cwd, spec.skill!, env);
    } : undefined;
    verify?.(); // Before starting Pi (and its local extensions), check the actual worktree/cwd.
    let systemFile: string | null = null;
    if (spec.system && !drawing) {
      systemFile = join(dataDir(), 'tmp', `${safeName(spec.runId)}.md`);
      mkdirSync(dirname(systemFile), { recursive: true });
      writeFileSync(systemFile, spec.system, { mode: 0o600 });
    }
    // 기기의 등록값이 권한의 기준이다. 세션을 재개할 때도 그 시점의 값을 새로 적용한다.
    const access = drawing ? 'work' : effectiveAccess(folder?.access);
    const { args, stdin, permissionMode } = adapter.launch(spec, { access, claudePermissionMode: folder?.claudePermissionMode, systemFile, newSession });
    const parser = adapter.parser(spec, newSession, access);
    const before = Date.now(), child = launch(file, args, cwd, env);
    const skillRun = verify ? piSkillRun(child, stdin, spec.model, verify, () => run.stopped) : undefined;
    if (permissionMode !== undefined && spec.mode === 'work') this.emit(spec.runId, run, { t: 'permission', folderAccess: access, requestedPermissionMode: permissionMode,
      executable: file, launcher: usesCmdLauncher(file) ? 'cmd' : 'direct', launchCwd: cwd });
    track(child, spec.runId, before);
    run.abort.signal.addEventListener('abort', () => { kill(child); setTimeout(() => kill(child, true), 5000).unref(); }, { once: true });
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-4000); });
    child.stdin!.on('error', () => {});
    if (skillRun) skillRun.start(); else child.stdin!.end(stdin);
    let unread = 0;
    const linesClosed = eachLine(child.stdout!, (line) => {
      if (!line.startsWith('{')) return;
      let json: unknown;
      try { json = JSON.parse(line); } catch { unread++; return; }
      if (skillRun && !skillRun.line(json)) return;
      for (const e of parser.line(json)) {
        if (e.t === 'usage' && cli === 'pi') e.window = this.piWindows.get(e.model ?? '') || undefined;
        if (e.t === 'limits') this.limits.observe(cli, e.windows);
        else if (!drawing || ['usage', 'usage-part', 'session'].includes(e.t)) this.emit(spec.runId, run, e);
      }
    });
    if (cli === 'pi' && !skillRun) void this.listModels('pi').catch(() => {}); // 문맥 한도를 알려 줄 수 있게 받아 둔다
    let timedOut = false, code: number | null, skillError: string | undefined;
    const timer = drawing ? setTimeout(() => { timedOut = true; run.abort.abort(); }, 300_000).unref() : undefined;
    try {
      code = await new Promise<number | null>((res, rej) => { child.on('error', rej); child.on('close', res); });
      await linesClosed;
    } finally {
      clearTimeout(timer);
      skillError = skillRun?.finish();
      if (systemFile) try { unlinkSync(systemFile); } catch { /* 이미 없음 */ }
    }
    const r = parser.result();
    // 읽지 못한 줄에 답이 있었을 수 있다. 빈 답을 성공으로 넘기지 않는다.
    if (unread) log(`run ${spec.runId} ${cli}: 읽지 못한 출력 ${unread}줄`);
    if (unread && !drawing && !r.text.trim()) r.error ??= `CLI의 답을 읽지 못했습니다 (깨진 출력 ${unread}줄)`;
    if (drawing) {
      const image = !run.stopped && !timedOut && !r.error && code === 0 ? readImage(join(cwd, IMAGE_NAME)) : null;
      if (image) this.emit(spec.runId, run, { t: 'image', data: image });
      const diagnostic = `${r.error ?? ''}\n${stderr}`;
      const error = run.stopped ? '중단됨' : timedOut ? '이미지 생성 제한 시간(5분)이 지났습니다' : image ? undefined
        : /auth|login|not logged|unauthorized|401/i.test(diagnostic) ? `${adapter.label} 기기에서 로그인이나 인증 설정을 확인하세요`
          : /quota|rate limit|429/i.test(diagnostic) ? `${adapter.label} 사용 한도에 도달했습니다`
            : `${adapter.label}가 사용할 수 있는 그림 파일을 만들지 못했습니다. CLI 이미지 도구, 모델 및 권한을 확인하세요.${code ? ` (종료 코드 ${code})` : ''}`;
      // The CLI can echo an upstream response containing credentials; never return or log raw output here.
      return { t: 'end', ok: !error, text: '', error };
    }
    const failure = skillError ?? r.error ?? (r.failure === 'subscription' ? '공급자 구독 한도에 도달했습니다' : undefined) ??
      (r.done && code === 0 ? undefined : clip((skillRun ? '' : stderr.trim()) || `CLI가 코드 ${code}로 끝났습니다`, 1000));
    const denied = r.permissionDenials ?? [];
    // 실패 결과에 거부가 같이 왔을 때도 세션 오류로 간주해 같은 지시를 자동 재실행하지 않는다.
    const blocked = !run.stopped && denied.length > 0;
    const error = run.stopped ? '중단됨' : blocked
      ? `도구 권한 거부 (복구 확인 안 됨): ${[...new Set(denied.map((d) => d.tool))].join(', ')}${failure ? ` — ${failure}` : ''}` : failure;
    if (error && !run.stopped) log(`run ${spec.runId} ${cli} 실패:`, error);
    return { t: 'end', ok: !error, text: r.text, terminalText: true, error, failure: blocked ? 'permission' : r.failure, ...(blocked ? { blocked } : {}), ...(r.permissionDenials ? { permissionDenials: r.permissionDenials } : {}) };
  }

  stop(runId: string): null {
    const run = this.runs.get(runId);
    if (!run || run.ended) return null;
    run.stopped = true;
    run.abort.abort();
    return null;
  }

  /** 허브가 끝 이벤트까지 받았다. 더 들고 있을 필요가 없다. */
  ack(runId: string): null {
    if (this.runs.get(runId)?.ended) this.runs.delete(runId);
    return null;
  }

  /** 다시 붙은 허브에 `seq` 다음 이벤트부터 보낸다. 모르는 실행이면 데몬이 재시작된 것이다. */
  replay(runId: string, seq: number): void {
    const run = this.runs.get(runId);
    if (!run) { this.onEvent(runId, seq + 1, { t: 'end', ok: false, text: '', failure: 'interrupted', error: '기기의 데몬이 재시작되어 실행이 끊겼습니다' }); return; }
    run.events.slice(seq).forEach((e, i) => this.onEvent(runId, seq + i + 1, e));
  }

  /** 돌고 있는 실행의 번호 */
  active(): string[] { return [...this.runs].filter(([, r]) => !r.ended).map(([k]) => k); }
  busy(): boolean { return this.integrations.size > 0 || [...this.runs.values()].some((r) => !r.ended); }
  /** 허브가 아직 받았다고 하지 않은 결과가 있는지. 붙어 있는 허브가 1분 넘게 답하지 않으면 그 허브가 지운 실행이다. */
  undelivered(online: boolean): boolean { return [...this.runs.values()].some((r) => r.ended && (!online || Date.now() - r.endedAt! < 60_000)); }
  stopAll(): void { for (const r of this.runs.values()) if (!r.ended) { r.stopped = true; r.abort.abort(); } }
}

/** pi의 모델 표에 적힌 크기. 예: 200K, 1.0M */
export function readSize(s: string): number {
  const m = /^([\d.]+)([KM]?)$/i.exec(s);
  return m ? Math.round(Number(m[1]) * ({ K: 1000, M: 1_000_000 }[m[2].toUpperCase()] ?? 1)) : 0;
}

const IMAGE_NAME = 'out.png';
const IMAGE_CONTRACT = `Generate the image with your image generation tool and save the final image as ./${IMAGE_NAME} in the current working directory. Do nothing else: do not write any other file and do not ask questions.`;
function readImage(file: string): string | null {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 20 * 1024 * 1024) return null;
    const data = readFileSync(file);
    return imageType(data) ? data.toString('base64') : null;
  } catch { return null; }
}
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const safeName = (s: string): string => s.replace(/[^\w-]/g, '_');
function folderAccess(v: unknown): Access | undefined {
  if (v === undefined || isAccess(v)) return v;
  throw new HttpError(400, 'access는 read, work, full 중 하나입니다');
}
function fullMode(v: unknown, access: Access): ClaudeFullPermissionMode | undefined {
  if (v === undefined) return undefined;
  if (!isClaudeFullPermissionMode(v)) throw new HttpError(400, 'claudePermissionMode는 auto 또는 bypassPermissions입니다');
  if (access !== 'full') throw new HttpError(400, 'Claude 권한 모드는 full 폴더에서만 고를 수 있습니다');
  return v;
}
export function backendId(v: unknown): BackendId {
  if (![...CLI_IDS, ...API_IDS].includes(v as BackendId)) throw new HttpError(400, `지원하지 않는 백엔드: ${v}`);
  return v as BackendId;
}
