import { SKILL_ID, SKILL_ISSUES, SKILL_NAME, SKILL_PAGE, SKILL_QUERY_LIMIT, skillHint, type SkillItem } from '../cli/skills.ts';
import { backendId } from '../device/device.ts';
import { HttpError } from '../util.ts';
import type { Devices } from './devices.ts';
import type { Project, ProjectFolder, Store } from './store.ts';

const STATUSES = ['ok', 'partial', 'unverified', 'unsupported', 'not-installed', 'permission-required'] as const;

/** Treat the remote result as data; send only bounded, explicitly allowed fields to the conversation. */
function catalog(value: any, offset: number) {
  if (!STATUSES.includes(value?.status)) return { status: 'unverified' };
  if (!['ok', 'partial', 'unverified'].includes(value.status)) return { status: value.status };
  const skills: SkillItem[] = [];
  if (Array.isArray(value.skills)) for (const s of value.skills.slice(0, SKILL_PAGE)) {
    if (typeof s?.name !== 'string' || !SKILL_NAME.test(s.name) || !['user', 'project'].includes(s.scope) || !['candidate', 'disabled', 'ambiguous'].includes(s.state)) continue;
    const { name, scope, state } = s;
    skills.push({ name, scope, state, ...(state === 'candidate' ? {
      ...(typeof s.description === 'string' ? { description: skillHint(s.description) } : {}),
      ...(value.status !== 'unverified' && typeof s.id === 'string' && SKILL_ID.test(s.id) ? { id: s.id } : {}),
    } : {}) });
  }
  return { status: value.status, issues: SKILL_ISSUES.filter((i) => Array.isArray(value.issues) && value.issues.slice(0, SKILL_ISSUES.length).includes(i)), skills,
    next: value.next === offset + SKILL_PAGE && value.next <= 1000 ? value.next : null };
}

export async function projectSkills(store: Store, devices: Devices, project: Project, a: { folder?: unknown; backend?: unknown; query?: unknown; offset?: unknown }) {
  if (project.solo || project.archived) throw new HttpError(403, '스킬은 활성 프로젝트에 연결한 작업 폴더에서만 조회할 수 있습니다');
  const backend = a.backend === undefined ? 'pi' : backendId(a.backend), query = a.query ?? '', offset = a.offset ?? 0;
  if (typeof query !== 'string' || query.length > SKILL_QUERY_LIMIT || typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 1000)
    throw new HttpError(400, '스킬 조회 인자가 올바르지 않습니다');
  const linked = store.folders(project.id);
  const target = (f: ProjectFolder) => {
    const d = devices.get(f.device_id), registered = d?.folders.find((r) => r.id === f.folder_id);
    const status = !d?.online ? 'offline' : !registered ? 'folder-unavailable' : (registered.access !== 'work' && registered.access !== 'full') ? 'permission-required' :
      d.skillCatalog !== 1 ? 'unverified' : backend !== 'pi' ? 'unsupported' : 'queryable';
    return { folder: f.label, device: f.device_id, backend, status };
  };
  if (a.folder === undefined) return { targets: linked.slice(offset, offset + SKILL_PAGE).map(target), next: linked.length > offset + SKILL_PAGE ? offset + SKILL_PAGE : null };
  const f = linked.find((f) => f.label === a.folder);
  if (!f) throw new HttpError(404, '이 프로젝트에 연결된 폴더가 아닙니다. 폴더 라벨을 사용하세요');
  const before = target(f);
  if (before.status !== 'queryable') return before;
  let result: unknown;
  try { result = await devices.call(f.device_id, 'skills.list', { folderId: f.folder_id, backend, query, offset }); }
  catch { return { ...before, status: devices.online(f.device_id) ? 'unverified' : 'offline' }; }
  const current = store.project(project.id);
  if (!current || current.archived || !store.folders(project.id).some((r) => r.label === f.label && r.device_id === f.device_id && r.folder_id === f.folder_id))
    throw new HttpError(403, '조회 중 프로젝트 폴더 연결이 바뀌었습니다');
  const after = target(f);
  return after.status === 'queryable' ? { ...after, ...catalog(result, offset) } : after;
}