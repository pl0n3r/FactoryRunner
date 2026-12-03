/** Reversible, synthetic OFFLINE_ONLY bootstrap. Never runs the actual runner. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { observeLocal, portablePreflight, type PortableReport } from './portable-preflight.ts';

export type Action = 'doctor' | 'install' | 'start' | 'stop' | 'status' | 'update' | 'rollback' | 'uninstall';
type Phase = 'NOT_INSTALLED' | 'STOPPED' | 'SIMULATED_ACTIVE';
type Release = { version: string; sha: string };
type State = { schema_version: 1; release: Release; previous: Release | null; phase: Exclude<Phase, 'NOT_INSTALLED'> };
export type Options = { workspace: string; artifact?: string; sha?: string };
export type Result = { schema_version: 1; scope: 'OFFLINE_ONLY'; status: 'SUPPORTED_OFFLINE' | 'UNAVAILABLE' | 'UNKNOWN';
  action: Action; phase: Phase; version: string | null; artifact_sha256: string | null;
  authority: 'unchanged'; network_access: false; production_execution: false; reason?: string };
const SHA = /^[0-9a-f]{64}$/;
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const ACTIONS: ReadonlySet<Action> = new Set(['doctor', 'install', 'start', 'stop', 'status', 'update', 'rollback', 'uninstall']);
const sortedKeys = (value: object): string => Object.keys(value).sort((a, b) => a.localeCompare(b, 'en')).join(',');
class OfflineError extends Error { readonly code: string; constructor(code: string) { super(code); this.code = code; } }
const reject = (code: string): never => { throw new OfflineError(code); };

/** Only a direct child named runner of a fresh, explicitly passed OS temp sandbox. */
function sandbox(workspace: string): { root: string; workspace: string } {
  if (!isAbsolute(workspace) || resolve(workspace) !== workspace || basename(workspace) !== 'runner') reject('UNSAFE_WORKSPACE');
  const root = dirname(workspace);
  // Canonicalize OS temp aliases (e.g. macOS /var -> /private/var). Never follow a symlinked sandbox component.
  const canonicalTemp = realpathSync(tmpdir());
  if (realpathSync(dirname(root)) !== canonicalTemp || !/^factoryrunner-offline-[A-Za-z0-9_-]{6,}$/.test(basename(root))) reject('UNSAFE_WORKSPACE');
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || realpathSync(root) !== join(canonicalTemp, basename(root)) ||
      (process.platform !== 'win32' && (rootStat.mode & 0o077) !== 0) ||
      (typeof process.getuid === 'function' && rootStat.uid !== process.getuid())) reject('UNSAFE_WORKSPACE');
  if (existsSync(workspace) && (!lstatSync(workspace).isDirectory() || realpathSync(workspace) !== join(realpathSync(root), 'runner'))) reject('UNSAFE_WORKSPACE');
  return { root, workspace };
}
function safeFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= 1024 && realpathSync(path) === join(realpathSync(dirname(path)), basename(path));
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}
function loadState(workspace: string): State | null {
  const file = join(workspace, 'state.json');
  if (!existsSync(workspace) || !existsSync(file)) return null;
  if (!safeFile(file)) reject('UNSAFE_WORKSPACE');
  return parseState(readFileSync(file, 'utf8'));
}
function parseState(raw: string): State {
  if (raw.length > 1024) reject('INVALID_STATE');
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return reject('INVALID_STATE'); }
  if (!data || typeof data !== 'object') reject('INVALID_STATE');
  const d = data as Partial<State>;
  const release = (value: unknown): value is Release => !!value && typeof value === 'object' &&
    typeof (value as Release).version === 'string' && VERSION.test((value as Release).version) &&
    typeof (value as Release).sha === 'string' && SHA.test((value as Release).sha) &&
    sortedKeys(value) === 'sha,version';
  if (d.schema_version !== 1 || !release(d.release) || (d.previous !== null && !release(d.previous)) ||
      (d.phase !== 'STOPPED' && d.phase !== 'SIMULATED_ACTIVE') ||
      sortedKeys(d) !== 'phase,previous,release,schema_version') reject('INVALID_STATE');
  return d as State;
}
function localRelease(root: string, opts: Pick<Options, 'artifact' | 'sha'>): Release {
  const source = opts.artifact, sha = opts.sha;
  if (typeof source !== 'string' || typeof sha !== 'string') throw new OfflineError('INVALID_ARTIFACT');
  if (!isAbsolute(source) || resolve(source) !== source ||
      dirname(dirname(source)) !== root || basename(dirname(source)) !== 'releases' ||
      !/^release-[A-Za-z0-9_.-]+\.json$/.test(basename(source)) || !SHA.test(sha)) reject('INVALID_ARTIFACT');
  const releases = dirname(source);
  if (!existsSync(releases) || !lstatSync(releases).isDirectory() || realpathSync(releases) !== join(realpathSync(root), 'releases') || !safeFile(source) || !existsSync(source)) reject('INVALID_ARTIFACT');
  return parseRelease(source, sha, readFileSync(source));
}
function parseRelease(source: string, sha: string, bytes: Buffer): Release {
  if (bytes.length > 1024 || createHash('sha256').update(bytes).digest('hex') !== sha) reject('ARTIFACT_SHA_MISMATCH');
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { return reject('INVALID_ARTIFACT'); }
  const v = parsed as Record<string, unknown> | null;
  const version = v?.version;
  if (v?.schema_version !== 1 || v.kind !== 'OFFLINE_FIXTURE' || typeof version !== 'string' ||
      !VERSION.test(version) || sortedKeys(v) !== 'kind,schema_version,version') reject('INVALID_ARTIFACT');
  if (basename(source) !== `release-${version}.json`) reject('ARTIFACT_VERSION_DRIFT');
  return { version: version as string, sha };
}
function checkMaterialized(root: string, release: Release): void {
  const actual = localRelease(root, { artifact: join(root, 'releases', `release-${release.version}.json`), sha: release.sha });
  if (actual.version !== release.version) reject('ARTIFACT_VERSION_DRIFT');
}
function versionParts(v: string): number[] { return v.split('.').map(Number); }
function newer(next: string, current: string): boolean {
  const a = versionParts(next), b = versionParts(current);
  if (a[0] !== b[0]) reject('VERSION_INCOMPATIBLE');
  for (let i = 1; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}
function persist(workspace: string, state: State): void {
  const target = join(workspace, 'state.json');
  if (!safeFile(target)) reject('UNSAFE_WORKSPACE');
  const temp = join(workspace, `.state-${randomUUID()}.json`);
  try {
    writeFileSync(temp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temp, target);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}
function exclusive<T>(workspace: string, task: () => T): T {
  const file = join(workspace, 'operation.lock');
  let descriptor: number;
  try { descriptor = openSync(file, 'wx', 0o600); } catch { return reject('WORKSPACE_BUSY'); }
  try { return task(); } finally { closeSync(descriptor); unlinkSync(file); }
}
function envelope(action: Action, state: State | null, status: Result['status'], reason?: string): Result {
  return { schema_version: 1, scope: 'OFFLINE_ONLY', status, action,
    phase: state?.phase ?? 'NOT_INSTALLED', version: state?.release.version ?? null,
    artifact_sha256: state?.release.sha ?? null,
    authority: 'unchanged', network_access: false, production_execution: false,
    ...(reason ? { reason } : {}) };
}

function installState(workspace: string, current: State | null, target: Release | null): State {
  const entries = readdirSync(workspace);
  if (entries.some(name => name !== 'operation.lock' && name !== 'state.json')) reject('UNSAFE_WORKSPACE');
  if (current === null && entries.includes('state.json')) reject('INVALID_STATE');
  if (target === null) throw new OfflineError('INVALID_ARTIFACT');
  if (current && (current.release.version !== target.version || current.release.sha !== target.sha)) reject('ALREADY_INSTALLED');
  return current ?? { schema_version: 1, release: target, previous: null, phase: 'STOPPED' };
}
function updateState(root: string, state: State, target: Release | null): State {
  if (target === null) throw new OfflineError('INVALID_ARTIFACT');
  if (state.phase !== 'STOPPED') reject('STOP_REQUIRED');
  checkMaterialized(root, state.release);
  if (state.release.version === target.version) return state;
  if (!newer(target.version, state.release.version)) reject('VERSION_INCOMPATIBLE');
  return { ...state, previous: state.release, release: target };
}
function rollbackState(root: string, state: State): State {
  if (state.phase !== 'STOPPED') reject('STOP_REQUIRED');
  if (state.previous === null) throw new OfflineError('NO_ROLLBACK');
  checkMaterialized(root, state.release);
  checkMaterialized(root, state.previous);
  return { ...state, release: state.previous, previous: null };
}
function nextState(action: Action, root: string, workspace: string, target: Release | null): State {
  const current = loadState(workspace);
  if (action === 'install') return installState(workspace, current, target);
  if (current === null) throw new OfflineError('NOT_INSTALLED');
  switch (action) {
    case 'start':
    case 'stop':
      checkMaterialized(root, current.release);
      return { ...current, phase: action === 'start' ? 'SIMULATED_ACTIVE' : 'STOPPED' };
    case 'update': return updateState(root, current, target);
    case 'rollback': return rollbackState(root, current);
    default: return reject('UNKNOWN_ACTION');
  }
}
function prepareWorkspace(root: string, workspace: string, action: Action): boolean {
  if (action === 'install' && !existsSync(workspace)) mkdirSync(workspace, { mode: 0o700 });
  if (!existsSync(workspace)) return false;
  if (!lstatSync(workspace).isDirectory() || realpathSync(workspace) !== join(realpathSync(root), 'runner')) reject('UNSAFE_WORKSPACE');
  return true;
}
/** Uninstall alone requires a private workspace and stable identities through deletion. */
function statIfPresent(path: string): Stats | null {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function privateDirectory(path: string, expected: Stats): void {
  const now = lstatSync(path);
  if (!now.isDirectory() || !sameIdentity(now, expected) || (now.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && now.uid !== process.getuid())) reject('UNSAFE_WORKSPACE');
}
function singleFile(path: string): Stats {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) || !safeFile(path)) reject('UNSAFE_WORKSPACE');
  return stat;
}
function unchangedFile(expected: Stats, actual: Stats): void {
  if (!sameIdentity(expected, actual) || actual.nlink !== 1 || expected.size !== actual.size ||
      expected.mtimeMs !== actual.mtimeMs || expected.ctimeMs !== actual.ctimeMs) reject('WORKSPACE_CHANGED');
}
function onlyOwnedEntries(workspace: string): void {
  if (readdirSync(workspace).some(name => name !== 'operation.lock' && name !== 'state.json')) reject('UNSAFE_WORKSPACE');
}
function readBounded(fd: number): Buffer {
  const bytes = Buffer.alloc(1025);
  let length = 0;
  while (length < bytes.length) {
    const count = readSync(fd, bytes, length, bytes.length - length, null);
    if (count === 0) break;
    length += count;
  }
  if (length > 1024) reject('INVALID_STATE');
  return bytes.subarray(0, length);
}
function verifyUninstallRelease(root: string, release: Release): () => void {
  const releases = join(root, 'releases');
  const directory = lstatSync(releases);
  if (!directory.isDirectory() || realpathSync(releases) !== join(realpathSync(root), 'releases')) reject('INVALID_ARTIFACT');
  const file = join(releases, `release-${release.version}.json`);
  const before = singleFile(file);
  const verify = () => {
    if (!sameIdentity(directory, lstatSync(releases)) || realpathSync(releases) !== join(realpathSync(root), 'releases')) reject('WORKSPACE_CHANGED');
    unchangedFile(before, singleFile(file));
  };
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    unchangedFile(before, fstatSync(fd));
    parseRelease(file, release.sha, readBounded(fd));
    unchangedFile(before, fstatSync(fd));
    verify();
  } finally { closeSync(fd); }
  return verify;
}
function uninstall(root: string, workspace: string): Result {
  const rootStat = lstatSync(root), workspaceStat = statIfPresent(workspace);
  const absent = () => envelope('uninstall', null, 'SUPPORTED_OFFLINE', 'NOT_INSTALLED');
  if (workspaceStat === null) return absent();
  const verifyDirectories = () => {
    privateDirectory(root, rootStat);
    privateDirectory(workspace, workspaceStat);
    sandbox(workspace);
  };
  verifyDirectories();
  const lock = join(workspace, 'operation.lock');
  let fd: number;
  try { fd = openSync(lock, 'wx', 0o600); } catch { return reject('WORKSPACE_BUSY'); }
  try {
    const lockStat = fstatSync(fd);
    const verifyLock = () => unchangedFile(lockStat, singleFile(lock));
    try {
      verifyDirectories();
      verifyLock();
      onlyOwnedEntries(workspace);
      const file = join(workspace, 'state.json');
      if (statIfPresent(file) === null) return absent();
      const before = singleFile(file);
      const stateFd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        unchangedFile(before, fstatSync(stateFd));
        const raw = readBounded(stateFd).toString('utf8');
        const state = parseState(raw);
        // Only remove the exact serialization produced by persist, not edited or ambiguous JSON.
        if (raw !== JSON.stringify(state)) reject('INVALID_STATE');
        if (state.phase !== 'STOPPED') reject('STOP_REQUIRED');
        const verifyRelease = verifyUninstallRelease(root, state.release);
        const verifyPrevious = state.previous && verifyUninstallRelease(root, state.previous);
        verifyDirectories();
        verifyLock();
        onlyOwnedEntries(workspace);
        verifyRelease();
        if (verifyPrevious) verifyPrevious();
        unchangedFile(before, fstatSync(stateFd));
        unchangedFile(before, singleFile(file));
        unlinkSync(file);
        return envelope('uninstall', null, 'SUPPORTED_OFFLINE');
      } finally { closeSync(stateFd); }
    } finally {
      // Never remove a lock whose directory or identity has changed.
      verifyDirectories();
      verifyLock();
      unlinkSync(lock);
    }
  } finally { closeSync(fd); }
}
function statusResult(root: string, workspace: string): Result {
  const state = loadState(workspace);
  if (!state) return envelope('status', null, 'UNAVAILABLE', 'NOT_INSTALLED');
  checkMaterialized(root, state.release);
  return envelope('status', state, 'SUPPORTED_OFFLINE');
}
export function portableBootstrap(action: Action, opts: Options, observed: PortableReport = portablePreflight(observeLocal())): Result {
  try {
    if (!ACTIONS.has(action)) reject('UNKNOWN_ACTION');
    const { root, workspace } = sandbox(opts.workspace);
    if (observed.status !== 'SUPPORTED_OFFLINE') return envelope(action, null, observed.status, 'CAPABILITY_UNAVAILABLE');
    if (action === 'doctor') return envelope(action, null, observed.status);
    if (action === 'uninstall') {
      if (opts.artifact !== undefined || opts.sha !== undefined) reject('INVALID_ARGUMENTS');
      return uninstall(root, workspace);
    }
    const target = action === 'install' || action === 'update' ? localRelease(root, opts) : null;
    if (!prepareWorkspace(root, workspace, action)) return envelope(action, null, 'UNAVAILABLE', 'NOT_INSTALLED');
    if (action === 'status') return statusResult(root, workspace);
    return exclusive(workspace, () => {
      const state = nextState(action, root, workspace, target);
      persist(workspace, state);
      return envelope(action, state, 'SUPPORTED_OFFLINE');
    });
  } catch (error) {
    return envelope(action, null, 'UNAVAILABLE', error instanceof OfflineError ? error.code : 'UNAVAILABLE');
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const action = args.shift() as Action;
  const allowed = new Set(['--workspace', '--artifact', '--sha']);
  const opts: Record<string, string> = {};
  let valid = ACTIONS.has(action) && args.length % 2 === 0;
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!, value = args[i + 1];
    if (!allowed.has(key) || !value || key in opts) { valid = false; break; }
    opts[key] = value;
  }
  const fallbackAction = ACTIONS.has(action) ? action : 'doctor';
  const result = valid && opts['--workspace'] ? portableBootstrap(action, {
    workspace: opts['--workspace'], artifact: opts['--artifact'], sha: opts['--sha'],
  }) : envelope(fallbackAction, null, 'UNAVAILABLE', 'INVALID_ARGUMENTS');
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status !== 'SUPPORTED_OFFLINE') process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
