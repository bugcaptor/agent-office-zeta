import { Marked } from 'marked';
import { mediaSource, mimeOf, webLink } from './media-source.js';

const escape = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const anchor = (href, label) => `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;

/** 본문의 명시적인 마크다운만 해석한다. HTML, 일반 경로, 외부 주소를 미디어 요청으로 바꾸지 않는다. */
export function chatMarkdown(text, pid, preview) {
  const items = [];
  let explicit = false, linkedImages = null;
  function item(source, label) {
    explicit = true;
    if (!preview) return source.link ? anchor(source.link, escape(label)) : `<span>${escape(label)} (대화에서 미리보기)</span>`;
    return `<span data-aoz-preview="${items.push({ ...source, label }) - 1}"></span>`;
  }
  const marked = new Marked({ gfm: true, breaks: true, renderer: {
    // 원문 HTML은 DOM에 보내기 전부터 일반 텍스트로 취급한다 (srcset, poster, SVG 등 포함).
    html: ({ text }) => escape(text),
    image({ href, text: alt }) {
      const source = mediaSource(href, pid, true);
      const label = alt || source?.name || '이미지';
      if (linkedImages) {
        if (source) linkedImages.push({ source, label });
        return escape(label);
      }
      if (source) return item(source, label);
      explicit = true;
      const url = webLink(href);
      return url ? anchor(url.href, `${escape(label)} (외부 이미지 열기)`) : `<span>${escape(label)} (미리보기 없음)</span>`;
    },
    link({ href, text: label, tokens }) {
      const source = mediaSource(href, pid, false);
      if (source) return item(source, label || source.name || '이미지');
      // 링크가 이미지를 감싸면 이미지는 링크 밖에 표시해 버튼을 중첩하지 않는다.
      const nested = [];
      linkedImages = nested;
      let content;
      try { content = this.parser.parseInline(tokens); } finally { linkedImages = null; }
      const url = webLink(href);
      const link = url ? anchor(url.href, content) : /^mailto:[^\s<>]+$/i.test(href) ? anchor(href, content) : nested.length ? '' : content;
      const unserved = !url && !nested.length && /^(?:\/(?!\/)|file:|sandbox:)/i.test(href) && mimeOf(href);
      if (unserved) explicit = true;
      return link + (unserved ? ' (미리보기 없음)' : '') + nested.map(({ source, label }) => item(source, label)).join('');
    },
  } });
  const html = marked.parse(text);
  return { html, items, explicit };
}
