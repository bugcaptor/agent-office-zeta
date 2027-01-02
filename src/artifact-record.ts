import { isAbsolute } from 'node:path';
import { mediaKey, plainName, projectKey, safeName } from '../web/media-source.js';

/** 시안 저장소의 기록(artifacts.json)과 폴더의 모양. 저장소와 업데이트 백업이 같은 잣대로 본다. */
export interface Policy { maxBytes: number; fileMaxBytes: number; days: number }
/** since: 보존 기간을 세기 시작한 때. 올린 때나 고정을 푼 때다. raw: 내용을 미디어로 확인하지 못한 일반 파일. 없으면 확인한 미디어다 */
export interface Item { key: string; pid: string; name: string; size: number; createdAt: number; since: number; pinned: boolean; store: string; raw?: true }
/** 파일을 두는 전용 폴더. 저장 위치를 바꿔도 먼저 올린 시안은 제자리에 있으므로 여럿일 수 있다. root가 비면 데이터 폴더 */
export interface Shelf { id: string; root: string }
export interface State { policy: Policy; active: string | null; shelves: Shelf[]; items: Item[]; gone: [key: string, pid: string][] }

export const RECORD = 'artifacts.json';
export const MARKER = '.aoz-artifacts.json';
export const MAX_DAYS = 36_500;
const shelfId = /^[0-9a-f]{24}$/;
export const folderName = (id: string): string => `aoz-artifacts-${id}`;
export const count = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= max;

/** 지우거나 덮어쓸 근거가 되는 기록이므로 조금이라도 어긋나면 쓰지 않는다. */
export function parseRecord(text: string): State {
  const s = JSON.parse(text) as State, p = s?.policy;
  const ids = new Set(Array.isArray(s?.shelves) ? s.shelves.map((x) => x?.id) : []);
  const ok = count(p?.maxBytes) && count(p?.fileMaxBytes) && count(p?.days, MAX_DAYS) && Array.isArray(s.shelves) && Array.isArray(s.items) && Array.isArray(s.gone)
    && s.shelves.every((x) => shelfId.test(x?.id) && typeof x.root === 'string' && (!x.root || isAbsolute(x.root))) && (s.active === null || ids.has(s.active))
    && s.items.every((i) => mediaKey.test(i?.key) && projectKey.test(i.pid) && typeof i.name === 'string' && (i.raw === undefined ? safeName(i.name) : i.raw === true && plainName(i.name)) && count(i.size) && count(i.createdAt) && count(i.since) && typeof i.pinned === 'boolean' && ids.has(i.store))
    && s.gone.every((g) => Array.isArray(g));
  if (!ok) throw new Error('형식이 맞지 않습니다');
  return s;
}
