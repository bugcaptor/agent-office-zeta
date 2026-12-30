import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { bytes, clip, HttpError, sha256, writeAtomic } from '../util.ts';

export const NOTE_TYPES = ['rule', 'decision', 'fact', 'reference'] as const;
export type NoteType = (typeof NOTE_TYPES)[number];
export interface Note { key: string; type: NoteType; description: string; body: string; updatedAt: number }

export const NOTE_BYTES = 4 * 1024;
export const RULE_BYTES = 8 * 1024;
export const INDEX_BYTES = 6 * 1024;
const DESCRIPTION = 160;

const KEY = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,59}$/u;
const line = (n: Note): string => `- ${n.key} (${n.type}): ${n.description}`;
const ruleText = (n: Note): string => `### ${n.key}\n${n.body}`;
const total = (texts: string[]): number => texts.reduce((sum, t) => sum + bytes(t) + 1, 0);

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
    const description = clip(String(p.description ?? old?.description ?? body.split('\n')[0]).replace(/\s+/g, ' ').trim(), DESCRIPTION);
    const note: Note = { key, type, description, body, updatedAt: Date.now() };
    const others = this.list().filter((n) => n.key !== key);
    const [size, limit, what] = type === 'rule'
      ? [total([...others.filter((n) => n.type === 'rule'), note].map(ruleText)), RULE_BYTES, '규칙 전문']
      : [total([...others.filter((n) => n.type !== 'rule'), note].map(line)), INDEX_BYTES, '기억 목차'];
    if (size > limit) throw new HttpError(409, `${what}이 ${size}/${limit}바이트가 되어 저장하지 않았습니다. 오래된 노트를 합치거나 지운 뒤 다시 저장하세요.`);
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

  /** 새 세션의 앞부분에 싣는 스냅샷. 사람이 파일을 늘려 예산을 넘으면 빠진 수를 알린다. */
  snapshot(): string {
    const notes = this.list();
    if (!notes.length) return '(empty)';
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
