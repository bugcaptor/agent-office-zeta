import { blocks } from '../../web/blocks.js';

export interface Action { do: string; [key: string]: unknown }

/** 답에서 aoz·summary 블록을 떼어 낸다. 블록 밖의 글은 그대로 사람에게 보인다. */
export function parseReply(text: string): { body: string; actions: Action[]; errors: string[]; summary: string | null } {
  const actions: Action[] = [], errors: string[] = [];
  let summary: string | null = null;
  const { parts, skipped } = blocks(text);
  const body = parts.map(({ kind, text: inner }) => {
    if (kind === 'text') return inner;
    if (kind === 'summary') { summary = inner.trim(); return ''; }
    const add = (v: any): void => {
      if (Array.isArray(v)) v.forEach(add);
      else if (v && typeof v === 'object' && typeof v.do === 'string') actions.push(v.do === 'message.send' ? { do: 'aoz', run: 'message send', args: v.args ?? { to: v.to, text: v.text } } : v); // 다른 명령처럼 줄여 쓴 것도 받는다
      else errors.push(`"do" is missing: ${JSON.stringify(v).slice(0, 200)}`);
    };
    // 한 줄에 하나가 원칙이지만, 여러 줄로 편 JSON 하나도 받는다.
    try { add(JSON.parse(inner)); return ''; } catch { /* 줄 단위로 읽는다 */ }
    for (const line of inner.split('\n').map((l) => l.trim()).filter(Boolean)) {
      try { add(JSON.parse(line)); } catch { errors.push(`not valid JSON on one line: ${line.slice(0, 4_000)}`); }
    }
    return '';
  }).join('\n');
  if (skipped) errors.push(`${skipped} aoz block(s) in your last message were not run: a block must start on its own line, unindented, and outside any other code block (check that every code block before it is closed). If you meant to run it, send it again; if it was only an example, do nothing`);
  return { body: body.replace(/\n{3,}/g, '\n\n').trim(), actions, errors, summary };
}
