import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { bytes, clip, HttpError, sha256, writeAtomic } from '../util.ts';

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

  /** 예산을 넘으면 조용히 버리지 않고 거절한다. 무엇을 줄일지는 쓰는 쪽이 정한다. */
  save(p: { key?: unknown; type?: unknown; description?: unknown; body?: unknown }): Note {
    const key = String(p.key ?? '').normalize('NFC').trim();
    if (!KEY.test(key)) throw new HttpError(400, 'key는 글자·숫자·-·_로 60자까지입니다');
    const old = this.get(key);
    const type = (p.type ?? old?.type ?? 'fact') as NoteType;
    if (!NOTE_TYPES.includes(type)) throw new HttpError(400, `type은 ${NOTE_TYPES.join(', ')} 중 하나입니다`);
    const body = String(p.body ?? old?.body ?? '').trim();
    if (!body) throw new HttpError(400, 'body가 비어 있습니다');
    if (bytes(body) > NOTE_BYTES) throw new HttpError(400, `노트는 ${NOTE_BYTES}바이트까지입니다 (지금 ${bytes(body)}). 나누거나 줄이세요.`);
    // 빈 설명은 읽을 때 본문 첫 줄로 바뀌므로, 저장할 때도 그렇게 세어야 사용량이 맞다.
    const oneLine = (s: unknown): string => clip(String(s ?? '').replace(/\s+/g, ' ').trim(), DESCRIPTION);
    const description = oneLine(p.description ?? old?.description) || oneLine(body.split('\n')[0]);
    const note: Note = { key, type, description, body, updatedAt: Date.now() };
    const { used, limit } = measure([...this.list().filter((n) => n.key !== key), note], type === 'rule');
    if (used > limit) throw new HttpError(409, `${type === 'rule' ? '규칙 전문이' : '기억 목차가'} ${used}/${limit}바이트가 되어 저장하지 않았습니다(${used - limit}바이트 초과). 겹치거나 오래된 노트를 합치거나 지운 뒤 다시 저장하세요.`);
    mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.file(key), `---\ntype: ${type}\ndescription: ${description}\n---\n\n${body}\n`);
    return note;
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
