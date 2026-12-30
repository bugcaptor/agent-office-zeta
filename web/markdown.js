import { h } from 'preact';
import { useMemo } from 'preact/hooks';
import DOMPurify from 'dompurify';
import { chatMarkdown } from './markdown-source.js';
import { MediaPreview, useMedia } from './media.js';

const SAFE = {
  ALLOWED_TAGS: ['a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'],
  ALLOWED_ATTR: ['href', 'target', 'rel', 'align', 'start', 'data-aoz-preview'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
};

export function Markdown({ text, plain = false, previews = true }) {
  const scope = useMedia(), pid = scope?.pid, canPreview = !!scope && previews;
  return useMemo(() => {
    const parsed = chatMarkdown(text, pid, canPreview);
    if (plain && !parsed.explicit) return h('div', { class: 'plain-message' }, text);
    const fragment = DOMPurify.sanitize(parsed.html, SAFE);
    function node(n, i) {
      if (n.nodeType === 3) return n.data;
      if (n.nodeType !== 1) return null;
      const tag = n.getAttribute('data-aoz-preview'), item = tag !== null && parsed.items[Number(tag)];
      if (item) return h(MediaPreview, { item, key: `${tag}:${item.url}` });
      return h(n.localName, { ...Object.fromEntries([...n.attributes].map((a) => [a.name, a.value])), key: i }, [...n.childNodes].map(node));
    }
    return h('div', { class: 'md' }, [...fragment.childNodes].map(node));
  }, [text, pid, plain, canPreview]);
}
