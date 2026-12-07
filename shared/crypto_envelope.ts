import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { isPlainObject, ownProp, parseJsonUnknown } from "./json.ts";
import { errorMessage } from "./types.ts";

export const EVENT_AAD = "whatsapp-web:events:v1";
export const DISCOVERED_AAD = "whatsapp-web:discovered:v1";
export const AUDIT_AAD = "whatsapp-web:audit:v1";
export const SQLITE_DB_AAD = "whatsapp-web:sqlite-db:v1";

const ENVELOPE_VERSION = 1 as const;
const BINARY_MAGIC = Buffer.from("WASQ", "ascii");
const BINARY_HEADER_BYTES = BINARY_MAGIC.length + 1 + 12 + 16;
const AES_ALG = "aes-256-gcm" as const;
const SEALED_ALG = "x25519-aes-256-gcm" as const;
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

export interface SymmetricEnvelope {
  readonly v: typeof ENVELOPE_VERSION;
  readonly alg: typeof AES_ALG;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

export interface SealedBoxEnvelope {
  readonly v: typeof ENVELOPE_VERSION;
  readonly alg: typeof SEALED_ALG;
  readonly epk: string;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

export interface MasterKeyMaterial {
  readonly version: typeof ENVELOPE_VERSION;
  readonly aesKeyB64: string;
  readonly auditPubB64: string;
  readonly auditPrivB64: string;
}

export type CryptoDecodeResult =
  { ok: true; value: unknown } | { ok: false; error: string };

export type BinaryDecodeResult =
  { ok: true; data: Uint8Array } | { ok: false; error: string };

function decodeBase64Strict(raw: unknown, exactBytes?: number): Buffer | null {
  if (typeof raw !== "string" || raw.length === 0 || !BASE64_RE.test(raw)) {
    return null;
  }
  const buf = Buffer.from(raw, "base64");
  if (exactBytes !== undefined && buf.length !== exactBytes) {
    return null;
  }
  return buf;
}

function decryptGcmBuffer(
  key: Buffer,
  iv: Buffer,
  tag: Buffer,
  ct: Buffer,
  aad: Buffer,
): CryptoDecodeResult {
  try {
    const decipher = createDecipheriv(AES_ALG, key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    return parseJsonUnknown(plain.toString("utf-8"));
  } catch (err) {
    return { ok: false, error: `GCM decrypt failed: ${errorMessage(err)}` };
  }
}

export function isSymmetricEnvelope(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    ownProp(value, "v") === ENVELOPE_VERSION &&
    ownProp(value, "alg") === AES_ALG
  );
}

export function isSealedBoxEnvelope(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    ownProp(value, "v") === ENVELOPE_VERSION &&
    ownProp(value, "alg") === SEALED_ALG
  );
}

export function encryptSymmetricJson(
  value: unknown,
  key: Buffer,
  aad: string,
): SymmetricEnvelope {
  if (key.length !== AES_KEY_BYTES) {
    throw new Error("Invalid AES-256 key length.");
  }
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv(AES_ALG, key, iv);
  cipher.setAAD(Buffer.from(aad, "utf-8"));
  const plain = Buffer.from(JSON.stringify(value), "utf-8");
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: ENVELOPE_VERSION,
    alg: AES_ALG,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
}

export function decryptSymmetricJson(
  envelope: unknown,
  key: Buffer,
  aad: string,
): CryptoDecodeResult {
  if (!isPlainObject(envelope) || !isSymmetricEnvelope(envelope)) {
    return { ok: false, error: "Invalid symmetric envelope." };
  }
  if (key.length !== AES_KEY_BYTES) {
    return { ok: false, error: "Invalid AES-256 key length." };
  }
  const iv = decodeBase64Strict(ownProp(envelope, "iv"), GCM_IV_BYTES);
  const tag = decodeBase64Strict(ownProp(envelope, "tag"), GCM_TAG_BYTES);
  const ct = decodeBase64Strict(ownProp(envelope, "ct"));
  if (!iv || !tag || !ct) {
    return { ok: false, error: "Malformed symmetric envelope fields." };
  }
  return decryptGcmBuffer(key, iv, tag, ct, Buffer.from(aad, "utf-8"));
}

export function encryptBinaryBlob(
  plain: Uint8Array,
  key: Buffer,
  aad: string,
): Buffer {
  if (key.length !== AES_KEY_BYTES) {
    throw new Error("Invalid AES-256 key length.");
  }
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv(AES_ALG, key, iv);
  cipher.setAAD(Buffer.from(aad, "utf-8"));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([
    BINARY_MAGIC,
    Buffer.from([ENVELOPE_VERSION]),
    iv,
    tag,
    ct,
  ]);
}

export function decryptBinaryBlob(
  blob: Uint8Array,
  key: Buffer,
  aad: string,
): BinaryDecodeResult {
  if (key.length !== AES_KEY_BYTES) {
    return { ok: false, error: "Invalid AES-256 key length." };
  }
  const buf = Buffer.isBuffer(blob)
    ? blob
    : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (buf.length < BINARY_HEADER_BYTES) {
    return { ok: false, error: "Truncated encrypted binary blob." };
  }
  if (
    !buf.subarray(0, BINARY_MAGIC.length).equals(BINARY_MAGIC) ||
    buf[BINARY_MAGIC.length] !== ENVELOPE_VERSION
  ) {
    return { ok: false, error: "Unsupported encrypted binary header." };
  }
  const ivStart = BINARY_MAGIC.length + 1;
  const tagStart = ivStart + GCM_IV_BYTES;
  const ctStart = tagStart + GCM_TAG_BYTES;
  try {
    const decipher = createDecipheriv(
      AES_ALG,
      key,
      buf.subarray(ivStart, tagStart),
    );
    decipher.setAAD(Buffer.from(aad, "utf-8"));
    decipher.setAuthTag(buf.subarray(tagStart, ctStart));
    const plain = Buffer.concat([
      decipher.update(buf.subarray(ctStart)),
      decipher.final(),
    ]);
    return { ok: true, data: plain };
  } catch (err) {
    return {
      ok: false,
      error: `Binary GCM decrypt failed: ${errorMessage(err)}`,
    };
  }
}

function deriveSealedKey(
  sharedSecret: Buffer,
  ephPubDer: Buffer,
  aad: string,
): Buffer {
  const derived = hkdfSync(
    "sha256",
    sharedSecret,
    ephPubDer,
    Buffer.from(aad, "utf-8"),
    AES_KEY_BYTES,
  );
  return Buffer.from(derived);
}

export function sealWithPublicKey(
  value: unknown,
  recipientPubDerB64: string,
  aad: string,
): SealedBoxEnvelope {
  const recipientPubDer = decodeBase64Strict(recipientPubDerB64);
  if (!recipientPubDer) {
    throw new Error("Invalid X25519 recipient public key.");
  }
  const recipientPub = createPublicKey({
    key: recipientPubDer,
    format: "der",
    type: "spki",
  });
  const eph = generateKeyPairSync("x25519");
  const ephPubDer = eph.publicKey.export({ format: "der", type: "spki" });
  const shared = diffieHellman({
    privateKey: eph.privateKey,
    publicKey: recipientPub,
  });
  const key = deriveSealedKey(shared, ephPubDer, aad);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv(AES_ALG, key, iv);
  cipher.setAAD(Buffer.concat([Buffer.from(aad, "utf-8"), ephPubDer]));
  const plain = Buffer.from(JSON.stringify(value), "utf-8");
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    v: ENVELOPE_VERSION,
    alg: SEALED_ALG,
    epk: ephPubDer.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  };
}

export function openSealedBox(
  envelope: unknown,
  recipientPrivDerB64: string,
  aad: string,
): CryptoDecodeResult {
  if (!isPlainObject(envelope) || !isSealedBoxEnvelope(envelope)) {
    return { ok: false, error: "Invalid sealed-box envelope." };
  }
  const epkDer = decodeBase64Strict(ownProp(envelope, "epk"));
  const privDer = decodeBase64Strict(recipientPrivDerB64);
  const iv = decodeBase64Strict(ownProp(envelope, "iv"), GCM_IV_BYTES);
  const tag = decodeBase64Strict(ownProp(envelope, "tag"), GCM_TAG_BYTES);
  const ct = decodeBase64Strict(ownProp(envelope, "ct"));
  if (!epkDer || !privDer || !iv || !tag || !ct) {
    return { ok: false, error: "Malformed sealed-box envelope fields." };
  }
  try {
    const ephPub = createPublicKey({
      key: epkDer,
      format: "der",
      type: "spki",
    });
    const privKey = createPrivateKey({
      key: privDer,
      format: "der",
      type: "pkcs8",
    });
    const shared = diffieHellman({ privateKey: privKey, publicKey: ephPub });
    const key = deriveSealedKey(shared, epkDer, aad);
    const boundAad = Buffer.concat([Buffer.from(aad, "utf-8"), epkDer]);
    return decryptGcmBuffer(key, iv, tag, ct, boundAad);
  } catch (err) {
    return { ok: false, error: `Sealed box open failed: ${errorMessage(err)}` };
  }
}

export function generateMasterKeyMaterial(): MasterKeyMaterial {
  const pair = generateKeyPairSync("x25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  return {
    version: ENVELOPE_VERSION,
    aesKeyB64: randomBytes(AES_KEY_BYTES).toString("base64"),
    auditPubB64: pair.publicKey.toString("base64"),
    auditPrivB64: pair.privateKey.toString("base64"),
  };
}

export function parseMasterKeyMaterial(raw: unknown): MasterKeyMaterial | null {
  if (!isPlainObject(raw) || ownProp(raw, "version") !== ENVELOPE_VERSION) {
    return null;
  }
  const aesKeyB64 = ownProp(raw, "aesKeyB64");
  const auditPubB64 = ownProp(raw, "auditPubB64");
  const auditPrivB64 = ownProp(raw, "auditPrivB64");
  if (
    typeof aesKeyB64 !== "string" ||
    typeof auditPubB64 !== "string" ||
    typeof auditPrivB64 !== "string"
  ) {
    return null;
  }
  const aesBuf = decodeBase64Strict(aesKeyB64, AES_KEY_BYTES);
  const pubBuf = decodeBase64Strict(auditPubB64);
  const privBuf = decodeBase64Strict(auditPrivB64);
  if (!aesBuf || !pubBuf || !privBuf) {
    return null;
  }
  try {
    createPublicKey({ key: pubBuf, format: "der", type: "spki" });
    createPrivateKey({ key: privBuf, format: "der", type: "pkcs8" });
    return { version: ENVELOPE_VERSION, aesKeyB64, auditPubB64, auditPrivB64 };
  } catch {
    return null;
  }
}
