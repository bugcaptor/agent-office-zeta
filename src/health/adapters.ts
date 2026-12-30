import type { CliId } from '../cli/types.ts';
import type { ProbeRun } from './local-process.ts';

type Exit = Extract<ProbeRun, { state: 'exited' }>;
export type ProbeFailure = Exclude<ProbeRun['state'], 'exited'> | 'command-failed' | 'update-required';
export type VersionStatus = { state: 'known'; version: string } | { state: 'unknown' | 'unsupported' | 'not-checked' | ProbeFailure };
export type AuthStatus = { state: 'reported-present' | 'signed-out' | 'expired' | 'invalid' | 'unknown' | 'unsupported' | 'not-checked' | ProbeFailure };

// Only a bounded numeric release and conventional numeric prereleases can leave this module.
// In particular no arbitrary build suffix, banner, path, log line or account detail is returned.
const RELEASE = '\\d{1,6}\\.\\d{1,6}\\.\\d{1,6}(?:-(?:alpha|beta|rc|dev)(?:\\.?\\d{1,6})?)?';
export function safeRelease(value: unknown): string | undefined {
  return typeof value === 'string' && new RegExp(`^${RELEASE}(?![\\s\\S])`).test(value) ? value : undefined;
}
const VERSIONS: Record<CliId, RegExp> = {
  codex: new RegExp(`^codex(?:-cli)?[ \\t]+v?(${RELEASE})$`, 'i'),
  claude: new RegExp(`^v?(${RELEASE})[ \\t]+\\(Claude Code\\)$`, 'i'),
  pi: new RegExp(`^(?:pi[ \\t]+)?v?(${RELEASE})$`, 'i'),
  agy: new RegExp(`^(?:(?:agy|Antigravity(?: CLI)?)(?: version)?[ \\t:]+)?v?(${RELEASE})$`, 'i'),
};
const unsupported = /^(?:error: )?(?:unexpected argument ['"](?:auth|status)['"] found|unrecognized subcommand ['"](?:auth|status)['"]|unknown (?:command|subcommand|option)(?::| )\s*['"]?(?:auth|status|--version)['"]?)[.!]?[ \t]*$/i;
const temporary = /^(?:error: )?(?:service (?:is )?(?:temporarily unavailable|unavailable)|too many requests|network error|request timed out|connection (?:timed out|reset|refused)|(?:HTTP )?(?:429 Too Many Requests|50[234] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)))(?:[. :]|$)/i;
const expired = /^(?:error: )?(?:(?:your )?(?:session|(?:(?:access|refresh|oauth|auth) )?token) (?:has expired|is expired|expired)|(?:your )?(?:session|authentication) expired)(?:[. :,]|$)/i;
const invalid = /^(?:error: )?(?:(?:invalid|revoked) (?:api key|(?:(?:access|refresh|oauth|auth) )?token)|(?:api key|token) (?:is invalid|was revoked)|invalid_grant)(?:[. :,]|$)/i;
const lines = ({ stdout, stderr }: Exit): string[] => `${stdout}\n${stderr}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
// Positive, product-specific *blocking* wording only, not a generic upgrade suggestion or the
// existence of a newer build. There is no guaranteed machine-readable signal on these probes.
function requiresUpdate(backend: CliId, text: string[]): boolean {
  if (backend !== 'codex' && backend !== 'claude') return false;
  const name = backend === 'codex' ? 'Codex(?: CLI)?' : 'Claude Code';
  const required = new RegExp(`^(?:Error: )?(?:(?:This|Your) version of ${name}(?: \\(${RELEASE}\\))? is no longer supported|${name} version v?${RELEASE} is no longer supported|(?:An? )?update (?:of|for) ${name} is required)(?:[.!]|$)`, 'i');
  return text.some((line) => required.test(line));
}

export function parseVersion(backend: CliId, run: ProbeRun): VersionStatus {
  if (run.state !== 'exited') return { state: run.state };
  const text = lines(run);
  if (run.code !== 0) {
    if (requiresUpdate(backend, text)) return { state: 'update-required' };
    if (text.some((line) => temporary.test(line))) return { state: 'temporary-failure' };
    if (text.some((line) => unsupported.test(line))) return { state: 'unsupported' };
    return { state: 'command-failed' };
  }
  const versions = new Set(text.map((line) => VERSIONS[backend].exec(line)?.[1]).filter((v): v is string => !!v));
  return versions.size === 1 ? { state: 'known', version: [...versions][0] } : { state: 'unknown' };
}

export const authArgs = {
  codex: ['login', 'status'],
  claude: ['auth', 'status'],
  pi: undefined,
  agy: undefined,
} as const satisfies Record<CliId, readonly string[] | undefined>;

export function parseAuth(backend: CliId, run: ProbeRun): AuthStatus {
  if (!authArgs[backend]) return { state: 'unsupported' };
  if (run.state !== 'exited') return { state: run.state };
  if (run.code === null) return { state: 'command-failed' };
  const text = lines(run);
  if (run.code !== 0 && requiresUpdate(backend, text)) return { state: 'update-required' };
  if (text.some((line) => expired.test(line))) return { state: 'expired' };
  if (text.some((line) => invalid.test(line))) return { state: 'invalid' };
  if (text.some((line) => temporary.test(line))) return { state: 'temporary-failure' };
  if (run.code !== 0 && text.some((line) => unsupported.test(line))) return { state: 'unsupported' };
  if (backend === 'codex') {
    const absent = text.some((line) => /^(?:Error: )?Not logged in\.?$/i.test(line));
    const present = text.some((line) => /^Logged in using (?:ChatGPT|an API key|an access token)(?:(?:[ \t]*[-–:][ \t]*).+)?$/i.test(line));
    if (present && !absent && run.code === 0) return { state: 'reported-present' };
    if (absent && !present && run.code === 1) return { state: 'signed-out' };
  } else {
    // `claude auth status` defaults to JSON. Email, org ID, subscription, etc. are discarded.
    try {
      const status = JSON.parse(run.stdout);
      if (status && !Array.isArray(status) && typeof status === 'object' && !status.error) {
        if (status.loggedIn === true && run.code === 0) return { state: 'reported-present' };
        if (status.loggedIn === false && run.code === 1) return { state: 'signed-out' };
      }
    } catch { /* unrecognized output */ }
  }
  return run.code === 0 || run.code === 1 ? { state: 'unknown' } : { state: 'command-failed' };
}