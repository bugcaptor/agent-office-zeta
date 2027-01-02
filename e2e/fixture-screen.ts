import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureScreenshot as real, type Screenshot } from '../src/device/screenshot.ts';

/**
 * 시험의 데몬이 진짜 화면을 찍지 않게 한다. `node --import`로 미리 실으면 기기가 부르는 캡처가 이 대역으로 바뀐다.
 * 캡처 모듈은 진짜이고 OS의 도구만 데몬마다 따로 둔 셸 스크립트다. 제품에는 도구를 바꿀 길이 없다.
 */
const folder = (data: string): string => `${data}-screen`;
registerHooks({ resolve: (specifier, context, next) => {
  const found = next(specifier, context);
  return found.url.endsWith('/src/device/screenshot.ts') && context.parentURL?.endsWith('/src/device/device.ts') ? { ...found, url: import.meta.url } : found;
} });
export const captureScreenshot = (): Promise<Screenshot> => {
  const dir = folder(process.env.AOZ_HOME!);
  return real({ platform: 'darwin', temp: () => join(dir, 'temp'), env: () => ({ PATH: '/usr/bin:/bin', HOME: dir }),
    find: (name) => { const file = join(dir, 'bin', basename(name)); return existsSync(file) ? file : null; } });
};

export const standIn = (env: NodeJS.ProcessEnv): void => { env.NODE_OPTIONS = `--import=${pathToFileURL(import.meta.filename)}`; };

/** 데몬 하나의 대역 화면. data는 그 데몬의 데이터 폴더이고, 대역의 파일은 그 밖에 둔다. */
export function screen(data: string) {
  const dir = folder(data), at = (name: string): string => join(dir, name), log = at('log');
  for (const name of ['', 'bin', 'temp']) mkdirSync(at(name));
  const tool = (name: string, script: string): void => { writeFileSync(at(`bin/${name}`), `#!/bin/sh\ncd '${dir}' || exit 1\nfor LAST; do :; done\n${script}\n`); chmodSync(at(`bin/${name}`), 0o755); };
  tool('osascript', 'echo "AOZ:$(cat answer)"');
  tool('screencapture', 'echo shot >> log\nwhile [ -e hold ]; do sleep 0.05; done\ncp image "$LAST"');
  writeFileSync(log, ''); writeFileSync(at('answer'), 'ok');
  return {
    dir, temp: at('temp'), hold: at('hold'),
    show: (image: Buffer) => writeFileSync(at('image'), image),
    /** ok, denied, locked */
    answer: (word: string) => writeFileSync(at('answer'), word),
    shots: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length,
  };
}
