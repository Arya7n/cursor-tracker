import { resolveAccessToken } from './auth-token.js';

const DASHBOARD_BASE = 'https://api2.cursor.sh/aiserver.v1.DashboardService';
const USAGE_SUMMARY_URL = 'https://cursor.com/api/usage-summary';

export interface PlanUsageSnapshot {
  billingCycleStart: string | null;
  billingCycleEnd: string | null;
  planName: string | null;
  planPrice: string | null;
  /** e.g. INCLUDED_USAGE_PERIOD_WEEKLY from GetPlanInfo */
  includedUsagePeriod: string | null;
  includedAmountCents: number | null;
  /** Amounts in USD (converted from cents) */
  usedUsd: number | null;
  includedUsedUsd: number | null;
  bonusUsedUsd: number | null;
  limitUsd: number | null;
  remainingUsd: number | null;
  totalPercentUsed: number | null;
  autoPercentUsed: number | null;
  apiPercentUsed: number | null;
  displayMessage: string | null;
  autoDisplayMessage: string | null;
  apiDisplayMessage: string | null;
  onDemand: {
    /** Matches Settings → Plan & Usage On-Demand toggle. Null if unknown. */
    enabled: boolean | null;
    individualLimitUsd: number | null;
    individualUsedUsd: number | null;
    individualRemainingUsd: number | null;
    percentUsed: number | null;
    limitType: string | null;
  };
  rawSafe: Record<string, unknown>;
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function centsToUsd(cents: unknown): number | null {
  const n = asNumber(cents);
  if (n == null) return null;
  return Math.round(n) / 100;
}

function ratioPercent(used: number | null, limit: number | null): number | null {
  if (used == null || limit == null || limit <= 0) return null;
  return Math.round((used / limit) * 1000) / 10;
}

function asBool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

/** Cursor encodes Unlimited as 2^31-1 (or another huge sentinel), not a real cap. */
function realUsdCap(usd: number | null): number | null {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return null;
  if (usd >= 1_000_000) return null;
  return usd;
}

function msToIso(ms: unknown): string | null {
  if (typeof ms === 'string' && /^\d{4}-\d{2}-\d{2}/.test(ms)) {
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const n = typeof ms === 'string' ? Number(ms) : typeof ms === 'number' ? ms : NaN;
  if (!Number.isFinite(n)) return null;
  return new Date(n).toISOString();
}

async function postDashboard(
  path: string,
  token: string,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await fetch(`${DASHBOARD_BASE}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
    },
    body: '{}',
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { error: 'non-json', preview: text.slice(0, 200) };
  }
  return { ok: res.ok, status: res.status, body };
}

function jwtSub(token: string): string | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(pad, 'base64').toString('utf8')) as {
      sub?: unknown;
    };
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

function sessionCookieFor(token: string): string | null {
  const sub = jwtSub(token);
  if (!sub) return null;
  return `WorkosCursorSessionToken=${encodeURIComponent(`${sub}::${token}`)}`;
}

async function fetchUsageSummary(
  token: string,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const cookie = sessionCookieFor(token);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Origin: 'https://cursor.com',
  };
  // cursor.com/api/usage-summary often rejects bare Bearer; synthetic session cookie works.
  if (cookie) headers.Cookie = cookie;
  else headers.Authorization = `Bearer ${token}`;

  const res = await fetch(USAGE_SUMMARY_URL, {
    method: 'GET',
    headers,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { error: 'non-json', preview: text.slice(0, 200) };
  }
  return { ok: res.ok, status: res.status, body };
}

function snapshotFromConnect(
  usage: Record<string, unknown>,
  planInfo: Record<string, unknown> | undefined,
  hardLimit: Record<string, unknown>,
  hardOk: boolean,
): PlanUsageSnapshot {
  const planUsage = (usage.planUsage || {}) as Record<string, unknown>;
  const spendLimit = (usage.spendLimitUsage || {}) as Record<string, unknown>;

  const includedUsed = centsToUsd(planUsage.includedSpend);
  const bonusUsedUsd = centsToUsd(planUsage.bonusSpend);
  const usedUsd = centsToUsd(planUsage.totalSpend);
  const limit =
    centsToUsd(planUsage.limit) ??
    centsToUsd(planInfo?.includedAmountCents) ??
    null;
  const remaining =
    centsToUsd(planUsage.remaining) ??
    (includedUsed != null && limit != null
      ? Math.max(0, Math.round((limit - includedUsed) * 100) / 100)
      : null);

  const onDemandUsedUsd = centsToUsd(spendLimit.individualUsed);
  const hardLimitUsd = realUsdCap(asNumber(hardLimit.hardLimit));
  const onDemandLimitUsd = realUsdCap(
    centsToUsd(spendLimit.individualLimit) ?? hardLimitUsd,
  );
  const onDemandRemainingUsd =
    centsToUsd(spendLimit.individualRemaining) ??
    (onDemandUsedUsd != null && onDemandLimitUsd != null
      ? Math.max(0, Math.round((onDemandLimitUsd - onDemandUsedUsd) * 100) / 100)
      : null);
  // GetHardLimit.noUsageBasedAllowed: true = On-Demand Off. Missing means unknown
  // (do not treat as On just because hardOk succeeded).
  const blocked = hardOk ? asBool(hardLimit.noUsageBasedAllowed) : null;
  const onDemandEnabled: boolean | null =
    blocked != null
      ? blocked !== true
      : asBool(spendLimit.enabled) ??
        asBool(spendLimit.isEnabled) ??
        asBool(spendLimit.onDemandEnabled) ??
        (onDemandLimitUsd != null && onDemandLimitUsd > 0 ? true : null);

  return {
    billingCycleStart: msToIso(usage.billingCycleStart),
    billingCycleEnd: msToIso(usage.billingCycleEnd),
    planName: typeof planInfo?.planName === 'string' ? planInfo.planName : null,
    planPrice: typeof planInfo?.price === 'string' ? planInfo.price : null,
    includedUsagePeriod:
      typeof planInfo?.includedUsagePeriod === 'string'
        ? planInfo.includedUsagePeriod
        : null,
    includedAmountCents:
      asNumber(planInfo?.includedAmountCents) ??
      asNumber(planUsage.limit) ??
      null,
    usedUsd,
    includedUsedUsd: includedUsed,
    bonusUsedUsd,
    limitUsd: limit,
    remainingUsd: remaining,
    totalPercentUsed: asNumber(planUsage.totalPercentUsed),
    autoPercentUsed: asNumber(planUsage.autoPercentUsed),
    apiPercentUsed: asNumber(planUsage.apiPercentUsed),
    displayMessage:
      typeof usage.displayMessage === 'string' ? usage.displayMessage : null,
    autoDisplayMessage:
      typeof usage.autoModelSelectedDisplayMessage === 'string'
        ? usage.autoModelSelectedDisplayMessage
        : null,
    apiDisplayMessage:
      typeof usage.namedModelSelectedDisplayMessage === 'string'
        ? usage.namedModelSelectedDisplayMessage
        : null,
    onDemand: {
      enabled: onDemandEnabled,
      individualLimitUsd: onDemandLimitUsd,
      individualUsedUsd: onDemandUsedUsd,
      individualRemainingUsd: onDemandRemainingUsd,
      percentUsed: ratioPercent(onDemandUsedUsd, onDemandLimitUsd),
      limitType:
        typeof spendLimit.limitType === 'string' ? spendLimit.limitType : null,
    },
    rawSafe: {
      billingCycleStart: usage.billingCycleStart,
      billingCycleEnd: usage.billingCycleEnd,
      planUsage: {
        totalSpend: planUsage.totalSpend,
        includedSpend: planUsage.includedSpend,
        bonusSpend: planUsage.bonusSpend,
        limit: planUsage.limit,
        remaining: planUsage.remaining,
        autoPercentUsed: planUsage.autoPercentUsed,
        apiPercentUsed: planUsage.apiPercentUsed,
        totalPercentUsed: planUsage.totalPercentUsed,
      },
      spendLimitUsage: {
        limitType: spendLimit.limitType,
        enabled:
          spendLimit.enabled ??
          spendLimit.isEnabled ??
          spendLimit.onDemandEnabled ??
          null,
        individualLimit: spendLimit.individualLimit,
        individualUsed: spendLimit.individualUsed,
        individualRemaining: spendLimit.individualRemaining,
      },
      hardLimit: {
        hardLimit: hardLimit.hardLimit ?? null,
        noUsageBasedAllowed: hardLimit.noUsageBasedAllowed ?? null,
      },
      displayMessage: usage.displayMessage,
      planInfo: planInfo
        ? {
            planName: planInfo.planName,
            price: planInfo.price,
            includedAmountCents: planInfo.includedAmountCents,
            billingCycleEnd: planInfo.billingCycleEnd,
          }
        : null,
    },
  };
}

function snapshotFromUsageSummary(
  body: Record<string, unknown>,
): PlanUsageSnapshot | null {
  const individual = (body.individualUsage || {}) as Record<string, unknown>;
  const plan = (individual.plan || individual.overall || {}) as Record<
    string,
    unknown
  >;
  const onDemand = (individual.onDemand || body.onDemand || {}) as Record<
    string,
    unknown
  >;

  const usedCents = asNumber(plan.used) ?? asNumber(body.planUsedCents);
  const limitCents = asNumber(plan.limit) ?? asNumber(body.planLimitCents);
  if (usedCents == null && limitCents == null && asNumber(plan.totalPercentUsed) == null) {
    return null;
  }

  const usedUsd = usedCents != null ? usedCents / 100 : null;
  const limitUsd = limitCents != null ? limitCents / 100 : null;
  const remainingUsd =
    usedUsd != null && limitUsd != null
      ? Math.max(0, Math.round((limitUsd - usedUsd) * 100) / 100)
      : null;

  const onDemandUsedUsd =
    asNumber(onDemand.used) != null ? (asNumber(onDemand.used) as number) / 100 : null;
  const onDemandLimitUsd = realUsdCap(
    asNumber(onDemand.limit) != null
      ? (asNumber(onDemand.limit) as number) / 100
      : null,
  );

  return {
    billingCycleStart: msToIso(body.billingCycleStart),
    billingCycleEnd: msToIso(body.billingCycleEnd),
    planName:
      typeof body.membershipType === 'string'
        ? body.membershipType.charAt(0).toUpperCase() +
          body.membershipType.slice(1)
        : null,
    planPrice: null,
    includedUsagePeriod: null,
    includedAmountCents: limitCents,
    usedUsd,
    includedUsedUsd: usedUsd,
    bonusUsedUsd: null,
    limitUsd,
    remainingUsd,
    totalPercentUsed:
      asNumber(plan.totalPercentUsed) ?? asNumber(body.serverPercentUsed),
    autoPercentUsed: asNumber(plan.autoPercentUsed),
    apiPercentUsed: asNumber(plan.apiPercentUsed),
    displayMessage: null,
    autoDisplayMessage: null,
    apiDisplayMessage: null,
    onDemand: {
      enabled: asBool(onDemand.enabled),
      individualLimitUsd: onDemandLimitUsd,
      individualUsedUsd: onDemandUsedUsd,
      individualRemainingUsd:
        onDemandUsedUsd != null && onDemandLimitUsd != null
          ? Math.max(
              0,
              Math.round((onDemandLimitUsd - onDemandUsedUsd) * 100) / 100,
            )
          : null,
      percentUsed: ratioPercent(onDemandUsedUsd, onDemandLimitUsd),
      limitType: null,
    },
    rawSafe: {
      source: 'usage-summary',
      membershipType: body.membershipType ?? null,
      billingCycleStart: body.billingCycleStart,
      billingCycleEnd: body.billingCycleEnd,
      plan: {
        used: plan.used,
        limit: plan.limit,
        autoPercentUsed: plan.autoPercentUsed,
        apiPercentUsed: plan.apiPercentUsed,
        totalPercentUsed: plan.totalPercentUsed,
      },
      onDemand: {
        enabled: onDemand.enabled ?? null,
        used: onDemand.used ?? null,
        limit: onDemand.limit ?? null,
      },
    },
  };
}

/**
 * Fetch current-period plan usage using the same DashboardService
 * the Cursor IDE / CLI `/usage` view uses for the logged-in user.
 * Token is read ephemerally and never returned.
 */
export async function fetchPlanUsageSnapshot(): Promise<{
  available: boolean;
  reason: string;
  snapshot: PlanUsageSnapshot | null;
}> {
  const auth = await resolveAccessToken();
  if (!auth.token) {
    return {
      available: false,
      reason: auth.reason,
      snapshot: null,
    };
  }

  try {
    const [usageRes, planRes, hardRes, summaryRes] = await Promise.all([
      postDashboard('GetCurrentPeriodUsage', auth.token),
      postDashboard('GetPlanInfo', auth.token),
      postDashboard('GetHardLimit', auth.token),
      fetchUsageSummary(auth.token),
    ]);

    if (usageRes.ok && usageRes.body && typeof usageRes.body === 'object') {
      const usage = usageRes.body as Record<string, unknown>;
      const hardOk =
        hardRes.ok && hardRes.body && typeof hardRes.body === 'object';
      const hardLimit = hardOk ? (hardRes.body as Record<string, unknown>) : {};
      const planInfo =
        planRes.ok && planRes.body && typeof planRes.body === 'object'
          ? ((planRes.body as Record<string, unknown>).planInfo as
              | Record<string, unknown>
              | undefined)
          : undefined;

      let snapshot = snapshotFromConnect(usage, planInfo, hardLimit, hardOk);
      const connectHasPercents =
        snapshot.totalPercentUsed != null ||
        snapshot.autoPercentUsed != null ||
        snapshot.apiPercentUsed != null;

      // Connect is authoritative for weekly Premium percents/cycle. usage-summary
      // can still supply dollar caps / on-demand when Connect omits spend fields.
      // Do not copy summary `used` over Connect percents — monthly summary is often stale.
      if (summaryRes.ok && summaryRes.body && typeof summaryRes.body === 'object') {
        const summary = snapshotFromUsageSummary(
          summaryRes.body as Record<string, unknown>,
        );
        if (summary) {
          snapshot = {
            ...snapshot,
            usedUsd: connectHasPercents
              ? snapshot.usedUsd
              : snapshot.usedUsd ?? summary.usedUsd,
            includedUsedUsd: connectHasPercents
              ? snapshot.includedUsedUsd
              : snapshot.includedUsedUsd ?? summary.includedUsedUsd,
            bonusUsedUsd: snapshot.bonusUsedUsd ?? summary.bonusUsedUsd,
            limitUsd: snapshot.limitUsd ?? summary.limitUsd,
            remainingUsd: connectHasPercents
              ? snapshot.remainingUsd
              : snapshot.remainingUsd ?? summary.remainingUsd,
            includedAmountCents:
              snapshot.includedAmountCents ?? summary.includedAmountCents,
            planName: snapshot.planName ?? summary.planName,
            onDemand: {
              enabled: snapshot.onDemand.enabled ?? summary.onDemand.enabled,
              individualLimitUsd:
                snapshot.onDemand.individualLimitUsd ??
                summary.onDemand.individualLimitUsd,
              individualUsedUsd:
                snapshot.onDemand.individualUsedUsd ??
                summary.onDemand.individualUsedUsd,
              individualRemainingUsd:
                snapshot.onDemand.individualRemainingUsd ??
                summary.onDemand.individualRemainingUsd,
              percentUsed:
                snapshot.onDemand.percentUsed ?? summary.onDemand.percentUsed,
              limitType:
                snapshot.onDemand.limitType ?? summary.onDemand.limitType,
            },
            rawSafe: {
              ...snapshot.rawSafe,
              usageSummary: summary.rawSafe,
            },
          };
        }
      }

      // When Connect only returns %, estimate dollars from plan limit × percent.
      const pct =
        snapshot.totalPercentUsed ??
        snapshot.autoPercentUsed ??
        snapshot.apiPercentUsed;
      if (
        snapshot.limitUsd != null &&
        pct != null &&
        snapshot.includedUsedUsd == null
      ) {
        const used =
          Math.round(((snapshot.limitUsd * pct) / 100) * 100) / 100;
        snapshot = {
          ...snapshot,
          usedUsd: snapshot.usedUsd ?? used,
          includedUsedUsd: used,
          remainingUsd:
            snapshot.remainingUsd ??
            Math.max(0, Math.round((snapshot.limitUsd - used) * 100) / 100),
        };
      }

      return {
        available: true,
        reason: `Fetched via DashboardService (${auth.source})`,
        snapshot,
      };
    }

    if (
      summaryRes.ok &&
      summaryRes.body &&
      typeof summaryRes.body === 'object'
    ) {
      const snapshot = snapshotFromUsageSummary(
        summaryRes.body as Record<string, unknown>,
      );
      if (snapshot) {
        return {
          available: true,
          reason: `Fetched via usage-summary fallback (${auth.source}); Connect HTTP ${usageRes.status}`,
          snapshot,
        };
      }
    }

    return {
      available: false,
      reason: `GetCurrentPeriodUsage failed (HTTP ${usageRes.status})`,
      snapshot: null,
    };
  } catch (e) {
    return {
      available: false,
      reason: e instanceof Error ? e.message : 'Usage fetch failed',
      snapshot: null,
    };
  }
}
