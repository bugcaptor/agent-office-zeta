import { HttpError } from '../util.ts';
import type { Project, Store } from './store.ts';

// 차례를 적지 않은 프로젝트(새로 만든 것, 한 번도 정렬하지 않은 것)는 맨 뒤에 만든 순서로 온다.
const ORDER = 'ORDER BY position IS NULL, position, created_at, rowid';

/** 화면에 보일 목록. 앞은 사람이 정한 차례의 활성 프로젝트, 뒤는 만든 순서 그대로의 대화와 보관함이다. 작업을 배정하는 차례와는 상관없다. */
export function listProjects(store: Store): Project[] {
  return [...store.all<Project>(`SELECT * FROM projects WHERE solo=0 AND archived=0 ${ORDER}`),
    ...store.all<Project>('SELECT * FROM projects WHERE solo=1 OR archived<>0 ORDER BY created_at, rowid')];
}

/** 활성 프로젝트 전체의 차례를 바꾼다. 보관한 프로젝트의 자리는 건드리지 않아 복원하면 있던 자리로 돌아온다. */
export function orderProjects(store: Store, ids: unknown): string[] {
  if (!Array.isArray(ids) || !ids.every((x): x is string => typeof x === 'string' && x !== '')) throw new HttpError(400, 'ids는 프로젝트 id의 배열입니다');
  if (new Set(ids).size < ids.length) throw new HttpError(400, '같은 프로젝트가 두 번 들어 있습니다');
  store.tx(() => {
    const all = store.all<Pick<Project, 'id' | 'solo' | 'archived' | 'position'>>(`SELECT id,solo,archived,position FROM projects ${ORDER}`);
    const known = new Map(all.map((p) => [p.id, p]));
    if (ids.some((x) => known.get(x)?.solo)) throw new HttpError(400, '캐릭터와의 대화는 프로젝트 순서에 넣을 수 없습니다');
    const active = all.filter((p) => !p.solo && !p.archived);
    // 다른 화면에서 만들거나 지우거나 보관한 사이에 보낸 순서다.
    if (ids.length !== active.length || active.some((p) => !ids.includes(p.id))) throw new HttpError(409, '프로젝트 목록이 바뀌었습니다. 새로 불러온 뒤 다시 정렬하세요');
    let end = Math.max(-1, ...all.map((p) => p.position ?? -1));
    const places = all.filter((p) => !p.solo).map((p) => ({ ...p, position: p.position ?? ++end }));
    for (const p of places) if (p.archived && known.get(p.id)!.position === null) store.update('projects', { id: p.id }, { position: p.position });
    const slots = places.filter((p) => !p.archived).map((p) => p.position);
    ids.forEach((id, i) => store.update('projects', { id }, { position: slots[i] }));
  });
  return ids;
}
