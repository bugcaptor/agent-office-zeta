const formats = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mp3: 'audio/mpeg', wav: 'audio/wav',
  ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
};
export const MAX_MEDIA = 100 * 1024 * 1024;
export const MEDIA_ACCEPT = Object.keys(formats).map((ext) => `.${ext}`).join(',');
export function mimeOf(name) {
  const dot = name.lastIndexOf('.'), ext = name.slice(dot + 1).toLowerCase();
  return dot > 0 && Object.hasOwn(formats, ext) ? formats[ext] : null;
}
export const projectKey = /^prj_[0-9a-f]{12}$/;
export const mediaKey = /^[0-9a-f]{32}$/;
/** 형식을 가리지 않는 파일 이름. 경로, 제어 문자, 글자 방향을 바꾸는 문자와 숨김 파일이 되는 이름은 없다. */
export const plainName = (name) => name.length <= 64 && /^[\p{L}\p{N}\p{M} _.,()'&+-]+$/u.test(name) && !/^[. ]|[. ]$/.test(name);
export const safeName = (name) => name.length <= 64 && /^[\p{L}\p{N}\p{M} _.,()'&+-]+$/u.test(name) && !!mimeOf(name);
/** 미디어로 확인하지 못한 시안의 형식. 브라우저에서 열지 않고 내려받기만 한다. */
export const FILE_MIME = 'application/octet-stream';
export const mediaPath = (pid, id, name) => `/api/projects/${pid}/media/${id}/${encodeURIComponent(name)}`;
/** 작업자와 총괄이 낸 시안. 사람이 올린 파일과 달리 보존 기간이 있어 나중에 사라질 수 있다. */
export const artifactPath = (pid, key, name) => `/api/projects/${pid}/artifacts/${key}/${encodeURIComponent(name)}`;

const DATA_MAX = 1024 * 1024;
const dataImage = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
const picture = /^\/api\/characters\/(chr_[a-f0-9]{12})\/(avatar(?:\?v=[\w-]{1,80})?|drafts\/run_[a-f0-9]{12})$/;
const STATIC = new Map([['/default-avatar.jpg', 'image/jpeg'], ['/icon.svg', 'image/svg+xml']]);
export function mediaSource(href, pid, image) {
  if (image && href.length <= DATA_MAX && href.startsWith('data:')) {
    const m = dataImage.exec(href);
    if (m && m[2].length % 4 === 0) return { url: href, kind: 'image', mime: m[1].toLowerCase(), size: m[2].length / 4 * 3 - (m[2].endsWith('==') ? 2 : Number(m[2].endsWith('='))) };
  }
  if (href.length > 512 || /[\s\\]/.test(href)) return null;
  if (STATIC.has(href)) return { url: href, name: href.slice(1), kind: 'image', mime: STATIC.get(href), link: href };
  const photo = picture.exec(href);
  if (photo) return { url: href, name: photo[2].split('?')[0].split('/').at(-1), kind: 'image', head: true, link: href };
  const m = /^\/api\/projects\/(prj_[a-f0-9]{12})\/(media|artifacts)\/([a-f0-9]{32})\/([^/?#]+)$/.exec(href);
  if (!m || m[1] !== pid) return null;
  let name;
  try { name = decodeURIComponent(m[4]); } catch { return null; }
  if (!safeName(name)) return null;
  const artifact = m[2] === 'artifacts', url = (artifact ? artifactPath : mediaPath)(m[1], m[3], name), mime = mimeOf(name);
  // SVG는 이미지 컨텍스트에서만 표시하고 탐색 링크를 만들지 않는다.
  return { url, name, mime, kind: mime.split('/')[0], head: true, ...(mime !== 'image/svg+xml' ? { link: url } : {}), ...(artifact ? { artifact: m[3], download: `${url}?download=1` } : {}) };
}

export function webLink(href) {
  if (!/^https?:\/\//i.test(href) || /[\s\\\u0000-\u001f\u007f]/.test(href)) return null;
  try { const url = new URL(href); return url.username || url.password ? null : url; } catch { return null; }
}
