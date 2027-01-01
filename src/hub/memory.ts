import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bytes, clip, errorText, HttpError, sha256, writeAtomic } from '../util.ts';

export const NOTE_TYPES = ['rule', 'decision', 'fact', 'reference'] as const;
export type NoteType = (typeof NOTE_TYPES)[number];
export interface Note { key: string; type: NoteType; description: string; body: string; updatedAt: number }

export const NOTE_BYTES = 4 * 1024;
export const RULE_BYTES = 8 * 1024;
export const INDEX_BYTES = 6 * 1024;
/** 이때부터 겹치거나 낡은 노트를 살피고, 이때부터 새로 저장하기 전에 정리한다. */
export const REVIEW_PERCENT = 80;
export const TIDY_PERCENT = 90;
const DESCRIPTION = 160;

const KEY = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,59}$/u;
const line = (n: Note): string => `- ${n.key} (${n.type}): ${n.description}`;
const ruleText = (n: Note): string => `### ${n.key}\n${n.body}`;
const total = (texts: string[]): number => texts.reduce((sum, t) => sum + bytes(t) + 1, 0);

export interface Budget { used: number; limit: number; notes: number }
/** 저장을 받을지 정하는 계산. 총괄에게 알리는 사용량도 이것으로 센다. */
const measure = (notes: Note[], rule: boolean): Budget => {
  const mine = notes.filter((n) => (n.type === 'rule') === rule);
  return { used: total(mine.map(rule ? ruleText : line)), limit: rule ? RULE_BYTES : INDEX_BYTES, notes: mine.length };
};
/** 비율은 버림한다. 80%라고 적혔으면 실제로 80%를 넘은 것이다. */
const budgetText = ({ used, limit, notes }: Budget): string => {
  const percent = Math.floor(used * 100 / limit), left = limit - used;
  return `${used}/${limit} bytes (${percent}%, ${left < 0 ? `${-left} over` : `${left} left`}, ${notes} note${notes === 1 ? '' : 's'}${percent >= TIDY_PERCENT ? '; make room before adding notes' : percent >= REVIEW_PERCENT ? '; review due' : ''})`;
};
const usageText = (notes: Note[]): string => `rules ${budgetText(measure(notes, true))}; index of other notes ${budgetText(measure(notes, false))}`;

type Draft = { key?: unknown; type?: unknown; description?: unknown; body?: unknown };
/** 한 답에 적힌 기억 명령 하나 */
export type Change = Draft & { do: 'memory.save' | 'memory.forget' };
/** refused: 저장하지 못했다. failed: 지우지 못했다. kept: 다른 저장이 안 되어 손대지 않았다. changed: 실제로 바뀐 노트의 이름. */
export interface Applied { refused: { change: Change; why: string }[]; failed: { change: Change; why: string }[]; kept: Change[]; changed: string[] }
const keyOf = (c: { key?: unknown }): string => String(c.key ?? '').normalize('NFC').trim();

/** notes에 이 노트를 저장한 결과를 미리 본다. 파일은 건드리지 않는다. 예산을 넘으면 조용히 버리지 않고 거절한다. */
function draft(notes: Note[], p: Draft, disk = notes): Note {
  const key = keyOf(p), old = notes.find((n) => n.key === key);
  if (!KEY.test(key)) throw new HttpError(400, 'key는 글자·숫자·-·_로 60자까지입니다');
  // macOS와 Windows에서는 대소문자만 다른 이름이 같은 파일이라, 저장하면 있던 노트를 덮는다.
  const twin = disk.some((n) => n.key === key) ? undefined : [...disk, ...notes].find((n) => n.key !== key && n.key.toLowerCase() === key.toLowerCase());
  if (twin) throw new HttpError(409, `대소문자만 다른 기억이 있습니다: ${twin.key}. 그 이름으로 고치거나 다른 이름을 쓰세요.`);
  const type = (p.type ?? old?.type ?? 'fact') as NoteType;
  if (!NOTE_TYPES.includes(type)) throw new HttpError(400, `type은 ${NOTE_TYPES.join(', ')} 중 하나입니다`);
  const body = String(p.body ?? old?.body ?? '').trim();
  if (!body) throw new HttpError(400, 'body가 비어 있습니다');
  if (bytes(body) > NOTE_BYTES) throw new HttpError(400, `노트는 ${NOTE_BYTES}바이트까지입니다 (지금 ${bytes(body)}). 나누거나 줄이세요.`);
  // 빈 설명은 읽을 때 본문 첫 줄로 바뀌므로, 저장할 때도 그렇게 세어야 사용량이 맞다.
  const oneLine = (s: unknown): string => clip(String(s ?? '').replace(/\s+/g, ' ').trim(), DESCRIPTION);
  const description = oneLine(p.description ?? old?.description) || oneLine(body.split('\n')[0]);
  const note: Note = { key, type, description, body, updatedAt: Date.now() };
  const { used, limit } = measure([...notes.filter((n) => n.key !== key), note], type === 'rule');
  if (used > limit) throw new HttpError(409, `${type === 'rule' ? '규칙 전문이' : '기억 목차가'} ${used}/${limit}바이트가 되어 저장하지 않았습니다(${used - limit}바이트 초과). 겹치거나 오래된 노트를 합치거나 지운 뒤 다시 저장하세요.`);
  return note;
}

/**
 * 명령을 차례로 했을 때의 결과를 파일 없이 셈한다. 자리를 비우는 명령이 뒤에 올 수 있어, 거절된 저장은 끝에 한 번만 더 본다.
 * 같은 노트를 뒤에서 다시 적었으면 그것이 맞다. 거절된 뒤에 지우라고만 했으면 옮겨 적은 곳이 없으므로 거절로 남긴다.
 */
function plan(disk: Note[], changes: Change[]): { notes: Note[] } & Pick<Applied, 'refused' | 'failed'> {
  const refused: Applied['refused'] = [], failed: Applied['failed'] = [];
  let notes = disk, again: Applied['refused'] = [];
  const save = (change: Change, no: Applied['refused']): void => {
    try { const note = draft(notes, change, disk); notes = [...notes.filter((n) => n.key !== note.key), note]; } catch (e) { no.push({ change, why: errorText(e) }); }
  };
  for (const change of changes) {
    const key = keyOf(change), earlier = again.filter((x) => keyOf(x.change) === key);
    again = again.filter((x) => keyOf(x.change) !== key);
    if (change.do === 'memory.save') { save(change, again); continue; }
    refused.push(...earlier);
    if (notes.some((n) => n.key === key)) notes = notes.filter((n) => n.key !== key); else failed.push({ change, why: `없는 기억입니다: ${key}` });
  }
  for (const { change } of again) save(change, refused);
  return { notes, refused, failed };
}

/** 노트 하나가 파일 하나다. 사람이 편집기로 고친 내용도 다음 턴에 반영된다. */
export class Memory {
  private dir: string;
  constructor(dir: string) { this.dir = dir; }

  list(): Note[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((f) => f.endsWith('.md')).flatMap((f) => {
      try { return [this.parse(f.slice(0, -3).normalize('NFC'), readFileSync(join(this.dir, f), 'utf8'), statSync(join(this.dir, f)).mtimeMs)]; } catch { return []; }
    }).sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));
  }

  private parse(key: string, text: string, updatedAt: number): Note {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
    const field = (name: string): string | undefined => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(m?.[1] ?? '')?.[1].trim();
    const body = (m ? text.slice(m[0].length) : text).trim();
    const type = field('type') as NoteType;
    return { key, type: NOTE_TYPES.includes(type) ? type : 'fact', description: field('description') || clip(body.split('\n')[0] ?? '', DESCRIPTION), body, updatedAt };
  }

  get(key: string): Note | null { return this.list().find((n) => n.key === key) ?? null; }

  /** 무엇을 줄일지는 쓰는 쪽이 정한다. */
  save(p: Draft): Note {
    const note = draft(this.list(), p);
    this.write([note]);
    return note;
  }

  /**
   * 한 답에 적힌 명령을 함께 반영한다. 있던 노트를 고치거나 지우는 것은 모든 저장이 될 때만 한다. 합쳐 적은 노트가 거절됐는데 원래 노트만 사라지는 일을 막는다.
   * 저장 하나라도 안 되면 잃을 것이 없는 새 노트만 저장한다. broken: 읽지 못한 명령이 있다. 그것이 저장이었을 수 있다.
   */
  apply(changes: Change[], broken = false): Applied {
    const disk = this.list(), exists = (c: Change): boolean => disk.some((n) => n.key === keyOf(c));
    let { notes, refused, failed } = plan(disk, changes), kept: Change[] = [], run = changes;
    if (broken || refused.length) {
      const stuck = refused.filter((r) => exists(r.change));
      kept = changes.filter((c, i) => exists(c) && !stuck.some((r) => r.change === c) && !changes.slice(i + 1).some((x) => keyOf(x) === keyOf(c)));
      ({ notes, refused, failed } = plan(disk, run = changes.filter((c) => !exists(c))));
      refused.unshift(...stuck);
    }
    const put = notes.filter((n) => !disk.includes(n)), gone = disk.filter((n) => !notes.some((x) => x.key === n.key)), changed = put.map((n) => n.key);
    try { this.write(put); } catch (e) {
      const why = errorText(e), lost = run.filter((c) => c.do === 'memory.save' && !refused.some((r) => r.change === c));
      return { refused: [...refused, ...lost.map((change) => ({ change, why }))], failed, kept: [...kept, ...run.filter((c) => c.do === 'memory.forget' && exists(c))], changed: [] };
    }
    for (const n of gone) {
      try { unlinkSync(this.file(n.key)); changed.push(n.key); } catch (e) { failed.push({ change: run.findLast((c) => keyOf(c) === n.key)!, why: errorText(e) }); }
    }
    return { refused, failed, kept, changed };
  }

  /** 모두 쓰거나 하나도 쓰지 않는다. 디스크가 차는 것은 있던 파일을 바꾸기 전에 드러난다. */
  private write(notes: Note[]): void {
    if (!notes.length) return;
    mkdirSync(this.dir, { recursive: true });
    const files = notes.map((n) => { const file = this.file(n.key); return { n, file, tmp: `${file}.${process.pid}.tmp`, old: existsSync(file) && statSync(file).isFile() ? readFileSync(file) : null }; });
    files.sort((a, b) => Number(!!a.old) - Number(!!b.old)); // 새 노트부터 써야 도중에 꺼져도 옮겨 적은 내용이 남는다
    const done: typeof files = [];
    try {
      for (const { n, tmp } of files) writeFileSync(tmp, `---\ntype: ${n.type}\ndescription: ${n.description}\n---\n\n${n.body}\n`, { mode: 0o600 });
      for (const f of files) { renameSync(f.tmp, f.file); done.push(f); }
    } catch (e) {
      for (const f of done) {
        try { if (f.old) writeAtomic(f.file, f.old); else unlinkSync(f.file); } catch { /* 나머지는 되돌린다 */ }
      }
      throw e;
    } finally { for (const f of files) rmSync(f.tmp, { force: true }); }
  }

  forget(key: string): void {
    if (!this.get(key)) throw new HttpError(404, `없는 기억입니다: ${key}`);
    unlinkSync(this.file(key));
  }

  private file(key: string): string {
    // macOS에서 만든 파일 이름은 NFD일 수 있다.
    const found = existsSync(this.dir) && readdirSync(this.dir).find((f) => f.normalize('NFC') === `${key}.md`);
    return join(this.dir, found || `${key}.md`);
  }

  /** 총괄에게 알리는 지금 사용량 한 줄 */
  usage(): string { return usageText(this.list()); }

  /** 새 세션의 앞부분에 싣는 스냅샷. 사람이 파일을 늘려 예산을 넘으면 빠진 수를 알린다. */
  snapshot(): string {
    const notes = this.list(), usage = `Usage: ${usageText(notes)}`;
    if (!notes.length) return `${usage}\n\n(empty)`;
    let left = RULE_BYTES;
    const full: string[] = [], index: string[] = [];
    for (const n of notes.filter((x) => x.type === 'rule')) {
      const t = ruleText(n);
      if (bytes(t) < left) { left -= bytes(t) + 1; full.push(t); } else index.push(line(n));
    }
    index.push(...notes.filter((x) => x.type !== 'rule').map(line));
    let room = INDEX_BYTES;
    const kept = index.filter((l) => (room -= bytes(l) + 1) >= 0);
    return [
      usage,
      full.length ? `Rules (complete):\n${full.join('\n')}` : '',
      kept.length ? `Other notes (one line each, read the body with memory.read):\n${kept.join('\n')}` : '',
      kept.length < index.length ? `${index.length - kept.length} more notes do not fit; merge or forget old ones.` : '',
    ].filter(Boolean).join('\n\n');
  }

  marks(): Record<string, string> {
    return Object.fromEntries(this.list().map((n) => [n.key, sha256(`${n.type}\n${n.description}\n${n.body}`).slice(0, 12)]));
  }

  /** 이 대화가 마지막으로 본 뒤 밖에서 바뀐 것만 적는다. 앞부분은 건드리지 않는다. */
  changes(seen: Record<string, string>): string[] {
    const now = this.marks(), notes = this.list();
    const out = notes.filter((n) => seen[n.key] !== now[n.key]).map((n) => `${seen[n.key] ? 'changed' : 'added'}: ${n.type === 'rule' ? ruleText(n) : line(n).slice(2)}`);
    for (const key of Object.keys(seen)) if (!now[key]) out.push(`removed: ${key}`);
    return out;
  }
}
