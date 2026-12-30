import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { dataDir, errorText, HttpError, id, imageType, sha256, writeAtomic } from '../util.ts';
import { buildBundle, bundleFile, checkBundle, compatibilityOf, editCompatibility, encodeBundle, faceField, faceOf, keptOf, MAX_PORTRAIT, portraitPng, readCharacters, zip, type Bundle } from './character.ts';
import type { Engine } from './engine.ts';
import type { Character, Store } from './store.ts';

/** 작업에 붙일 얼굴. 총괄이 아니고 이 프로젝트에서 아직 쓰지 않은 캐릭터부터, 모자라면 쓴 지 가장 오래된 캐릭터를 쓴다. */
export function pickFace(store: Store, projectId: string): string | null {
  return store.one<{ id: string }>(`SELECT id FROM characters c WHERE id<>coalesce((SELECT character_id FROM projects WHERE id=?1),'')
    ORDER BY (SELECT count(*) FROM tasks WHERE project_id=?1 AND character_id=c.id AND status IN ('queued','running')), (SELECT coalesce(max(id),0) FROM tasks WHERE project_id=?1 AND character_id=c.id), created_at, rowid LIMIT 1`, projectId)?.id ?? null;
}

const dir = (cid: string): string => join(dataDir(), 'characters', cid);
const keptFile = (cid: string): string => join(dir(cid), 'original.json');
const avatarVersion = (data: Buffer | null): string | null => data ? sha256(data.toString('base64')).slice(0, 12) : null;
const read = (file: string, max: number, what: string): Buffer => {
  let data: Buffer;
  try { data = readFileSync(file); } catch { throw new HttpError(404, `파일을 읽을 수 없습니다: ${file}`); }
  if (data.length > max * 1024 * 1024) throw new HttpError(413, `${what} ${max}MB까지입니다`);
  return data;
};

/** 데몬 전체가 함께 쓰는 캐릭터. 프로젝트의 총괄과 작업의 얼굴이 여기를 가리킨다. */
export class Characters {
  private store: Store;
  private engine: Engine;
  constructor(store: Store, engine: Engine) { this.store = store; this.engine = engine; }

  private changed(cid: string): void { this.engine.bus.emit('event', { type: 'project', id: cid }); }
  list(): Character[] { return this.store.all('SELECT * FROM characters ORDER BY created_at, rowid'); }
  get(cid: string): Character {
    const c = this.store.character(cid);
    if (!c) throw new HttpError(404, '없는 캐릭터입니다');
    return c;
  }
  private fields(b: Record<string, unknown>): Partial<Pick<Character, 'name' | 'role' | 'look'>> {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, '캐릭터 정보를 확인하세요');
    const out: Partial<Pick<Character, 'name' | 'role' | 'look'>> = {};
    for (const k of ['name', 'role', 'look'] as const) if (typeof b[k] === 'string') out[k] = faceField(k, b[k]);
    if (out.name === '') throw new HttpError(400, '캐릭터 이름을 입력하세요');
    return out;
  }
  create(b: Record<string, unknown>, draft: Buffer | null = null): Character {
    const set = this.fields(b);
    if (!set.name) throw new HttpError(400, '캐릭터 이름을 입력하세요');
    if (draft && Object.hasOwn(b, 'avatarPngBase64')) throw new HttpError(400, '프로필 사진은 하나만 선택하세요');
    const photo = Object.hasOwn(b, 'avatarPngBase64') ? portraitPng(b.avatarPngBase64) : draft;
    if (photo && !imageType(photo)) throw new HttpError(400, 'PNG, JPEG, WebP 사진만 쓸 수 있습니다');
    const cid = id('chr'), compat = editCompatibility(null, b, set.name);
    let created = false;
    try {
      this.store.tx(() => {
        this.store.insert('characters', { ...set, id: cid, created_at: Date.now(), avatar: avatarVersion(photo) });
        created = true;
        if (compat !== undefined) writeAtomic(keptFile(cid), compat);
        if (photo) this.writeAvatar(cid, photo);
      });
    } catch (e) { if (created) rmSync(dir(cid), { recursive: true, force: true }); throw e; }
    this.changed(cid);
    return this.get(cid);
  }
  update(cid: string, b: Record<string, unknown>): void {
    const c = this.get(cid), set = this.fields(b);
    const hasCompatibility = ['profile', 'extensions', 'portrait_extra', 'assets'].some((k) => Object.hasOwn(b, k));
    const compat = hasCompatibility ? editCompatibility(this.original(cid), b, set.name ?? c.name) : undefined;
    this.store.tx(() => {
      this.store.update('characters', { id: c.id }, set);
      if (set.name) this.store.run('UPDATE projects SET name=? WHERE solo=1 AND character_id=?', set.name, cid);
      if (compat !== undefined) writeAtomic(keptFile(cid), compat);
    });
    this.changed(cid);
  }
  async remove(cid: string): Promise<void> {
    this.get(cid);
    for (const d of this.engine.drafts(cid)) if (d.status === 'running') await this.engine.dropDraft(cid, d.id);
    this.store.tx(() => {
      this.store.run('DELETE FROM characters WHERE id=?', cid);
      for (const t of ['projects', 'tasks']) this.store.run(`UPDATE ${t} SET character_id=NULL WHERE character_id=?`, cid);
    });
    rmSync(dir(cid), { recursive: true, force: true });
    this.changed(cid);
  }

  avatarFile(cid: string): string { return join(dir(cid), 'avatar'); }
  private writeAvatar(cid: string, data: Buffer): void {
    writeAtomic(this.avatarFile(cid), data);
  }
  setAvatar(cid: string, data: Buffer | null): void {
    this.get(cid);
    if (data) {
      if (!imageType(data)) throw new HttpError(400, 'PNG, JPEG, WebP 사진만 쓸 수 있습니다');
      this.writeAvatar(cid, data);
    } else rmSync(this.avatarFile(cid), { force: true });
    this.store.update('characters', { id: cid }, { avatar: avatarVersion(data) });
    this.changed(cid);
  }
  photoFrom(cid: string, file: string): void { this.setAvatar(cid, read(file, 20, '사진은')); }
  view(cid: string): object {
    const c = this.get(cid), where = (sql: string): string[] => this.store.all<{ name: string }>(sql, cid).map((x) => x.name);
    return { id: c.id, name: c.name, role: c.role, look: c.look, photo: c.avatar ? this.avatarFile(cid) : null, leads: where('SELECT name FROM projects WHERE character_id=? AND solo=0 ORDER BY created_at'), kept: this.kept(cid),
      drafts: this.engine.drafts(cid).map((d) => ({ id: d.id, status: d.status, backend: d.backend, error: d.error ?? undefined, file: d.status === 'done' ? this.engine.draftFile(cid, d.id) : undefined })) };
  }

  // ── 기존 Agent Office와 주고받는 파일. 초상화는 프로필 사진으로 옮기고 나머지 원본을 둔다. 대화에는 넣지 않는다.

  private original(cid: string): Bundle | null {
    try {
      const value = JSON.parse(readFileSync(keptFile(cid), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw new HttpError(500, '보관한 캐릭터 정보를 읽을 수 없습니다');
    }
  }
  detail(cid: string) {
    const character = this.get(cid), original = this.original(character.id);
    return { character, kept: keptOf(original), ...compatibilityOf(original) };
  }
  kept(cid: string): string[] { return keptOf(this.original(cid)); }
  /** over가 있으면 그 캐릭터의 이름, 역할, 외모, 사진을 파일의 것으로 바꾼다. 파일에 사진이 없으면 기본 이미지가 된다. */
  import(value: unknown, over?: string): Character {
    const { portraitPngBase64, ...rest } = checkBundle(value), face = faceOf(rest as Bundle);
    const cid = over ? this.get(over).id : this.create({ ...face }).id;
    writeAtomic(keptFile(cid), JSON.stringify(rest));
    if (over) this.update(cid, { ...face });
    this.setAvatar(cid, portraitPngBase64 ? Buffer.from(portraitPngBase64, 'base64') : null);
    return this.get(cid);
  }
  importFrom(file: string, name?: string, overwrite = false): object {
    const key = (s: string): string => s.normalize('NFC').trim().toLowerCase(), all = readCharacters(basename(file), read(file, 128, '캐릭터 파일은'));
    const chosen = all.filter((x) => !name || (x.bundle && key(x.bundle.profile.name) === key(name)));
    if (!chosen.length) throw new HttpError(404, `파일에 없는 캐릭터: ${name}. 있는 것: ${all.flatMap((x) => x.bundle?.profile.name ?? []).join(', ') || '없음'}`);
    if (chosen.every((x) => x.error)) throw new HttpError(400, chosen[0].error!);
    const out = { created: [] as string[], updated: [] as string[], skipped: [] as string[], errors: [] as string[] };
    for (const x of chosen) {
      if (!x.bundle) { out.errors.push(`${x.file}: ${x.error}`); continue; }
      const twins = this.list().filter((c) => key(c.name) === key(x.bundle!.profile.name));
      if (twins.length && !overwrite) { out.skipped.push(x.bundle.profile.name); continue; }
      if (twins.length > 1) throw new HttpError(409, `이름이 겹치는 캐릭터가 있어 덮어쓸 수 없습니다: ${twins[0].name}`);
      out[twins.length ? 'updated' : 'created'].push(this.import(x.bundle, twins[0]?.id).name);
    }
    return { ...out, ...(out.skipped.length ? { note: '같은 이름이 이미 있어 건너뛰었습니다. 바꾸려면 --overwrite를 붙이세요.' } : {}) };
  }
  /** portrait: 사진이 이 포맷에 맞지 않을 때 화면이 바꿔 보낸 PNG */
  export(cid: string, portrait?: unknown): { name: string; data: Buffer; photo: boolean } {
    const c = this.get(cid);
    let photo: Buffer | null = null;
    if (typeof portrait === 'string') photo = Buffer.from(portrait, 'base64');
    else if (c.avatar) try { photo = readFileSync(this.avatarFile(cid)); } catch { /* 사진이 없다 */ }
    const fits = !!photo && imageType(photo) === 'image/png' && photo.length <= MAX_PORTRAIT;
    return { name: bundleFile(c.name), data: encodeBundle(buildBundle(this.original(cid), c, fits ? photo : null)), photo: fits || !c.avatar };
  }
  exportTo(file: string, list: Character[], many: boolean): object {
    if (!list.length) throw new HttpError(404, '내보낼 캐릭터가 없습니다');
    const all = list.map((c) => this.export(c.id)), without = list.filter((_, i) => !all[i].photo).map((c) => c.name);
    try { writeFileSync(file, many ? zip(all) : all[0].data, { flag: 'wx' }); }
    catch (e: any) { throw e.code === 'EEXIST' ? new HttpError(409, `이미 있는 파일입니다: ${file}`) : new HttpError(400, `파일을 쓸 수 없습니다: ${errorText(e)}`); }
    return { file, characters: list.map((c) => c.name), ...(without.length ? { withoutPhoto: without, note: '이 포맷에는 2MB 이하 PNG만 넣을 수 있어 이 사진은 뺐습니다. 화면에서 내보내면 사진을 바꿔 넣습니다.' } : {}) };
  }
}
