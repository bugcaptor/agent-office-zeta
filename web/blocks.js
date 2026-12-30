const BLOCK = /^ {0,3}```(aoz|summary)\s*$/;
/** 요약 안에도 코드 블록이 있을 수 있다. 다음 명령 블록 앞에서, 안쪽 코드를 닫는 것이 아닌 마지막 닫는 줄을 찾는다. */
function summaryEnd(lines, start) {
  let end = -1, inner = 0;
  for (let i = start + 1; i < lines.length && !BLOCK.test(lines[i]); i++) {
    const mark = /^\s*```(.*)$/.exec(lines[i]);
    if (!mark) continue;
    if (mark[1].trim()) inner++; else if (inner) inner--; else end = i;
  }
  return end;
}

/**
 * 답을 줄 단위로 읽어 명령(aoz, summary) 블록과 나머지 글을 가른다. 허브와 화면이 함께 쓴다.
 * 줄 맨 앞에서 시작하고 다른 코드 블록 안이 아닌 것만 명령이다. 예시로 감싼 것은 글로 남는다.
 * skipped: 진짜 명령일 수도 있는데 떼어 내지 않은 aoz 블록의 수. 모델에게 알려야 한다.
 * open: 닫지 않은 코드 블록 안에서 글이 끝났는지
 */
export function blocks(text) {
  const parts = [], stack = [], all = text.split('\n');
  let kind = 'text', lines = [], end = -1, skipped = 0, wrapped = 0;
  const flush = (next) => { if (kind !== 'text' || lines.length) parts.push({ kind, text: lines.join('\n') }); kind = next; lines = []; };
  for (const [i, line] of all.entries()) {
    const block = BLOCK.exec(line)?.[1];
    if (kind !== 'text') {
      if (block) { flush(block); if (block === 'summary') end = summaryEnd(all, i); } // 닫는 줄을 빠뜨리고 다음 블록을 열었다
      else if (kind === 'summary' ? i === end : /^\s*```/.test(line)) flush('text');
      else lines.push(line);
      continue;
    }
    // 목록이나 인용 안에서 시작한 것도 코드 블록이다.
    const [, before = '', mark = '', rest = ''] = /^(.*?)(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    const list = !/^[\s>]*$/.test(before), info = rest.trim(), fence = !!mark && /^[\s>*+\-\d.)]*$/.test(before) && !(mark[0] === '`' && info.includes('`')), aoz = (fence ? /^aoz\s*($|[{[]|\w+$)/i : /^aoz\s*($|[{[])/).test(info);
    if (stack.length && stack[0].quote && !/^\s*>/.test(line)) stack.length = 0; // 인용이 끝나면 그 안의 코드도 끝난다
    const top = stack.at(-1);
    if (top) {
      if (block && stack[0].deep) skipped++; else if (aoz) wrapped++; // 들여쓴 코드 블록 안에 들여쓰지 않은 명령이 있으면 앞이 닫히지 않은 것이다
      if (fence && mark[0] === top.mark[0] && mark.length >= top.mark.length) {
        // 이름이 있거나, 목록 줄에서 시작하거나, 더 긴 표시는 닫는 것이 아니라 겹쳐 연 것으로 본다.
        if (info || list || mark.length > top.mark.length) stack.push({ mark, quote: top.quote }); else stack.pop();
      }
    } else if (block) { flush(block); if (block === 'summary') end = summaryEnd(all, i); continue; } else {
      const quote = before.includes('>');
      if (aoz && !quote) skipped++; // 글 뒤나 목록 안에 쓴 것은 예시인지 알 수 없다
      if (fence || (aoz && !info.includes('`'))) stack.push({ mark, quote, deep: /^( {4}|\t)/.test(before) });
    }
    lines.push(line);
  }
  flush('text');
  // 코드 블록의 짝이 맞지 않으면 그 안에 든 것이 예시인지 알 수 없다.
  return { parts, skipped: skipped + (stack.length ? wrapped : 0), open: stack.length > 0 };
}
