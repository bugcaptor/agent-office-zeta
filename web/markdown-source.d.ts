import type { MediaSource } from './media-source.js';
export function chatMarkdown(text: string, pid: string | undefined, preview: boolean): { html: string; items: Array<MediaSource & { label: string }>; explicit: boolean };
