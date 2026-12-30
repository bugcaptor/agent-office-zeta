import { CLI_IDS, type BackendId, type CliId } from '../cli/types.ts';
import { authArgs, parseAuth, parseVersion, safeRelease, type AuthStatus, type VersionStatus } from './adapters.ts';
import { createLocalLocator, executeLocalProbe, type LocalDiscoveryOptions, type LocateCli, type Location, type ProbeCommand, type ProbeExecutor, type ProbeRun } from './local-process.ts';

export type { AuthStatus, VersionStatus } from './adapters.ts';
export type { LocalDiscoveryOptions, LocateCli, Location, ProbeCommand, ProbeExecutor, ProbeRun } from './local-process.ts';

export interface ProbeOptions {
  /** Per command, 3s by default. Clamped to 50ms–20s. */
  readonly timeoutMs?: number;
  /** Extra attempts, 0 by default, at most 3. Never retries updates or opt-in checks. */
  readonly retries?: number;
  /** On a retry use fresh discovery (default: true). Also retries missing/vanished binaries. */
  readonly rediscover?: boolean;
  /** Delay between attempts, 250ms by default, at most 5s. */
  readonly retryDelayMs?: number;
}
export interface CliHealthReport {
  readonly kind: 'cli';
  readonly backend: CliId;
  readonly installation: Location['state'];
  readonly version: VersionStatus;
  /** A local CLI report, never proof that a remote credential or model request works. */
  readonly auth: AuthStatus;
  readonly update: { requirement: 'required'; observedIn: 'version' | 'auth'; latest: 'not-checked' }
    | { requirement: 'unknown' | 'unsupported'; latest: 'not-checked' };
  readonly recovery: 'manual' | 'claude-native-update';
  readonly attempts: number;
}
export interface ApiHealthReport {
  readonly kind: 'api';
  readonly backend: 'openrouter';
  readonly installation: 'unsupported';
  readonly version: { state: 'unsupported' };
  /** Optional presence metadata from the device, not an auth check or a read of its secret store. */
  readonly configuration: 'configured' | 'not-configured' | 'unknown';
  readonly auth: { state: 'unsupported' };
  readonly update: { requirement: 'unsupported'; latest: 'unsupported' };
  readonly recovery: 'manual';
  readonly attempts: 0;
}
export type HealthReport = CliHealthReport | ApiHealthReport;

export type OptInAction = 'remote-version' | 'remote-auth' | 'ai-test' | 'update';
/** Both objects must be built by the trusted caller after checking device policy and user consent. */
export interface HealthApproval {
  readonly allowed: boolean;
  readonly consent: { readonly confirmed: boolean; readonly backend: BackendId; readonly action: OptInAction };
}
export interface OptInChecks {
  readonly latestVersion?: (backend: CliId) => Promise<string | undefined>;
  readonly validateAuth?: (backend: BackendId) => Promise<'valid' | 'invalid' | 'expired' | 'unknown'>;
  readonly testAi?: (backend: BackendId) => Promise<'passed' | 'failed' | 'unknown'>;
}
type GateFailure = { state: 'denied' | 'unsupported' | 'unknown' };
export type RemoteVersionResult = GateFailure | { state: 'known'; version: string };
export type RemoteAuthResult = GateFailure | { state: 'valid' | 'invalid' | 'expired' };
export type AiTestResult = GateFailure | { state: 'passed' | 'failed' };
export type UpdateResult = { state: 'denied' | 'completed' | 'command-failed' | Exclude<ProbeRun['state'], 'exited'> }
  | { state: 'manual'; reason: 'no-supported-updater' | 'unverified-installation' };

export interface HealthDependencies extends LocalDiscoveryOptions {
  /** Test doubles or integrations from the local trusted composition root only. */
  readonly locate?: LocateCli;
  readonly execute?: ProbeExecutor;
  /** No built-in network/AI implementation. These callbacks own their service allowlist and timeout. */
  readonly optIn?: OptInChecks;
  readonly openRouterConfigured?: () => boolean | undefined;
}
const allowed = (backend: BackendId, action: OptInAction, approval?: HealthApproval): boolean =>
  approval?.allowed === true && approval.consent?.confirmed === true &&
  approval.consent.backend === backend && approval.consent.action === action;
const isCli = (backend: BackendId): backend is CliId => (CLI_IDS as readonly BackendId[]).includes(backend);
const bounded = (n: number | undefined, fallback: number, min: number, max: number) =>
  typeof n === 'number' && Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
const retryable = (state: VersionStatus['state'] | AuthStatus['state']) => state === 'timeout' || state === 'temporary-failure' || state === 'launch-failed';

/** Device-local service; no scheduler, RPC routes, credentials or reports stored here. */
export function createCliHealth(deps: HealthDependencies = {}) {
  const discover = deps.locate ?? createLocalLocator(deps);
  const execute = deps.execute ?? executeLocalProbe;
  const locate = async (backend: CliId): Promise<Location> => {
    try { return await discover(backend); } catch { return { state: 'unknown' }; }
  };
  const run = async (file: string, args: readonly string[], purpose: ProbeCommand['purpose'], timeoutMs: number): Promise<ProbeRun> => {
    const maxOutputBytes = 16 * 1024;
    try {
      const result = await execute({ file, args: [...args], purpose, timeoutMs, maxOutputBytes });
      if (result.state === 'exited' && Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > maxOutputBytes)
        return { state: 'output-limit' };
      return result;
    } catch { return { state: 'launch-failed' }; }
  };

  async function probe(backend: BackendId, options: ProbeOptions = {}): Promise<HealthReport> {
    if (backend === 'openrouter') {
      let configured: boolean | undefined;
      try { configured = deps.openRouterConfigured?.(); } catch { /* Not available */ }
      return { kind: 'api', backend, installation: 'unsupported', version: { state: 'unsupported' },
        configuration: configured === true ? 'configured' : configured === false ? 'not-configured' : 'unknown',
        auth: { state: 'unsupported' }, update: { requirement: 'unsupported', latest: 'unsupported' }, recovery: 'manual', attempts: 0 };
    }
    if (!isCli(backend)) throw new TypeError('Unsupported health backend');
    const timeout = bounded(options.timeoutMs, 3_000, 50, 20_000);
    const retries = bounded(options.retries, 0, 0, 3);
    const rediscover = options.rediscover !== false;
    let location = await locate(backend);
    for (let attempt = 1; ; attempt++) {
      let version: VersionStatus = { state: 'not-checked' };
      const args = authArgs[backend];
      let auth: AuthStatus = { state: args ? 'not-checked' : 'unsupported' };
      if (location.state === 'found') {
        version = parseVersion(backend, await run(location.file, ['--version'], 'version', timeout));
        // Don't start another child when the executable failed to respond or is blocked.
        if (args && ['known', 'unknown', 'unsupported'].includes(version.state))
          auth = parseAuth(backend, await run(location.file, args, 'auth', timeout));
      }
      if (attempt <= retries && (retryable(version.state) || retryable(auth.state) || (rediscover && location.state === 'missing'))) {
        const delay = bounded(options.retryDelayMs, 250, 0, 5_000);
        if (delay > 0) await new Promise<void>((done) => setTimeout(done, delay));
        if (rediscover) location = await locate(backend);
        continue;
      }
      return { kind: 'cli', backend, installation: location.state, version, auth, attempts: attempt,
        update: version.state === 'update-required' ? { requirement: 'required', observedIn: 'version', latest: 'not-checked' }
          : auth.state === 'update-required' ? { requirement: 'required', observedIn: 'auth', latest: 'not-checked' }
          : { requirement: args ? 'unknown' : 'unsupported', latest: 'not-checked' },
        recovery: backend === 'claude' && location.state === 'found' && location.install === 'claude-native' ? 'claude-native-update' : 'manual' };
    }
  }

  async function update(backend: BackendId, approval?: HealthApproval): Promise<UpdateResult> {
    if (!allowed(backend, 'update', approval)) return { state: 'denied' };
    if (backend !== 'claude') return { state: 'manual', reason: 'no-supported-updater' };
    const location = await locate(backend);
    if (location.state !== 'found' || location.install !== 'claude-native') return { state: 'manual', reason: 'unverified-installation' };
    const result = await run(location.file, ['update'], 'update', 120_000);
    return { state: result.state === 'exited' ? result.code === 0 ? 'completed' : 'command-failed' : result.state };
  }

  async function lookupLatest(backend: BackendId, approval?: HealthApproval): Promise<RemoteVersionResult> {
    if (!allowed(backend, 'remote-version', approval)) return { state: 'denied' };
    const fn = deps.optIn?.latestVersion;
    if (!isCli(backend) || !fn) return { state: 'unsupported' };
    try {
      const version = safeRelease(await fn(backend));
      if (version) return { state: 'known', version };
    } catch { /* Don't expose provider errors. */ }
    return { state: 'unknown' };
  }

  async function validateRemoteAuth(backend: BackendId, approval?: HealthApproval): Promise<RemoteAuthResult> {
    if (!allowed(backend, 'remote-auth', approval)) return { state: 'denied' };
    const fn = deps.optIn?.validateAuth;
    if ((!isCli(backend) && backend !== 'openrouter') || !fn) return { state: 'unsupported' };
    try {
      const state = await fn(backend);
      if (state === 'valid' || state === 'invalid' || state === 'expired') return { state };
    } catch { /* Don't expose provider errors. */ }
    return { state: 'unknown' };
  }

  async function testAi(backend: BackendId, approval?: HealthApproval): Promise<AiTestResult> {
    if (!allowed(backend, 'ai-test', approval)) return { state: 'denied' };
    const fn = deps.optIn?.testAi;
    if ((!isCli(backend) && backend !== 'openrouter') || !fn) return { state: 'unsupported' };
    try {
      const state = await fn(backend);
      if (state === 'passed' || state === 'failed') return { state };
    } catch { /* Don't expose provider errors. */ }
    return { state: 'unknown' };
  }

  return { probe, update, lookupLatest, validateRemoteAuth, testAi };
}

export type CliHealth = ReturnType<typeof createCliHealth>;