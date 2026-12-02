import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeCursorAuthValue, isSealedCursorToken } from './safe-storage.js';

/**
 * Read-only access to Cursor IDE local auth metadata.
 * Access/refresh tokens are used in-memory only and MUST never be logged or written to reports.
 */
export interface LocalCursorIdentity {
  email: string | null;
  membershipType: string | null;
  subscriptionStatus: string | null;
  hasAccessToken: boolean;
}

function stateDbPath(): string | null {
  const candidates: string[] = [];
  if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(
      join(process.env.APPDATA, 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    );
  }
  if (process.platform === 'darwin') {
    candidates.push(
      join(
        homedir(),
        'Library',
        'Application Support',
        'Cursor',
        'User',
        'globalStorage',
        'state.vscdb',
      ),
    );
  }
  if (process.platform === 'linux') {
    candidates.push(
      join(homedir(), '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    );
  }
  return candidates.find((p) => existsSync(p)) ?? null;
}

function openDb(): DatabaseSync | null {
  const path = stateDbPath();
  if (!path) return null;
  return new DatabaseSync(path, { readOnly: true });
}

function readItem(db: DatabaseSync, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key) as
      | { value: unknown }
      | undefined;
    if (!row?.value) return null;
    let v = String(row.value);
    // Values are sometimes JSON-encoded strings
    if (v.startsWith('"') && v.endsWith('"')) {
      try {
        v = JSON.parse(v) as string;
      } catch {
        v = v.slice(1, -1);
      }
    }
    return v || null;
  } catch {
    return null;
  }
}

function readDecodedAuthItem(db: DatabaseSync, key: string): string | null {
  const raw = readItem(db, key);
  if (!raw) return null;
  const decoded = decodeCursorAuthValue(raw, stateDbPath());
  // Never return sealed ciphertext — callers would send it as Bearer and get 401.
  if (!decoded || isSealedCursorToken(decoded)) return null;
  return decoded;
}

export function readLocalIdentity(): LocalCursorIdentity {
  const db = openDb();
  if (!db) {
    return {
      email: null,
      membershipType: null,
      subscriptionStatus: null,
      hasAccessToken: false,
    };
  }
  try {
    const rawToken = readItem(db, 'cursorAuth/accessToken');
    const token = readDecodedAuthItem(db, 'cursorAuth/accessToken');
    return {
      email: readItem(db, 'cursorAuth/cachedEmail'),
      membershipType: readItem(db, 'cursorAuth/stripeMembershipType'),
      subscriptionStatus: readItem(db, 'cursorAuth/stripeSubscriptionStatus'),
      // Signed-in IDE even when we cannot decrypt yet (sealed storage).
      hasAccessToken: Boolean(token || rawToken),
    };
  } finally {
    db.close();
  }
}

/**
 * Returns the IDE access token for a single in-process usage request.
 * Caller must not persist, log, or include this in reports.
 */
export function readAccessTokenEphemeral(): string | null {
  const db = openDb();
  if (!db) return null;
  try {
    return readDecodedAuthItem(db, 'cursorAuth/accessToken');
  } finally {
    db.close();
  }
}

/** Decrypted refresh token for in-memory OAuth refresh only. */
export function readRefreshTokenEphemeral(): string | null {
  const db = openDb();
  if (!db) return null;
  try {
    return readDecodedAuthItem(db, 'cursorAuth/refreshToken');
  } finally {
    db.close();
  }
}
