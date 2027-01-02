import { clip, HttpError } from '../util.ts';
import type { Devices } from './devices.ts';
import type { ProjectFolder, Store } from './store.ts';

/** 마지막으로 안 폴더와 기기의 모습. 폴더 등록이 풀리거나 기기를 빼도 이름을 지킨다. */
interface Known { name: string; path: string; device: string }
/** auto 1: 저절로 붙인 이름, 0: 사람이 정한 별칭, null: 구분하기 전의 기록. former: 이 연결이 전에 쓰던 이름 */
interface Row extends ProjectFolder { position: number; auto: 0 | 1 | null; known: Known | null; former: string[] | null }

const ALIAS = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u;
const nfc = (s: string): string => s.normalize('NFC');
/** 눈으로 구별하기 어려운 이름은 겹친 것으로 본다. */
const fold = (s: string): string => nfc(s).toLowerCase();
const clean = (s: string): string => nfc(s).replace(/[\p{C}\s]+/gu, ' ').trim();
const same = (a: ProjectFolder, b: ProjectFolder): boolean => a.device_id === b.device_id && a.folder_id === b.folder_id;
const baseOf = (name: string): string => nfc(name).replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 50).trim() || 'folder';

/** 저절로 붙일 수 있는 이름을 짧은 것부터. 폴더 → 폴더(기기) → 상위 폴더를 하나씩 더한 것 → id까지 적은 것. */
function forms(r: Row, rows: Row[]): string[] {
  const k = r.known!, base = baseOf(k.name), device = clean(k.device) || r.device_id;
  // 기기의 이름까지 같으면 상위 폴더로는 어느 기기인지 알 수 없으므로 기기 id의 끝을 먼저 더한다.
  const twin = rows.some((q) => q.auto === 1 && q.known && q.device_id !== r.device_id && fold(q.known.device) === fold(k.device) && fold(baseOf(q.known.name)) === fold(base));
  const where = twin ? `${device}, ${r.device_id.slice(-4)}` : device;
  const above = k.path.split(/[\\/]/).map(clean).filter(Boolean);
  if (above.at(-1) === clean(k.name)) above.pop(); // 이름을 따로 정한 폴더는 실제 폴더 이름부터 더한다
  return [base, `${base}(${device})`, ...(twin ? [`${base}(${where})`] : []),
    ...above.map((_, i) => `${above.slice(-1 - i).join('/')}/${base}(${where})`), `${base}(${device}, ${r.device_id}/${r.folder_id})`];
}

/** 전에 이름을 주지 않으면 붙이던 꼴인지. 앞 번호가 빠짐없이 있어야 그렇게 본다. 모자라면 사람이 정한 별칭으로 두어 지킨다. */
function numbered(label: string, base: string, names: Set<string>): boolean {
  if (!ALIAS.test(label) || nfc(label) === base) return true;
  const n = nfc(label).startsWith(`${base}-`) ? /^(?:[2-9]|[1-9]\d+)$/.exec(nfc(label).slice(base.length + 1))?.[0] : undefined;
  if (!n || !names.has(base)) return false;
  for (let i = 2; i < Number(n); i++) if (!names.has(`${base}-${i}`)) return false;
  return true;
}

/** 프로젝트 안에서 폴더를 부르는 이름. 이름은 보이고 입력하는 데만 쓰고, 작업은 늘 device_id와 folder_id로 폴더를 찾는다. */
export class ProjectFolders {
  private store: Store;
  private devices: Devices;
  /** 이름이 바뀐 프로젝트 */
  onRename: (pid: string) => void = () => {};
  constructor(store: Store, devices: Devices) { this.store = store; this.devices = devices; }

  private rows(pid: string): Row[] { return this.store.all('SELECT * FROM project_folders WHERE project_id=? ORDER BY position,label', pid); }

  /** 이름을 지금의 기기와 폴더에 맞춘다. 사람이 정한 별칭은 바꾸지 않는다. */
  private settle(given: Row[]): Row[] {
    const devices = new Map(this.devices.list().map((d) => [d.id, d]));
    const rows = given.map((r): Row => {
      const d = devices.get(r.device_id), f = d?.folders.find((x) => x.id === r.folder_id);
      const known = f ? { name: f.name, path: f.path, device: d!.name } : r.known && d ? { ...r.known, device: d.name } : r.known;
      return { ...r, known: r.auto === 0 ? null : known };
    });
    const names = new Set(rows.flatMap((r) => [r.label, ...(r.former ?? [])]).map(nfc));
    for (const r of rows.filter((x) => x.auto === null && x.known).sort((a, b) => a.label.length - b.label.length)) {
      // 같은 폴더를 두 번 이은 것은 기기와 경로로 나눌 수 없으므로 하나만 저절로 이름을 붙인다.
      r.auto = numbered(r.label, baseOf(r.known!.name), names) && !rows.some((q) => q !== r && q.auto === 1 && same(q, r)) ? 1 : 0;
      if (!r.auto) r.known = null;
    }
    const auto = rows.filter((r) => r.auto === 1), fixed = new Set(rows.filter((r) => r.auto !== 1).map((r) => fold(r.label)));
    const list = auto.map((r) => {
      const choices = forms(r, rows), base = fold(choices[0]);
      // 기본명만으로는 다른 연결의 예전 이름(예: app-2)과 구별할 수 없다.
      const ambiguousBase = rows.some((q) => !same(q, r) && [q.label, ...(q.former ?? [])].some((name) => fold(name) === base));
      return { r, forms: choices, at: 0, ambiguousBase };
    });
    for (;;) {
      const count = Map.groupBy(list, (x) => fold(x.forms[x.at]));
      // 기기까지 적은 이름은 지금의 연결끼리만 비교한다. 기기명을 맞바꿔도 옛 이름이 자리를 차지하지 않는다.
      const clash = list.filter(({ forms, at, ambiguousBase }) => {
        const now = fold(forms[at]);
        return at < forms.length - 1 && (count.get(now)!.length > 1 || fixed.has(now) || (at === 0 && ambiguousBase));
      });
      if (!clash.length) break;
      for (const x of clash) x.at++;
    }
    for (const { r, forms, at } of list) {
      if (r.label && r.label !== forms[at]) r.former = [...new Set([...(r.former ?? []), r.label])];
      r.label = forms[at];
      r.former = r.former?.filter((x) => x !== r.label) ?? null;
    }
    return rows;
  }

  private write(pid: string, rows: Row[]): void {
    this.store.run('DELETE FROM project_folders WHERE project_id=?', pid);
    for (const r of rows) {
      this.store.insert('project_folders', { ...r });
      // 작업에는 이름의 사본이 있다. 같은 폴더의 작업만 새 이름으로 맞추고 배정과 시각은 건드리지 않는다.
      for (const old of new Set([...(r.former ?? []), ...(r.auto === 1 ? [baseOf(r.known!.name)] : [])]))
        if (!rows.some((q) => same(q, r) && q.label === old)) this.store.run('UPDATE tasks SET label=? WHERE project_id=? AND device_id=? AND folder_id=? AND label=?', r.label, pid, r.device_id, r.folder_id, old);
    }
  }

  /** 새 프로젝트를 만들거나 연결을 바꾼 목록. 저장하기 전에 모두 확인한다. 목록의 차례가 우선순위다. */
  prepare(pid: string, list: any): () => void {
    if (!Array.isArray(list)) throw new HttpError(400, 'folders가 필요합니다');
    const before = this.rows(pid), links = list.map((f) => ({ device_id: String(f?.device_id), folder_id: String(f?.folder_id), label: String(f?.label ?? '').trim() })) as Row[];
    const named = links.map((f) => f.label).filter(Boolean);
    if (new Set(named).size < named.length) throw new HttpError(400, '폴더 이름이 겹칩니다');
    const drafts = list.map((f, position): Row => {
      const { device_id, folder_id, label } = links[position], mine = before.filter((x) => same(x, links[position]));
      // 읽은 목록을 그대로 돌려준 것이면 저절로 붙은 이름인지도 그대로다. 그사이 이름이 바뀌었어도 예전 이름으로 알아본다.
      const kept = label ? mine.find((x) => x.label === label) ?? mine.find((x) => x.auto === 1 && x.former?.includes(label)) : mine.find((x) => x.auto === 1);
      // 같은 폴더의 이름만 바꾼 것이면 예전 이름을 물려받는다.
      const gone = mine.filter((x) => !links.some((q) => same(q, x) && q.label === x.label)), from = kept ?? (gone.length === 1 ? gone[0] : undefined);
      const r: Row = { project_id: pid, device_id, folder_id, label: '', note: clip(String(f.note ?? '').trim(), 300), position, auto: f.auto === false ? 0 : kept ? kept.auto : label ? 0 : 1, known: from?.known ?? null, former: from?.former ?? null };
      if (r.auto === 0 && !ALIAS.test(label)) {
        // 연결을 풀었다가 전에 읽은 목록으로 되돌린 것. 별칭으로는 쓸 수 없는 꼴이므로 저절로 붙은 이름이다.
        const d = this.devices.get(device_id), dir = d?.folders.find((x) => x.id === folder_id);
        const was = f.auto !== false && dir && forms({ ...r, known: { name: dir.name, path: dir.path, device: d!.name } }, []).includes(label);
        if (!was) throw new HttpError(400, `폴더 이름이 올바르지 않습니다: ${label}`);
        r.auto = 1;
      }
      r.label = r.auto === 1 ? from?.label ?? '' : label;
      if (r.auto !== 1 && from && from.label !== label) r.former = [...new Set([...(from.former ?? []), from.label])].filter((x) => x !== label);
      if (r.auto === 1 && !r.known && !this.devices.get(device_id)?.folders.some((x) => x.id === folder_id)) throw new HttpError(400, '기기에 등록되지 않은 폴더입니다');
      return r;
    });
    if (drafts.some((r, i) => r.auto === 1 && drafts.some((q, n) => n < i && q.auto === 1 && same(q, r)))) throw new HttpError(400, '이미 연결한 폴더입니다. 한 번 더 연결하려면 이름(label)을 정하세요');
    const rows = this.settle(drafts);
    return () => this.write(pid, rows);
  }

  /** 기기나 폴더의 이름이 바뀌었거나 데몬을 켰다. 바뀐 프로젝트만 고쳐 쓴다. */
  sync(): void {
    for (const { project_id: pid } of this.store.all<{ project_id: string }>('SELECT DISTINCT project_id FROM project_folders WHERE auto IS NOT 0')) {
      const old = this.rows(pid), rows = this.settle(old);
      if (JSON.stringify(rows) === JSON.stringify(old)) continue;
      this.store.tx(() => this.write(pid, rows));
      if (rows.some((r, i) => r.label !== old[i].label)) this.onRename(pid);
    }
  }

  /** 사람이나 총괄이 댄 이름의 연결. 지금 이름이 먼저고, 예전 이름이나 줄인 이름은 한 폴더만 가리킬 때만 받는다. */
  find(pid: string, ref: unknown): ProjectFolder | undefined {
    if (typeof ref !== 'string' || !ref) return;
    const rows = this.rows(pid), exact = rows.find((r) => r.label === ref);
    if (exact) return exact;
    const name = nfc(ref), current = rows.filter((r) => nfc(r.label) === name);
    const hits = current.length ? current : rows.filter((r) => [...(r.former ?? []), ...(r.auto === 1 ? forms(r, rows) : [])].some((x) => nfc(x) === name));
    if (hits.some((r) => !same(r, hits[0]))) throw new HttpError(409, `"${ref}" could mean more than one linked folder; use one of these names: ${hits.map((r) => r.label).join(', ')} (이름이 여러 폴더에 맞습니다. 위 이름 가운데 하나로 지정하세요)`);
    return hits[0];
  }
}
