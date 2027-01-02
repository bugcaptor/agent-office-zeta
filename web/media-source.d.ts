export const MAX_MEDIA: number;
export const MEDIA_ACCEPT: string;
export const projectKey: RegExp;
export const mediaKey: RegExp;
export const mimeOf: (name: string) => string | null;
export const plainName: (name: string) => boolean;
export const safeName: (name: string) => boolean;
export const FILE_MIME: string;
export const mediaPath: (pid: string, id: string, name: string) => string;
export const artifactPath: (pid: string, key: string, name: string) => string;
export interface MediaSource { url: string; name?: string; kind: 'image' | 'video' | 'audio'; mime?: string; size?: number; head?: boolean; link?: string; artifact?: string; download?: string }
export function mediaSource(href: string, pid: string | undefined, image: boolean): MediaSource | null;
export function webLink(href: string): URL | null;
