import assert from 'node:assert/strict';
import test from 'node:test';
import { createCipheriv, createHash } from 'node:crypto';
import { openPortableBackupEnvelope, sealPortableBackupEnvelope } from '../src/portable-backup-envelope.ts';
import { portableRecoveryManifest } from '../src/portable-recovery-manifest.ts';
import { executionRecoveryPlan } from '../src/execution-recovery-plan.ts';
import { executionRecoveryReadiness } from '../src/execution-recovery-readiness.ts';
import { executionRecoveryHandoffPacket } from '../src/execution-recovery-handoff-packet.ts';
import { stableSha256 } from '../src/validation.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ORDER = '33333333-3333-4333-8333-333333333333';
const LEASE_A = '44444444-4444-4444-8444-444444444444';
const LEASE_B = '55555555-5555-4555-8555-555555555555';
const NOW = 1_800_000_100;
const KEY = Buffer.alloc(32, 7); // Public synthetic fixture, not a credential.
const seal = <T extends object>(core: T) => ({ ...core, fingerprint: stableSha256(core) });
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const identity = {
  schema_version: 1, origin: 'SYNTHETIC_OFFLINE', release_version: '1.0.0',
  release_sha: 'b'.repeat(40), created_at: NOW - 100, expires_at: NOW + 100,
  source_runner_id: A, order_id: ORDER, source_lease_id: LEASE_A,
  source_generation: 1, handoff_fingerprint: 'a'.repeat(64),
};
const payload = { kind: 'SYNTHETIC_ONLY', snapshot: 'c'.repeat(64) };
const rejected = { name: 'TypeError', message: 'Synthetic backup envelope rejected.' };

test('AC-01: synthetic roundtrip with fresh nonces, caller key unchanged and no execution', () => {
  const first = sealPortableBackupEnvelope(identity, payload, KEY);
  const next = sealPortableBackupEnvelope(identity, payload, KEY);
  assert.notDeepEqual(first.artifact.subarray(0, 12), next.artifact.subarray(0, 12));
  assert.notDeepEqual(first.artifact, next.artifact);
  assert.equal(first.header.manifest_identity_sha256, stableSha256(identity));
  for (const envelope of [first, next]) {
    assert.equal(envelope.execution, false);
    assert.equal(envelope.network_access, false);
    assert.equal(envelope.external_mutation, false);
    assert.equal(envelope.artifact.includes(Buffer.from(JSON.stringify(payload))), false);
    assert.equal(envelope.artifact.includes(KEY), false);
    assert.equal(Object.hasOwn(envelope, 'evidence'), false);
    const opened = openPortableBackupEnvelope(identity, envelope, KEY);
    assert.deepEqual(opened.evidence, payload);
    assert.equal(opened.execution, false);
    assert.equal(opened.network_access, false);
    assert.equal(opened.external_mutation, false);
    assert.equal(Object.hasOwn(opened, 'key'), false);
  }
  assert.deepEqual(KEY, Buffer.alloc(32, 7));
});

test('AC-01: nonce, tag, ciphertext, truncation, oversize and key errors fail closed', () => {
  const envelope = sealPortableBackupEnvelope(identity, payload, KEY);
  for (const offset of [0, 12, 28, envelope.artifact.length - 1]) {
    const artifact = Buffer.from(envelope.artifact);
    artifact[offset] ^= 1;
    assert.throws(() => openPortableBackupEnvelope(identity, { ...envelope, artifact }, KEY), rejected);
  }
  for (const artifact of [envelope.artifact.subarray(1), Buffer.alloc(65_537), Buffer.alloc(0), 'not bytes']) {
    assert.throws(() => openPortableBackupEnvelope(identity, { ...envelope, artifact }, KEY), rejected);
  }
  for (const key of [undefined, null, Buffer.alloc(31), Buffer.alloc(33), Buffer.alloc(32, 8), 'wrong key',
    new Uint8Array(new SharedArrayBuffer(32))]) {
    assert.throws(() => openPortableBackupEnvelope(identity, envelope, key), rejected);
  }
  let accessed = false;
  const oversized = Buffer.alloc(65_537);
  Object.defineProperty(oversized, 'byteLength', { get() { accessed = true; return envelope.artifact.length; } });
  assert.throws(() => openPortableBackupEnvelope(identity, { ...envelope, artifact: oversized }, KEY), rejected);
  assert.equal(accessed, false);
  for (const key of [undefined, null, Buffer.alloc(31), Buffer.alloc(33), 'wrong key']) {
    assert.throws(() => sealPortableBackupEnvelope(identity, payload, key), rejected);
  }
});

test('AC-01: exact manifest schema, release, identity and AAD cannot be substituted', () => {
  const envelope = sealPortableBackupEnvelope(identity, payload, KEY);
  for (const patch of [{ envelope_version: 2 }, { schema_version: 2 }, { release_version: '2.0.0' },
    { release_sha: 'd'.repeat(40) }, { manifest_identity_sha256: '0'.repeat(64) }, { origin: 'UNKNOWN' }]) {
    assert.throws(() => openPortableBackupEnvelope(identity, { ...envelope, header: { ...envelope.header, ...patch } }, KEY), rejected);
  }
  for (const patch of [{ release_version: '2.0.0' }, { release_sha: 'd'.repeat(40) },
    { source_generation: 2 }, { handoff_fingerprint: 'e'.repeat(64) }, { expires_at: NOW + 200 }]) {
    const other = { ...identity, ...patch };
    assert.throws(() => openPortableBackupEnvelope(other, envelope, KEY), rejected);
    const header = sealPortableBackupEnvelope(other, payload, KEY).header;
    // Even a matching substituted header and expected identity cannot authenticate old bytes.
    assert.throws(() => openPortableBackupEnvelope(other, { ...envelope, header }, KEY), rejected);
  }
  for (const patch of [{ schema_version: 2 }, { origin: 'REAL' }, { release_version: 'wrong' },
    { release_sha: 'short' }, { expires_at: identity.created_at }, { source_runner_id: 'not an id' }]) {
    const other = { ...identity, ...patch };
    assert.throws(() => sealPortableBackupEnvelope(other, payload, KEY), rejected);
    assert.throws(() => openPortableBackupEnvelope(other, envelope, KEY), rejected);
  }
});

test('AC-01: reject extra, accessor, inherited and non-synthetic payloads without exposing input', () => {
  const envelope = sealPortableBackupEnvelope(identity, payload, KEY);
  let accessed = false;
  const getter = { ...payload };
  Object.defineProperty(getter, 'snapshot', { enumerable: true, get() { accessed = true; return payload.snapshot; } });
  for (const value of [null, [], getter, Object.assign(Object.create({ extra: true }), payload),
    { ...payload, extra: 'SYNTHETIC_PRIVATE_VALUE' }, { ...payload, snapshot: 'x'.repeat(65_537) },
    { ...payload, kind: 'REAL_DATA_ONLY' }, { ...payload, snapshot: 'SYNTHETIC_PRIVATE_VALUE' }]) {
    assert.throws(() => sealPortableBackupEnvelope(identity, value, KEY), rejected);
  }
  assert.equal(accessed, false);
  for (const value of [{ ...envelope, execution: true }, { ...envelope, secret: 'SYNTHETIC_PRIVATE_VALUE' },
    { ...envelope, header: { ...envelope.header, hidden: true } }]) {
    assert.throws(() => openPortableBackupEnvelope(identity, value, KEY), rejected);
  }
  // A valid GCM tag alone does not make a payload synthetic. Forge a test-only packet
  // with the documented AAD and equal-length wrong kind to exercise the post-auth schema.
  const h = envelope.header;
  const nonce = Buffer.alloc(12, 3); // Fixed nonce for this independent negative fixture only.
  const cipher = createCipheriv('aes-256-gcm', KEY, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(JSON.stringify(['FactoryRunner/portable-backup-envelope/v1',
    h.envelope_version, h.schema_version, h.origin, h.release_version, h.release_sha, h.manifest_identity_sha256])));
  const invalid = Buffer.from(JSON.stringify({ ...payload, kind: 'REAL_DATA_ONLY' }));
  const ciphertext = Buffer.concat([cipher.update(invalid), cipher.final()]);
  const artifact = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  assert.equal(artifact.length, envelope.artifact.length);
  assert.throws(() => openPortableBackupEnvelope(identity, { ...envelope, artifact }, KEY), rejected);
});

test('AC-01: #718 verifies the final artifact independently; fencing is still mandatory', () => {
  const execution = seal({ version: 1, order_id: ORDER, runner_id: A, work_item_id: 'synthetic:work',
    order_fingerprint: 'a'.repeat(64), plan_fingerprint: null, recovery: 'pending',
    last_event_id: null, last_sequence: 0, counts: { events: 0, pending_deliveries: 0, delivered_deliveries: 0 }, deliveries: [] });
  const snapshot = seal({ version: 1, counts: { orders: 1, events: 0, pending_deliveries: 0, delivered_deliveries: 0 }, executions: [execution] });
  const plan = executionRecoveryPlan(snapshot);
  const readiness = executionRecoveryReadiness(snapshot, plan);
  const handoff = executionRecoveryHandoffPacket(ORDER, readiness, snapshot.fingerprint, plan.fingerprint);
  const preseal = { ...identity, handoff_fingerprint: handoff.fingerprint };
  const envelope = sealPortableBackupEnvelope(preseal, { kind: 'SYNTHETIC_ONLY', snapshot: snapshot.fingerprint }, KEY);
  assert.equal(openPortableBackupEnvelope(preseal, envelope, KEY).evidence.snapshot, snapshot.fingerprint);
  const manifest = seal({ ...preseal, artifact_sha256: hash(envelope.artifact) });
  const fence = stableSha256('synthetic-fence-proof-v1');
  const durable = { origin: 'SYNTHETIC_CONTROL_PLANE', authority: 'VERIFIED', observed_at: NOW,
    manifest_pin: manifest.fingerprint, release_version: manifest.release_version, release_sha: manifest.release_sha,
    order_id: ORDER, source_runner_id: A, source_lease_id: LEASE_A, source_generation: 1, source_revoked: true,
    active_runner_ids: [B], target_lease_id: LEASE_B, target_generation: 2,
    target_expires_at: NOW + 100, fence_fingerprint: fence, prior_receipt: null };
  const input = { manifest, durable, artifact: envelope.artifact, snapshot, handoff,
    targetRunner: B, fenceProof: fence, now: NOW };
  const receipt = portableRecoveryManifest(input);
  assert.equal(receipt.status, 'VERIFIED_OFFLINE');
  assert.equal(receipt.execution, false);
  assert.equal(receipt.network_access, false);
  assert.equal(receipt.external_mutation, false);
  assert.doesNotMatch(JSON.stringify(receipt), /SYNTHETIC_ONLY|"snapshot"|"key"/);
  assert.throws(() => portableRecoveryManifest({ ...input, durable: { ...durable, authority: 'UNKNOWN' } }));
  assert.throws(() => portableRecoveryManifest({ ...input, fenceProof: null }));
  assert.throws(() => portableRecoveryManifest({ ...input, targetRunner: A }));
});
