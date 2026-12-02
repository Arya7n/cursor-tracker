import { spawnSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Cursor 3.27+ seals IDE tokens with Electron safeStorage. */
export const CURSOR_SAFE_STORAGE_PREFIX = 'cursor-safe-storage:v1:';

const WIN_VERSION = 'v10';
const WIN_NONCE_LEN = 12;
const WIN_TAG_LEN = 16;
const WIN_KEY_LEN = 32;
const DPAPI_PREFIX = 'DPAPI';

let cachedOsCryptKey: Buffer | null | undefined;

export function isSealedCursorToken(value: string | null | undefined): boolean {
  return Boolean(value && value.startsWith(CURSOR_SAFE_STORAGE_PREFIX));
}

/**
 * Decode a Cursor IDE auth value.
 * Plain JWTs pass through. Sealed `cursor-safe-storage:v1:` blobs are
 * decrypted with Chromium OSCrypt (Windows DPAPI + AES-256-GCM).
 */
export function decodeCursorAuthValue(
  value: string | null,
  stateDbPath: string | null,
): string | null {
  if (!value) return null;
  if (!isSealedCursorToken(value)) return value;
  if (process.platform !== 'win32') {
    // macOS uses the "Cursor Safe Storage" keychain item; not wired yet.
    return null;
  }
  if (!stateDbPath) return null;

  const localStatePath = findLocalStatePath(stateDbPath);
  if (!localStatePath) return null;

  try {
    const key = loadWindowsOsCryptKey(localStatePath);
    const b64 = value.slice(CURSOR_SAFE_STORAGE_PREFIX.length);
    const blob = Buffer.from(b64, 'base64');
    if (blob.length < WIN_VERSION.length + WIN_NONCE_LEN + WIN_TAG_LEN) {
      return null;
    }
    if (blob.subarray(0, WIN_VERSION.length).toString('latin1') !== WIN_VERSION) {
      // Legacy plain-DPAPI Electron blobs (pre-v10) are uncommon for Cursor 3.27+.
      return tryLegacyDpapiString(blob);
    }
    return windowsAesGcmDecrypt(blob, key);
  } catch {
    return null;
  }
}

function findLocalStatePath(stateDbPath: string): string | null {
  // .../Cursor/User/globalStorage/state.vscdb → .../Cursor/Local State
  let dir = dirname(stateDbPath);
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'Local State');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (process.env.APPDATA) {
    const fallback = join(process.env.APPDATA, 'Cursor', 'Local State');
    if (existsSync(fallback)) return fallback;
  }
  return null;
}

function loadWindowsOsCryptKey(localStatePath: string): Buffer {
  if (cachedOsCryptKey) return cachedOsCryptKey;

  const parsed = JSON.parse(readFileSync(localStatePath, 'utf8')) as {
    os_crypt?: { encrypted_key?: string };
  };
  const encKeyB64 = parsed.os_crypt?.encrypted_key;
  if (!encKeyB64 || typeof encKeyB64 !== 'string') {
    throw new Error('Local State missing os_crypt.encrypted_key');
  }
  const encKey = Buffer.from(encKeyB64, 'base64');
  if (encKey.subarray(0, DPAPI_PREFIX.length).toString('latin1') !== DPAPI_PREFIX) {
    throw new Error('Unexpected OSCrypt key prefix');
  }
  const key = windowsUnprotectBuffer(encKey.subarray(DPAPI_PREFIX.length));
  if (key.length !== WIN_KEY_LEN) {
    throw new Error(`OSCrypt key length ${key.length}, expected ${WIN_KEY_LEN}`);
  }
  cachedOsCryptKey = key;
  return key;
}

function windowsAesGcmDecrypt(blob: Buffer, key32: Buffer): string {
  const nonce = blob.subarray(WIN_VERSION.length, WIN_VERSION.length + WIN_NONCE_LEN);
  const tag = blob.subarray(blob.length - WIN_TAG_LEN);
  const ciphertext = blob.subarray(
    WIN_VERSION.length + WIN_NONCE_LEN,
    blob.length - WIN_TAG_LEN,
  );
  const decipher = createDecipheriv('aes-256-gcm', key32, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
    'utf8',
  );
}

function tryLegacyDpapiString(blob: Buffer): string | null {
  const plain = windowsUnprotectBuffer(blob);
  return plain.length > 0 ? plain.toString('utf8') : null;
}

function windowsUnprotectBuffer(blob: Buffer): Buffer {
  const b64 = blob.toString('base64');
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    `$bytes=[Convert]::FromBase64String('${b64}')`,
    '$dec=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($dec)',
  ].join(';');
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      script,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  if (r.status !== 0) return Buffer.alloc(0);
  const out = (r.stdout || '').replace(/\r?\n/g, '').trim();
  return out ? Buffer.from(out, 'base64') : Buffer.alloc(0);
}
