import { execFileSync } from "node:child_process";
import {
  AUDIT_AAD,
  DISCOVERED_AAD,
  EVENT_AAD,
  SQLITE_DB_AAD,
  decryptBinaryBlob,
  decryptSymmetricJson,
  encryptBinaryBlob,
  encryptSymmetricJson,
  generateMasterKeyMaterial,
  isSealedBoxEnvelope,
  isSymmetricEnvelope,
  openSealedBox,
  parseMasterKeyMaterial,
  sealWithPublicKey,
  type MasterKeyMaterial,
  type SealedBoxEnvelope,
  type SymmetricEnvelope,
} from "../../../shared/crypto_envelope.ts";
import { pathExists, readTextFileOrNull } from "../../../shared/fs_read.ts";
import { atomicWriteText } from "../../../shared/fs_write.ts";
import {
  ownProp,
  parseJsonObject,
  parseJsonUnknown,
} from "../../../shared/json.ts";
import type {
  CapturedEvent,
  DiscoveredContact,
} from "../../../shared/types.ts";
import type { DpapiProtector } from "../contracts/storage_types.ts";

const DPAPI_SCHEME = "dpapi-current-user";
const RAW_FALLBACK_SCHEME = "raw-file-0600";
const DPAPI_ENTROPY_B64 = Buffer.from(
  "antigravity-whatsapp-web-at-rest-v1",
  "utf-8",
).toString("base64");
const WINDOWS_PS_ABS =
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const DPAPI_TIMEOUT_MS = 10_000;

export interface UnwrapOutcome {
  readonly value: unknown;
  readonly wasPlaintext: boolean;
}

export interface AtRestCipher {
  readonly scheme: string;
  encryptEvent(event: CapturedEvent): SymmetricEnvelope;
  decryptEventOrLegacy(raw: unknown): UnwrapOutcome | null;
  encryptDiscovered(list: readonly DiscoveredContact[]): SymmetricEnvelope;
  decryptDiscoveredOrLegacy(raw: unknown): UnwrapOutcome | null;
  sealAudit(record: unknown): SealedBoxEnvelope;
  decryptAuditOrLegacy(raw: unknown): UnwrapOutcome | null;
  encryptDbBytes(plain: Uint8Array): Buffer;
  decryptDbBytes(blob: Uint8Array): Uint8Array | null;
  rotateKeys(): void;
}

export interface CreateAtRestKeyStoreOptions {
  storeKeyPath: string;
  auditPubKeyPath: string;
  protector?: DpapiProtector;
}

function buildDpapiScript(method: "Protect" | "Unprotect"): string {
  return [
    "Add-Type -AssemblyName System.Security;",
    "$in=[Console]::In.ReadToEnd().Trim();",
    "$b=[Convert]::FromBase64String($in);",
    `$e=[Convert]::FromBase64String('${DPAPI_ENTROPY_B64}');`,
    `$out=[Security.Cryptography.ProtectedData]::${method}($b,$e,[Security.Cryptography.DataProtectionScope]::CurrentUser);`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join(" ");
}

function runWindowsDpapi(
  method: "Protect" | "Unprotect",
  data: Buffer,
): Buffer {
  const psExe = pathExists(WINDOWS_PS_ABS) ? WINDOWS_PS_ABS : "powershell.exe";
  const stdout = execFileSync(
    psExe,
    ["-NoProfile", "-NonInteractive", "-Command", buildDpapiScript(method)],
    {
      input: data.toString("base64"),
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: DPAPI_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    },
  ).trim();
  if (!stdout) {
    throw new Error(`Windows DPAPI ${method} returned empty output.`);
  }
  return Buffer.from(stdout, "base64");
}

function createWindowsDpapiProtector(): DpapiProtector {
  if (process.platform !== "win32") {
    return {
      scheme: RAW_FALLBACK_SCHEME,
      protect: (plain) => Buffer.from(plain),
      unprotect: (cipher) => Buffer.from(cipher),
    };
  }
  return {
    scheme: DPAPI_SCHEME,
    protect: (plain) => runWindowsDpapi("Protect", plain),
    unprotect: (cipher) => runWindowsDpapi("Unprotect", cipher),
  };
}

function persistKeyFiles(
  storeKeyPath: string,
  auditPubKeyPath: string,
  material: MasterKeyMaterial,
  protector: DpapiProtector,
): void {
  const plainBytes = Buffer.from(JSON.stringify(material), "utf-8");
  const wrapped = protector.protect(plainBytes);
  const storeEnvelope = {
    v: 1,
    scheme: protector.scheme,
    blob: wrapped.toString("base64"),
  };
  atomicWriteText(storeKeyPath, `${JSON.stringify(storeEnvelope, null, 2)}\n`);
  const pubDoc = {
    v: 1,
    alg: "x25519",
    pub: material.auditPubB64,
  };
  atomicWriteText(auditPubKeyPath, `${JSON.stringify(pubDoc, null, 2)}\n`);
}

function loadExistingMasterKey(
  storeKeyPath: string,
  protector: DpapiProtector,
): MasterKeyMaterial {
  const raw = readTextFileOrNull(storeKeyPath);
  if (raw === null) {
    throw new Error(`Unable to read existing key store: ${storeKeyPath}`);
  }
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) {
    throw new Error(`Corrupt key store JSON: ${parsed.error}`);
  }
  const v = ownProp(parsed.value, "v");
  const scheme = ownProp(parsed.value, "scheme");
  const blob = ownProp(parsed.value, "blob");
  if (v !== 1 || scheme !== protector.scheme || typeof blob !== "string") {
    throw new Error(
      `Unsupported or mismatched key store scheme "${String(scheme)}".`,
    );
  }
  const unwrapped = protector.unprotect(Buffer.from(blob, "base64"));
  const decoded = parseJsonUnknown(unwrapped.toString("utf-8"));
  if (!decoded.ok) {
    throw new Error(`Failed parsing decrypted key material: ${decoded.error}`);
  }
  const material = parseMasterKeyMaterial(decoded.value);
  if (!material) {
    throw new Error("Decrypted key material failed schema validation.");
  }
  return material;
}

function ensureAuditPubMatches(
  auditPubKeyPath: string,
  auditPubB64: string,
): void {
  const expected = `${JSON.stringify({ v: 1, alg: "x25519", pub: auditPubB64 }, null, 2)}\n`;
  if (readTextFileOrNull(auditPubKeyPath) !== expected) {
    atomicWriteText(auditPubKeyPath, expected);
  }
}

export function createAtRestKeyStore(
  options: CreateAtRestKeyStoreOptions,
): AtRestCipher {
  const protector = options.protector ?? createWindowsDpapiProtector();
  let material: MasterKeyMaterial;
  if (pathExists(options.storeKeyPath)) {
    material = loadExistingMasterKey(options.storeKeyPath, protector);
    ensureAuditPubMatches(options.auditPubKeyPath, material.auditPubB64);
  } else {
    material = generateMasterKeyMaterial();
    persistKeyFiles(
      options.storeKeyPath,
      options.auditPubKeyPath,
      material,
      protector,
    );
  }
  let aesKey = Buffer.from(material.aesKeyB64, "base64");

  return {
    scheme: protector.scheme,
    encryptEvent: (event) => encryptSymmetricJson(event, aesKey, EVENT_AAD),
    decryptEventOrLegacy: (raw) => {
      if (!isSymmetricEnvelope(raw)) {
        return { value: raw, wasPlaintext: true };
      }
      const dec = decryptSymmetricJson(raw, aesKey, EVENT_AAD);
      return dec.ok ? { value: dec.value, wasPlaintext: false } : null;
    },
    encryptDiscovered: (list) =>
      encryptSymmetricJson(list, aesKey, DISCOVERED_AAD),
    decryptDiscoveredOrLegacy: (raw) => {
      if (!isSymmetricEnvelope(raw)) {
        return { value: raw, wasPlaintext: true };
      }
      const dec = decryptSymmetricJson(raw, aesKey, DISCOVERED_AAD);
      return dec.ok ? { value: dec.value, wasPlaintext: false } : null;
    },
    sealAudit: (record) =>
      sealWithPublicKey(record, material.auditPubB64, AUDIT_AAD),
    decryptAuditOrLegacy: (raw) => {
      if (!isSealedBoxEnvelope(raw)) {
        return { value: raw, wasPlaintext: true };
      }
      const dec = openSealedBox(raw, material.auditPrivB64, AUDIT_AAD);
      return dec.ok ? { value: dec.value, wasPlaintext: false } : null;
    },
    encryptDbBytes: (plain) => encryptBinaryBlob(plain, aesKey, SQLITE_DB_AAD),
    decryptDbBytes: (blob) => {
      const dec = decryptBinaryBlob(blob, aesKey, SQLITE_DB_AAD);
      return dec.ok ? dec.data : null;
    },
    rotateKeys: () => {
      material = generateMasterKeyMaterial();
      aesKey = Buffer.from(material.aesKeyB64, "base64");
      persistKeyFiles(
        options.storeKeyPath,
        options.auditPubKeyPath,
        material,
        protector,
      );
    },
  };
}
