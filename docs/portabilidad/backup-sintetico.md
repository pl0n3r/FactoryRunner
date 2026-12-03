# Sobre autenticado de backup/restore sintético (#728)

**Solo ensayo offline.** No es un backup de archivos, ni una fuente de autoridad,
ni un mecanismo de recuperación productiva. No usa red, disco, datos reales,
credenciales, proveedores ni permisos de ejecución.

## Contrato v1

- `sealPortableBackupEnvelope(manifestIdentity, payload, fixtureKey)` devuelve
  un header y bytes `nonce (12) || tag (16) || ciphertext`, compatibles con el
  hash del artefacto de [#718](recuperacion-equipo.md). Usa AES-256-GCM, un
  nonce CSPRNG nuevo por operación y clave de 32 bytes explícita del fixture.
- `manifestIdentity` contiene exactamente el núcleo del manifiesto #718 **sin**
  `artifact_sha256` ni `fingerprint`. AAD es el JSON UTF-8 del array ordenado
  `["FactoryRunner/portable-backup-envelope/v1", envelope_version, schema_version,
  origin, release_version, release_sha, manifest_identity_sha256]`.
  El último campo es `stableSha256(manifestIdentity)`. No se liga el fingerprint
  final directamente: incluirlo causaría una dependencia circular, porque #718
  calcula ese fingerprint sobre el hash del artefacto que contiene el tag GCM.
- Payload cerrado: `{ kind: "SYNTHETIC_ONLY", snapshot: <SHA-256 hex minúsculo> }`.
  No hay texto libre ni blobs arbitrarios. Se exige la longitud exacta de su JSON
  canónico; la forma por sí sola no certifica procedencia, por lo que el llamador
  debe construir exclusivamente fixtures públicos y sintéticos.
- `openPortableBackupEnvelope(manifestIdentity, envelope, fixtureKey)` exige
  identidad esperada independiente, forma y tamaños exactos, tag válido y JSON
  canónico. Devuelve solamente evidencia sintética tipada y flags inertes;
  no plaintext serializado, clave, logs ni detalles de errores. Las copias de
  clave y buffers de plaintext se limpian best-effort, no se promete borrado
  completo de memoria del runtime. El llamador conserva su propia clave.

## Integración con #718

Tras sellar, calcular `artifact_sha256 = SHA256(artifact)` y generar el manifiesto
final con `fingerprint = stableSha256(core)` incluyendo ese hash. El pin esperado
del control plane ficticio sigue siendo independiente. Verificar el sobre y el
manifiesto con `portableRecoveryManifest` por separado; comparar el snapshot
restaurado con el snapshot canónico antes de utilizar evidencia. No cambiar ni
sustituir expiración, identidad B, fencing, estado durable ni deduplicación de
#718. Ambas operaciones mantienen `execution=false`.

Prueba: `node --experimental-strip-types --test tests/portable-backup-envelope.test.ts`.
La suite comprueba nonce nuevo, roundtrip, adulteración, truncado, AAD, claves,
forma y límites, payload no sintético con tag válido y compatibilidad #718.
No acredita RPO/RTO, recuperación real ni permisos #465/#606/#607. Reversión:
revert del squash de estos tres archivos, sin cambios de estado persistente.
