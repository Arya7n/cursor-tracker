import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  readAccessTokenEphemeral,
  readRefreshTokenEphemeral,
} from './local-session.js';

/** Public client id used by Cursor desktop / community tooling for refresh. */
const CURSOR_OAUTH_CLIENT_ID = 'KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB';
const OAUTH_TOKEN_URL = 'https://api2.cursor.sh/oauth/token';

/**
 * Resolve a usable Bearer access token for DashboardService / usage APIs.
 * Prefers decrypted IDE session, refreshes when near expiry, then CLI auth files.
 */
export async function resolveAccessToken(): Promise<{
  token: string | null;
  source: string | null;
  reason: string;
}> {
  const ide = readAccessTokenEphemeral();
  if (ide) {
    if (!isJwtExpired(ide, 60)) {
      return { token: ide, source: 'ide-session', reason: 'Cursor IDE access token' };
    }
    const refreshed = await refreshAccessToken(readRefreshTokenEphemeral());
    if (refreshed) {
      return {
        token: refreshed,
        source: 'ide-refresh',
        reason: 'Refreshed expired IDE access token',
      };
    }
  }

  const cli = readCliAccessToken();
  if (cli) {
    if (!isJwtExpired(cli, 60)) {
      return { token: cli, source: 'cursor-agent', reason: 'cursor-agent auth store' };
    }
  }

  if (ide && isSealedLooking(ide)) {
    return {
      token: null,
      source: null,
      reason:
        'Cursor IDE token is encrypted at rest (cursor-safe-storage) and could not be decrypted on this platform',
    };
  }

  return {
    token: null,
    source: null,
    reason:
      'No usable Cursor access token. Sign in to Cursor Desktop (or run `agent login`), then retry.',
  };
}

function isSealedLooking(token: string): boolean {
  return token.startsWith('cursor-safe-storage:');
}

function isJwtExpired(token: string, skewSeconds = 0): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') {
    // Non-JWT tokens: treat as usable and let the API decide.
    return false;
  }
  return Date.now() / 1000 >= payload.exp - skewSeconds;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(pad, 'base64').toString('utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

async function refreshAccessToken(
  refreshToken: string | null,
): Promise<string | null> {
  if (!refreshToken || refreshToken.startsWith('cursor-safe-storage:')) {
    return null;
  }
  try {
    const res = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: CURSOR_OAUTH_CLIENT_ID,
        refresh_token: refreshToken,
      }),
    });
    const body = (await res.json()) as {
      access_token?: string;
      shouldLogout?: boolean;
    };
    if (!res.ok || body.shouldLogout || !body.access_token) return null;
    return body.access_token;
  } catch {
    return null;
  }
}

function readCliAccessToken(): string | null {
  const candidates: string[] = [];
  if (process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, 'Cursor', 'auth.json'));
  }
  candidates.push(join(homedir(), '.cursor', 'auth.json'));
  candidates.push(join(homedir(), '.config', 'cursor', 'auth.json'));

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      const token =
        pickString(raw.accessToken) ||
        pickString(raw.access_token) ||
        pickString(raw.token);
      if (token && !token.startsWith('cursor-safe-storage:')) return token;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function pickString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
