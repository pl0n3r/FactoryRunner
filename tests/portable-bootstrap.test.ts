import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, renameSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { portableBootstrap } from '../scripts/portable-bootstrap.ts';
import { portablePreflight } from '../scripts/portable-preflight.ts';

const good = portablePreflight({ node_version: 'v24.11.0', package_node_engine: '>=24',
  platform: 'linux', arch: 'x64', kernel_release: '6.8', git: 'present', docker: 'missing' });
function sandbox(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'factoryrunner-offline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'runner');
  const releases = join(root, 'releases');
  mkdirSync(releases);
  function asset(version: string) {
    const artifact = join(releases, `release-${version}.json`);
    const raw = JSON.stringify({ schema_version: 1, kind: 'OFFLINE_FIXTURE', version });
    writeFileSync(artifact, raw);
    return { artifact, sha: createHash('sha256').update(raw).digest('hex') };
  }
  return { root, workspace, releases, asset };
}

test('AC-01: reject home/git/non-temporary/traversal and symlinked workspaces before writing', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0');
  for (const workspace of [homedir(), process.cwd(), join(x.root, '..', 'runner'), join(x.root, 'other'),
    x.root + '/runner/../runner']) {
    assert.equal(portableBootstrap('install', { workspace, ...a }, good).reason, 'UNSAFE_WORKSPACE');
  }
  assert.equal(existsSync(x.workspace), false);
  if (process.platform !== 'win32') {
    chmodSync(x.root, 0o755);
    assert.equal(portableBootstrap('install', { workspace: x.workspace, ...a }, good).reason, 'UNSAFE_WORKSPACE');
    chmodSync(x.root, 0o700);
  }
  symlinkSync(x.releases, x.workspace);
  assert.equal(portableBootstrap('install', { workspace: x.workspace, ...a }, good).reason, 'UNSAFE_WORKSPACE');
  assert.equal(existsSync(join(x.releases, 'state.json')), false);
});

test('AC-01: a symlinked OS temporary parent is safe, but a symlinked sandbox root is not', (t) => {
  if (process.platform === 'win32') { t.skip('Windows uses a different temporary path contract'); return; }
  const previousTmp = process.env.TMPDIR;
  const base = mkdtempSync(join(tmpdir(), 'fr717-temp-alias-'));
  t.after(() => {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    rmSync(base, { recursive: true, force: true });
  });
  const physical = join(base, 'physical');
  mkdirSync(physical, { mode: 0o700 });
  const alias = join(base, 'alias');
  symlinkSync(physical, alias, 'dir');
  process.env.TMPDIR = alias;
  const root = mkdtempSync(join(tmpdir(), 'factoryrunner-offline-'));
  const workspace = join(root, 'runner');
  const releases = join(root, 'releases');
  mkdirSync(releases);
  const raw = JSON.stringify({ schema_version: 1, kind: 'OFFLINE_FIXTURE', version: '1.0.0' });
  const artifact = join(releases, 'release-1.0.0.json');
  writeFileSync(artifact, raw);
  const sha = createHash('sha256').update(raw).digest('hex');
  assert.equal(portableBootstrap('install', { workspace, artifact, sha }, good).status, 'SUPPORTED_OFFLINE');
  assert.equal(portableBootstrap('status', { workspace }, good).version, '1.0.0');
  assert.equal(portableBootstrap('stop', { workspace }, good).status, 'SUPPORTED_OFFLINE');
  const linkedRoot = join(alias, 'factoryrunner-offline-alias01');
  symlinkSync(root, linkedRoot, 'dir');
  assert.equal(portableBootstrap('status', { workspace: join(linkedRoot, 'runner') }, good).reason, 'UNSAFE_WORKSPACE');
});

test('AC-01: an existing workspace with unrelated files cannot be overwritten', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0');
  mkdirSync(x.workspace);
  const foreign = join(x.workspace, 'unrelated.txt');
  writeFileSync(foreign, 'preserve this file');
  const result = portableBootstrap('install', { workspace: x.workspace, ...a }, good);
  assert.equal(result.reason, 'UNSAFE_WORKSPACE');
  assert.equal(readFileSync(foreign, 'utf8'), 'preserve this file');
  assert.equal(existsSync(join(x.workspace, 'state.json')), false);
});

test('AC-02: install/start/stop/status are idempotent, synthetic, and leave no daemon or transport', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), opts = { workspace: x.workspace, ...a };
  assert.equal(portableBootstrap('status', opts, good).reason, 'NOT_INSTALLED');
  for (let i = 0; i < 2; i++) {
    const result = portableBootstrap('install', opts, good);
    assert.equal(result.status, 'SUPPORTED_OFFLINE');
    assert.equal(result.phase, 'STOPPED');
    assert.equal(result.artifact_sha256, a.sha);
  }
  for (let i = 0; i < 2; i++) {
    const active = portableBootstrap('start', opts, good);
    assert.equal(active.phase, 'SIMULATED_ACTIVE');
    assert.equal(active.network_access, false);
    assert.equal(active.production_execution, false);
    assert.equal(active.authority, 'unchanged');
    assert.doesNotMatch(JSON.stringify(active), /\bREADY\b|VALIDATED_IN_PRODUCTION/);
  }
  assert.equal(portableBootstrap('status', opts, good).phase, 'SIMULATED_ACTIVE');
  for (let i = 0; i < 2; i++) assert.equal(portableBootstrap('stop', opts, good).phase, 'STOPPED');
  assert.equal(JSON.parse(readFileSync(join(x.workspace, 'state.json'), 'utf8')).release.sha, a.sha);
  assert.equal(existsSync(join(x.workspace, 'operation.lock')), false);
});

test('AC-02/03: exact SHA, controlled update, rollback, version drift and offline retries', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), b = x.asset('1.0.1');
  const opts = (a: ReturnType<typeof x.asset>) => ({ workspace: x.workspace, ...a });
  assert.equal(portableBootstrap('install', opts(a), good).version, '1.0.0');
  assert.equal(portableBootstrap('start', opts(a), good).phase, 'SIMULATED_ACTIVE');
  assert.equal(portableBootstrap('update', opts(b), good).reason, 'STOP_REQUIRED');
  portableBootstrap('stop', opts(a), good);
  for (let i = 0; i < 2; i++) assert.equal(portableBootstrap('update', opts(b), good).version, '1.0.1');
  const drift = x.asset('1.0.1');
  writeFileSync(drift.artifact, JSON.stringify({ schema_version: 1, kind: 'OFFLINE_FIXTURE', version: '1.0.1' }) + '\n');
  drift.sha = createHash('sha256').update(readFileSync(drift.artifact)).digest('hex');
  assert.equal(portableBootstrap('update', opts(drift), good).reason, 'ARTIFACT_SHA_MISMATCH');
  // Recreate the original exact-SHA fixture before rollback; corrupt current releases fail closed.
  x.asset('1.0.1');
  assert.equal(portableBootstrap('rollback', opts(b), good).version, '1.0.0');
  assert.equal(portableBootstrap('rollback', opts(b), good).reason, 'NO_ROLLBACK');
  const incompatible = x.asset('2.0.0');
  assert.equal(portableBootstrap('update', opts(incompatible), good).reason, 'VERSION_INCOMPATIBLE');
  assert.equal(portableBootstrap('status', opts(a), good).artifact_sha256, a.sha);
});

test('AC-03: missing/corrupt assets, invalid identity and symlinked manifests reject without modifying state', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0');
  assert.equal(portableBootstrap('install', { workspace: x.workspace, artifact: a.artifact, sha: 'a'.repeat(64) }, good).reason, 'ARTIFACT_SHA_MISMATCH');
  assert.equal(portableBootstrap('install', { workspace: x.workspace, artifact: join(x.releases, 'release-missing.json'), sha: a.sha }, good).reason, 'INVALID_ARTIFACT');
  const oversized = join(x.releases, 'release-oversized.json');
  const huge = 'X'.repeat(2048);
  writeFileSync(oversized, huge);
  assert.equal(portableBootstrap('install', { workspace: x.workspace, artifact: oversized,
    sha: createHash('sha256').update(huge).digest('hex') }, good).reason, 'INVALID_ARTIFACT');
  const extremeVersion = x.asset('9999999999.0.0');
  assert.equal(portableBootstrap('install', { workspace: x.workspace, ...extremeVersion }, good).reason, 'INVALID_ARTIFACT');
  assert.equal(existsSync(x.workspace), false);
  const linked = join(x.releases, 'release-link.json');
  symlinkSync(a.artifact, linked);
  assert.equal(portableBootstrap('install', { workspace: x.workspace, artifact: linked, sha: a.sha }, good).reason, 'INVALID_ARTIFACT');
  assert.equal(portableBootstrap('install', { workspace: x.workspace, ...a }, good).status, 'SUPPORTED_OFFLINE');
  writeFileSync(join(x.workspace, 'operation.lock'), 'held');
  assert.equal(portableBootstrap('stop', { workspace: x.workspace }, good).reason, 'WORKSPACE_BUSY');
  rmSync(join(x.workspace, 'operation.lock'));
  const corrupt = join(x.workspace, 'state.json');
  writeFileSync(corrupt, '{"token":"DO_NOT_LOG"}');
  const result = portableBootstrap('status', { workspace: x.workspace }, good);
  assert.equal(result.reason, 'INVALID_STATE');
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_LOG|\/home\/|\/Users\//);
  rmSync(x.releases, { recursive: true });
  assert.equal(portableBootstrap('install', { workspace: x.workspace, ...a }, good).reason, 'INVALID_ARTIFACT');
});

test('AC-03: exact schema keys are independent of JSON insertion order and reject extras', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0');
  const opts = { workspace: x.workspace, ...a };
  assert.equal(portableBootstrap('install', opts, good).status, 'SUPPORTED_OFFLINE');
  const file = join(x.workspace, 'state.json');
  const release = { sha: a.sha, version: '1.0.0' };
  const state = { release, previous: null, schema_version: 1, phase: 'STOPPED' };
  writeFileSync(file, JSON.stringify(state));
  assert.equal(portableBootstrap('status', opts, good).status, 'SUPPORTED_OFFLINE');
  writeFileSync(file, JSON.stringify({ ...state, unexpected: true }));
  assert.equal(portableBootstrap('status', opts, good).reason, 'INVALID_STATE');
  writeFileSync(file, JSON.stringify({ ...state, release: { ...release, unexpected: true } }));
  assert.equal(portableBootstrap('status', opts, good).reason, 'INVALID_STATE');
});

test('AC-03: a missing/corrupt artifact cannot be used for status, start or rollback', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), b = x.asset('1.0.1');
  const opts = { workspace: x.workspace, ...a };
  assert.equal(portableBootstrap('install', opts, good).status, 'SUPPORTED_OFFLINE');
  rmSync(a.artifact);
  assert.equal(portableBootstrap('status', opts, good).reason, 'INVALID_ARTIFACT');
  assert.equal(portableBootstrap('start', opts, good).reason, 'INVALID_ARTIFACT');
  assert.equal(portableBootstrap('stop', opts, good).reason, 'INVALID_ARTIFACT');
  x.asset('1.0.0');
  assert.equal(portableBootstrap('update', { workspace: x.workspace, ...b }, good).version, '1.0.1');
  rmSync(a.artifact);
  assert.equal(portableBootstrap('rollback', { workspace: x.workspace }, good).reason, 'INVALID_ARTIFACT');
  assert.equal(portableBootstrap('status', { workspace: x.workspace }, good).version, '1.0.1');
  rmSync(b.artifact);
  assert.equal(portableBootstrap('rollback', { workspace: x.workspace }, good).reason, 'INVALID_ARTIFACT');
  const c = x.asset('1.0.2');
  assert.equal(portableBootstrap('update', { workspace: x.workspace, ...c }, good).reason, 'INVALID_ARTIFACT');
  assert.equal(portableBootstrap('status', { workspace: x.workspace }, good).reason, 'INVALID_ARTIFACT');
});

test('AC-03: negative Node, architecture and unverified WSL2/Docker are fail-closed', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0');
  const opts = { workspace: x.workspace, ...a };
  const observed = (node: string, arch: string, platform = 'linux') => portablePreflight({
    node_version: node, package_node_engine: '>=24', platform, arch, kernel_release: 'unknown', git: 'present', docker: 'missing',
  });
  assert.equal(portableBootstrap('install', opts, observed('v22.0.0', 'x64')).status, 'UNAVAILABLE');
  assert.equal(portableBootstrap('install', opts, observed('v24.0.0', 's390x')).status, 'UNKNOWN');
  assert.equal(portableBootstrap('install', opts, observed('v24.0.0', 'x64', 'win32')).status, 'UNAVAILABLE');
  assert.equal(existsSync(x.workspace), false);
  assert.equal(portableBootstrap('doctor', opts, good).status, 'SUPPORTED_OFFLINE');
});

test('AC-02/03: CLI emits one sanitized JSON and never starts a service', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), secret = 'TOP_SECRET_LOCAL_TOKEN_XYZ';
  const result = spawnSync(process.execPath, ['--experimental-strip-types',
    fileURLToPath(new URL('../scripts/portable-bootstrap.ts', import.meta.url)),
    'install', '--workspace', x.workspace, '--artifact', a.artifact, '--sha', a.sha],
  { encoding: 'utf8', timeout: 10_000, env: { ...process.env, SECRET_SENTINEL: secret } });
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.scope, 'OFFLINE_ONLY');
  assert.equal(payload.network_access, false);
  assert.equal(payload.production_execution, false);
  assert.doesNotMatch(result.stdout + result.stderr, /TOP_SECRET_LOCAL_TOKEN_XYZ|VALIDATED_IN_PRODUCTION|\bREADY\b/);
  assert.equal(payload.status === 'SUPPORTED_OFFLINE', result.status === 0);
});

test('AC-01 uninstall: absent, stopped, repeated and preserves both releases and root', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), b = x.asset('1.0.1');
  const opts = { workspace: x.workspace };
  const outside = join(x.root, 'keep.log');
  writeFileSync(outside, 'untouched');
  assert.equal(portableBootstrap('uninstall', opts, good).reason, 'NOT_INSTALLED');
  assert.equal(existsSync(x.workspace), false);
  assert.equal(portableBootstrap('install', { ...opts, ...a }, good).phase, 'STOPPED');
  assert.equal(portableBootstrap('update', { ...opts, ...b }, good).version, '1.0.1');
  for (let i = 0; i < 2; i++) {
    const result = portableBootstrap('uninstall', opts, good);
    assert.equal(result.status, 'SUPPORTED_OFFLINE');
    assert.equal(result.phase, 'NOT_INSTALLED');
    assert.equal(result.version, null);
    assert.equal(result.artifact_sha256, null);
    assert.equal(result.network_access, false);
    assert.equal(result.production_execution, false);
    assert.equal(result.authority, 'unchanged');
    assert.equal(existsSync(join(x.workspace, 'state.json')), false);
    assert.equal(existsSync(join(x.workspace, 'operation.lock')), false);
    assert.equal(existsSync(x.workspace), true);
  }
  for (const asset of [a, b]) assert.equal(createHash('sha256').update(readFileSync(asset.artifact)).digest('hex'), asset.sha);
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
  assert.equal(portableBootstrap('install', { ...opts, ...a }, good).phase, 'STOPPED');
});

test('AC-01 uninstall: active, foreign entries, busy lock, bad args and corrupt state fail closed', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), opts = { workspace: x.workspace };
  const file = join(x.workspace, 'state.json'), lock = join(x.workspace, 'operation.lock');
  assert.equal(portableBootstrap('install', { ...opts, ...a }, good).status, 'SUPPORTED_OFFLINE');
  portableBootstrap('start', opts, good);
  assert.equal(portableBootstrap('uninstall', opts, good).reason, 'STOP_REQUIRED');
  portableBootstrap('stop', opts, good);
  const original = readFileSync(file, 'utf8');
  assert.equal(portableBootstrap('uninstall', { ...opts, ...a }, good).reason, 'INVALID_ARGUMENTS');
  writeFileSync(join(x.workspace, 'foreign.log'), 'foreign');
  assert.equal(portableBootstrap('uninstall', opts, good).reason, 'UNSAFE_WORKSPACE');
  assert.equal(readFileSync(join(x.workspace, 'foreign.log'), 'utf8'), 'foreign');
  rmSync(join(x.workspace, 'foreign.log'));
  writeFileSync(lock, 'held');
  assert.equal(portableBootstrap('uninstall', opts, good).reason, 'WORKSPACE_BUSY');
  assert.equal(readFileSync(lock, 'utf8'), 'held');
  rmSync(lock);
  assert.equal(readFileSync(file, 'utf8'), original);
  for (const corrupt of ['{"token":"DO_NOT_LOG"}', original.replace('"schema_version":1', '"schema_version":2,"schema_version":1')]) {
    writeFileSync(file, corrupt);
    const result = portableBootstrap('uninstall', opts, good);
    assert.equal(result.reason, 'INVALID_STATE');
    assert.equal(readFileSync(file, 'utf8'), corrupt);
    assert.doesNotMatch(JSON.stringify(result), /DO_NOT_LOG/);
  }
  assert.equal(existsSync(lock), false);
});

test('AC-01 uninstall: rejects symlinks, dangling links and hardlinks without touching targets', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), opts = { workspace: x.workspace };
  assert.equal(portableBootstrap('uninstall', { workspace: homedir() }, good).reason, 'UNSAFE_WORKSPACE');
  symlinkSync(join(x.root, 'missing'), x.workspace);
  assert.equal(portableBootstrap('uninstall', opts, good).status, 'UNAVAILABLE');
  rmSync(x.workspace);
  assert.equal(portableBootstrap('install', { ...opts, ...a }, good).status, 'SUPPORTED_OFFLINE');
  const file = join(x.workspace, 'state.json'), external = join(x.root, 'external.json');
  const original = readFileSync(file, 'utf8');
  rmSync(file);
  writeFileSync(external, original);
  for (const makeLink of [symlinkSync, linkSync]) {
    makeLink(external, file);
    assert.equal(portableBootstrap('uninstall', opts, good).status, 'UNAVAILABLE');
    assert.equal(readFileSync(external, 'utf8'), original);
    assert.equal(readFileSync(file, 'utf8'), original);
    rmSync(file);
  }
  symlinkSync(join(x.root, 'missing'), file);
  assert.equal(portableBootstrap('uninstall', opts, good).status, 'UNAVAILABLE');
  rmSync(file);
  writeFileSync(file, original);
  const artifactLink = join(x.root, 'release-hardlink.json');
  linkSync(a.artifact, artifactLink);
  assert.equal(portableBootstrap('uninstall', opts, good).status, 'UNAVAILABLE');
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readFileSync(artifactLink, 'utf8'), readFileSync(a.artifact, 'utf8'));
});

test('AC-01 uninstall: missing/corrupt previous or current artifact preserves state', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), b = x.asset('1.0.1'), opts = { workspace: x.workspace };
  portableBootstrap('install', { ...opts, ...a }, good);
  portableBootstrap('update', { ...opts, ...b }, good);
  const file = join(x.workspace, 'state.json'), original = readFileSync(file, 'utf8');
  rmSync(a.artifact);
  assert.equal(portableBootstrap('uninstall', opts, good).status, 'UNAVAILABLE');
  x.asset('1.0.0');
  writeFileSync(b.artifact, 'corrupt');
  assert.equal(portableBootstrap('uninstall', opts, good).reason, 'ARTIFACT_SHA_MISMATCH');
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(existsSync(join(x.workspace, 'operation.lock')), false);
});

test('AC-01 uninstall: state replaced during verification is not deleted', (t) => {
  const x = sandbox(t), a = x.asset('1.0.0'), opts = { workspace: x.workspace };
  portableBootstrap('install', { ...opts, ...a }, good);
  const file = join(x.workspace, 'state.json'), saved = join(x.root, 'saved.json');
  const original = readFileSync(file, 'utf8');
  const realRead = fs.readdirSync;
  let calls = 0;
  // Simulate a non-cooperating writer at the second directory validation.
  const replacement = t.mock.method(fs, 'readdirSync', (...args: Parameters<typeof fs.readdirSync>) => {
    if (args[0] === x.workspace && ++calls === 2) {
      renameSync(file, saved);
      writeFileSync(file, 'foreign replacement');
    }
    return Reflect.apply(realRead, fs, args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(portableBootstrap('uninstall', opts, good).reason, 'WORKSPACE_CHANGED');
    assert.equal(readFileSync(file, 'utf8'), 'foreign replacement');
    assert.equal(readFileSync(saved, 'utf8'), original);
  } finally { replacement.mock.restore(); syncBuiltinESMExports(); }
});

test('AC-01 uninstall: CLI rejects unknown flags before touching workspace', (t) => {
  const x = sandbox(t);
  const result = spawnSync(process.execPath, ['--experimental-strip-types',
    fileURLToPath(new URL('../scripts/portable-bootstrap.ts', import.meta.url)),
    'uninstall', '--workspace', x.workspace, '--force', 'true'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).reason, 'INVALID_ARGUMENTS');
  assert.equal(existsSync(x.workspace), false);
});
