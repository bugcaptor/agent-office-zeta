import { createPrivateKey, sign } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { bounded, DATA_EPOCH, MAX_BUNDLE, PACKAGE, safePath, sha, stable, type Manifest } from '../src/update/release.ts';

/** No Git, registry, network, or lifecycle hooks here. Supply a reviewed export with locked production dependencies. */
function build(args: string[]): void {
  if (args.length !== 4) throw new Error('node scripts/update-release.ts <reviewed-export> <vX.Y.Z> <private-key.pem> <new-output-dir>');
  const root = realpathSync(args[0]), tag = args[1], out = resolve(args[3]);
  const privateFile = realpathSync(args[2]);
  if (privateFile.startsWith(root + sep)) throw new Error('서명 개인키는 내보낸 소스 밖에 두세요');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const util = readFileSync(join(root, 'src/util.ts'), 'utf8');
  if (pkg.name !== PACKAGE || !stable(pkg.version) || tag !== `v${pkg.version}` || lock.version !== pkg.version ||
      lock.packages?.['']?.version !== pkg.version || !util.includes(`export const VERSION = '${pkg.version}';`)) throw new Error('릴리스 태그, 패키지, 잠금 파일과 실행 버전이 일치해야 합니다');
  const key = createPrivateKey(bounded(privateFile, 4096));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 개인키가 필요합니다');
  const paths = new Map<string, string>();
  let chars = 0;
  const walk = (name: string): void => {
    if (!['bin', 'src', 'web'].includes(name) && !safePath(name)) throw new Error(`지원하지 않는 경로: ${name}`);
    const file = join(root, name), st = lstatSync(file);
    if (st.isDirectory()) {
      for (const child of readdirSync(file)) if (child !== 'node_modules') walk(`${name}/${child}`); // nested dependencies are listed by the lockfile
    } else if (st.isFile() && !/\.(?:node|dll|dylib|so)$/i.test(name)) {
      chars += 4 * Math.ceil(st.size / 3) + name.length + 8;
      if (chars > MAX_BUNDLE || paths.size >= 10_000 || paths.has(name)) throw new Error('배포 파일 한도 또는 중복 경로');
      paths.set(name, bounded(file, MAX_BUNDLE).toString('base64'));
    } else throw new Error(`심볼릭 링크, 특수 또는 네이티브 파일은 배포할 수 없습니다: ${name}`);
  };
  for (const dir of ['bin', 'src', 'web', 'package.json']) walk(dir);
  for (const [name, p] of Object.entries<any>(lock.packages)) {
    if (!name || p.dev === true) continue;
    if (!name.startsWith('node_modules/') || p.link) throw new Error(`링크 또는 로컬 의존성은 배포할 수 없습니다: ${name}`);
    const installed = JSON.parse(readFileSync(join(root, name, 'package.json'), 'utf8'));
    if (installed.version !== p.version) throw new Error(`잠금 파일과 설치 버전이 다릅니다: ${name}`);
    walk(name);
  }
  const bundle = Buffer.from(JSON.stringify([...paths].sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)));
  if (bundle.length > MAX_BUNDLE) throw new Error('업데이트 묶음 한도를 넘었습니다');
  const issuedAt = Date.now();
  const manifest = Buffer.from(JSON.stringify({ package: PACKAGE, channel: 'stable', format: 1, dataEpoch: DATA_EPOCH, version: pkg.version, issuedAt,
    expiresAt: issuedAt + 30 * 24 * 60 * 60 * 1000, bytes: bundle.length, sha256: sha(bundle) } satisfies Manifest));
  mkdirSync(out, { mode: 0o700 });
  for (const [name, data] of [['bundle.json', bundle], ['manifest.sig', sign(null, manifest, key)], ['manifest.json', manifest]] as const)
    writeFileSync(join(out, name), data, { flag: 'wx', mode: 0o600 });
  console.log(`${tag} ${sha(bundle)} (${bundle.length} bytes)`);
}

try { build(process.argv.slice(2)); }
catch (e) { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; }
