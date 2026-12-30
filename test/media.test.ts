import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byteRange, matchesMedia } from '../src/server/chat-media.ts';
import { chatMarkdown } from '../web/markdown-source.js';
import { mediaPath, mediaSource, safeName } from '../web/media-source.js';

const pid = 'prj_0123456789ab', key = '0123456789abcdef0123456789abcdef';
const video = mediaPath(pid, key, '샘플 (2).webm');

test('명시적이고 같은 프로젝트에 속한 미디어 주소만 미리보기로 바꾼다', () => {
  const data = 'data:image/gif;base64,R0lGODlhAAAA';
  const input = `![이미지](/default-avatar.jpg)\n\n[영상](<${video}>)\n\n![기록](${data})\n\n\`${video}\`\n\n샘플.webm\n\n\`\`\`\n![코드](/default-avatar.jpg)\n\`\`\``;
  const m = chatMarkdown(input, pid, true);
  assert.deepEqual(m.items.map(({ url, kind, label }) => [url, kind, label]), [
    ['/default-avatar.jpg', 'image', '이미지'], [video, 'video', '영상'], [data, 'image', '기록'],
  ]);
  assert.equal(m.items[2].size, 9);
  assert.equal(chatMarkdown('일반 텍스트 /Users/me/sample.png', pid, true).explicit, false);
  assert.equal(chatMarkdown(input, pid, false).items.length, 0, '실시간 미완성 메시지에 플레이어를 만들지 않는다');
  const wrapped = chatMarkdown('[![이미지](/default-avatar.jpg)](https://example.test/)', pid, true);
  assert.equal(wrapped.items[0]?.label, '이미지');
  assert.match(wrapped.html, /<\/a><span data-aoz-preview="0">/, '버튼 자리표시는 링크 밖에 둔다');
  assert.equal(mediaSource(video, 'prj_cba987654321', false), null);
  assert.equal(mediaSource('/api/characters/chr_0123456789ab/avatar?v=a1f0', pid, true)?.kind, 'image');
  assert.equal(mediaSource('/api/characters/chr_0123456789ab/drafts/run_0123456789ab', pid, true)?.kind, 'image');
  for (const path of ['x.png', '/tmp/x.png', 'file:///tmp/x.png', 'https://example.test/x.png', '//example.test/x.png', 'data:image/svg+xml;base64,AAAA',
    mediaPath(pid, key, '../x.png'), mediaPath(pid, key, 'one\\x.png'), mediaPath(pid, key, 'foo.html'), `${video}?extra=1`]) {
    assert.equal(mediaSource(path, pid, true), null, path);
  }
  const svg = mediaSource(mediaPath(pid, key, 'diagram.svg'), pid, true);
  assert.equal(svg?.mime, 'image/svg+xml'); assert.equal(svg?.link, undefined);
  assert.equal(safeName('a/../picture.png'), false);
  assert.equal(mediaSource(`data:image/gif;base64,${'A'.repeat(1024 * 1024)}`, pid, true), null);
});

test('원문 HTML과 외부 미디어는 자동 요청이 없는 글 또는 명시적 링크가 된다', () => {
  const src = 'https://example.test/media.png';
  const m = chatMarkdown(`![외부](${src})\n\n<video poster="${src}"></video>\n\n[위험](javascript:example)\n\n[별도 링크](https://example.test/a)`, pid, true);
  assert.deepEqual(m.items, []);
  assert.match(m.html, /외부 이미지 열기/);
  assert.match(m.html, /rel="noopener noreferrer"/);
  assert.match(m.html, /&lt;video/);
  assert.doesNotMatch(m.html, /<(video|img|svg)\b|href="javascript:/);
  assert.doesNotMatch(chatMarkdown('![사용 불가](sandbox:/mnt/data/a.png)', pid, true).html, /href=|src=/);
});

test('메타데이터 및 재생 탐색을 위한 단일 범위와 MIME 확인', () => {
  assert.equal(byteRange(undefined, 10), null);
  assert.equal(byteRange('bytes=0-2,7-9', 10), null);
  assert.deepEqual(byteRange('bytes=2-20', 10), [2, 9]);
  assert.deepEqual(byteRange('bytes=2-', 10), [2, 9]);
  assert.deepEqual(byteRange('bytes=-2', 10), [8, 9]);
  assert.deepEqual(byteRange('bytes=-99', 10), [0, 9]);
  assert.equal(byteRange('bytes=5-2', 10), false);
  assert.equal(byteRange('bytes=10-', 10), false);
  assert.equal(byteRange('bytes=-0', 10), false);
  assert.equal(matchesMedia(Buffer.from('GIF89a'), 'image/gif'), true);
  assert.equal(matchesMedia(Buffer.from('RIFF0000WAVE'), 'audio/wav'), true);
  assert.equal(matchesMedia(Buffer.from([26, 69, 223, 163]), 'video/webm'), true);
  assert.equal(matchesMedia(Buffer.from('<?xml version="1.0"?><svg />'), 'image/svg+xml'), true);
  assert.equal(matchesMedia(Buffer.from('<html><svg />'), 'image/svg+xml'), false);
  assert.equal(matchesMedia(Buffer.from('<html>'), 'image/png'), false);
});
