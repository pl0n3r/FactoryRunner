import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { asRecord, exactKeys, integer, semver, stableSha256, uuid } from './validation.ts';

const SCOPE = Object.freeze({
  scope: 'SYNTHETIC_OFFLINE' as const, execution: false as const,
  network_access: false as const, external_mutation: false as const,
});
const DOMAIN = 'FactoryRunner/portable-backup-envelope/v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const CLEAR_BYTES = Buffer.byteLength(JSON.stringify({ kind: 'SYNTHETIC_ONLY', snapshot: '0'.repeat(64) }));
const ERROR = 'Synthetic backup envelope rejected.';

function requireCondition(condition: unknown): asserts condition {
  if (!condition) throw new TypeError(ERROR);
}

function closed(input: unknown, fields: readonly string[]) {
  const record = asRecord(input, 'synthetic backup');
  const proto = Object.getPrototypeOf(record);
  requireCondition(proto === Object.prototype || proto === null);
  exactKeys(record, fields, 'synthetic backup');
  requireCondition(fields.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(record, key)!, 'value')));
  return record;
}

function digest(input: unknown, size = 64): string {
  requireCondition(typeof input === 'string' && input.length === size && !/[^a-f0-9]/.test(input));
  return input;
}

function canonicalUuid(input: unknown, label: string): string {
  const normalized = uuid(input, label);
  requireCondition(input === normalized);
  return normalized;
}

/** The identity of the #718 manifest before artifact_sha256/fingerprint exist. */
function manifestHeader(input: unknown) {
  const manifest = closed(input, [
    'schema_version', 'origin', 'release_version', 'release_sha', 'created_at', 'expires_at',
    'source_runner_id', 'order_id', 'source_lease_id', 'source_generation', 'handoff_fingerprint',
  ]);
  requireCondition(manifest.schema_version === 1 && manifest.origin === 'SYNTHETIC_OFFLINE');
  const created = integer(manifest.created_at, 'created_at', 1);
  const expires = integer(manifest.expires_at, 'expires_at', created + 1);
  requireCondition(expires - created <= 86_400);
  const identity = {
    schema_version: 1, origin: 'SYNTHETIC_OFFLINE',
    release_version: semver(manifest.release_version, 'release_version'),
    release_sha: digest(manifest.release_sha, 40), created_at: created, expires_at: expires,
    source_runner_id: canonicalUuid(manifest.source_runner_id, 'source_runner_id'),
    order_id: canonicalUuid(manifest.order_id, 'order_id'),
    source_lease_id: canonicalUuid(manifest.source_lease_id, 'source_lease_id'),
    source_generation: integer(manifest.source_generation, 'source_generation', 1),
    handoff_fingerprint: digest(manifest.handoff_fingerprint),
  };
  return Object.freeze({
    envelope_version: 1, schema_version: identity.schema_version, origin: identity.origin,
    release_version: identity.release_version, release_sha: identity.release_sha,
    manifest_identity_sha256: stableSha256(identity),
  });
}

type Header = ReturnType<typeof manifestHeader>;

function aad(header: Header): Buffer {
  return Buffer.from(JSON.stringify([DOMAIN, header.envelope_version, header.schema_version,
    header.origin, header.release_version, header.release_sha, header.manifest_identity_sha256]), 'utf8');
}

function evidence(input: unknown) {
  const payload = closed(input, ['kind', 'snapshot']);
  requireCondition(payload.kind === 'SYNTHETIC_ONLY');
  return Object.freeze({ kind: 'SYNTHETIC_ONLY' as const, snapshot: digest(payload.snapshot) });
}

function copyBytes(input: unknown, length: number): Buffer {
  requireCondition(input instanceof Uint8Array && ArrayBuffer.isView(input));
  const proto = Object.getPrototypeOf(input);
  requireCondition(proto === Uint8Array.prototype || proto === Buffer.prototype);
  // Read intrinsic typed-array properties, never caller-supplied getters.
  const intrinsic = Object.getPrototypeOf(Uint8Array.prototype);
  const buffer: unknown = Reflect.get(intrinsic, 'buffer', input);
  requireCondition(buffer instanceof ArrayBuffer && Reflect.get(intrinsic, 'byteLength', input) === length);
  const offset: number = Reflect.get(intrinsic, 'byteOffset', input);
  return Buffer.from(new Uint8Array(buffer, offset, length));
}

/** Encrypt only the closed synthetic #718 evidence schema, never arbitrary files. */
export function sealPortableBackupEnvelope(manifest: unknown, payload: unknown, fixtureKey: unknown) {
  let key: Buffer | undefined;
  let clear: Buffer | undefined;
  try {
    const header = manifestHeader(manifest);
    clear = Buffer.from(JSON.stringify(evidence(payload)), 'utf8');
    requireCondition(clear.length === CLEAR_BYTES);
    key = copyBytes(fixtureKey, 32);
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad(header));
    const encrypted = Buffer.concat([cipher.update(clear), cipher.final()]);
    // Compatible with the #718 artifact hash: nonce || tag || ciphertext.
    const artifact = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
    return Object.freeze({ ...SCOPE, header, artifact });
  } catch {
    throw new TypeError(ERROR);
  } finally {
    key?.fill(0);
    clear?.fill(0);
  }
}

/** Verify expected identity and authenticate before parsing or releasing any evidence. */
export function openPortableBackupEnvelope(manifest: unknown, input: unknown, fixtureKey: unknown) {
  let key: Buffer | undefined;
  let pending: Buffer | undefined;
  let tail: Buffer | undefined;
  let clear: Buffer | undefined;
  let canonical: Buffer | undefined;
  try {
    const expected = manifestHeader(manifest);
    const envelope = closed(input, ['scope', 'execution', 'network_access', 'external_mutation', 'header', 'artifact']);
    requireCondition(envelope.scope === SCOPE.scope && envelope.execution === false
      && envelope.network_access === false && envelope.external_mutation === false);
    const header = closed(envelope.header, Object.keys(expected));
    requireCondition(Object.entries(expected).every(([field, value]) => header[field] === value));
    const artifact = copyBytes(envelope.artifact, NONCE_BYTES + TAG_BYTES + CLEAR_BYTES);
    key = copyBytes(fixtureKey, 32);
    const decipher = createDecipheriv('aes-256-gcm', key, artifact.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(expected));
    decipher.setAuthTag(artifact.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
    pending = decipher.update(artifact.subarray(NONCE_BYTES + TAG_BYTES));
    tail = decipher.final(); // No parsing or return before authentication succeeds.
    clear = Buffer.concat([pending, tail]);
    const restored = evidence(JSON.parse(clear.toString('utf8')));
    canonical = Buffer.from(JSON.stringify(restored), 'utf8');
    requireCondition(clear.equals(canonical)); // Reject noncanonical/duplicate JSON and invalid UTF-8.
    return Object.freeze({ ...SCOPE, evidence: restored });
  } catch {
    throw new TypeError(ERROR);
  } finally {
    key?.fill(0);
    pending?.fill(0);
    tail?.fill(0);
    clear?.fill(0);
    canonical?.fill(0);
  }
}
