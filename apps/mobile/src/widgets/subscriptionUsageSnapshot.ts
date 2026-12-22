import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectLimitAccounts,
  limitsByAccount,
  remainingPercent,
  type AccountLimits,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { type M, mSource, msg, plural, part } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";

import { providerColors } from "../features/usage/providerColors";
import type { WidgetTheme } from "./widgetTheme";

/**
 * Copy for the widget, which runs without the app's catalogs. `{name}` tokens are filled in by the
 * widget; `moreInApp` is keyed by count.
 */
export interface SubscriptionUsageText {
  refresh: string;
  noSessionLimit: string;
  noWeeklyLimit: string;
  subscriptionRemaining: string;
  percentLeft: string;
  windowPercentLeft: string;
  left: string;
  notApplicable: string;
  openApp: string;
  noLimits: string;
  asOf: string;
  tapToConnect: string;
  providerAccessibility: string;
  windowAccessibility: string;
  moreInApp: Record<string, string>;
}

export interface SubscriptionUsageSnapshot {
  theme?: WidgetTheme;
  url?: string;
  text?: SubscriptionUsageText;
  checkedAt: number;
  /** One entry per account. */
  providers: Array<{
    name: string;
    /** Absent when the provider's name alone identifies the account. */
    account?: string;
    /** The account's own accent color, used in place of the provider's. */
    color?: string;
    colors?: { light: string; dark: string };
    detail: string;
    windows: Array<{
      kind?: string;
      label: string;
      remaining: number;
      reset: string;
      refill?: number;
      resetsAt?: number;
      resetClock?: string;
      durationMs?: number;
    }>;
    expiresAt: number;
    totalWindows: number;
  }>;
}

// Snapshots expire after 15 minutes; suspended refresh requires a separate authenticated transport.
const SNAPSHOT_MAX_AGE = 15 * 60_000;
export const WIDGET_REFRESH_INTERVAL = 5 * 60_000;

export function createWidgetRefresher<Id>(refresh: (id: Id) => Promise<unknown>) {
  const attempted = new Map<Id, number>();
  const pending = new Set<Id>();
  const run = async (connected: readonly Id[], now: number) => {
    await Promise.allSettled(
      connected.map(async (id) => {
        if (pending.has(id) || now - (attempted.get(id) ?? -Infinity) < WIDGET_REFRESH_INTERVAL)
          return;
        attempted.set(id, now);
        pending.add(id);
        try {
          await refresh(id);
        } finally {
          pending.delete(id);
        }
      }),
    );
  };
  return Object.assign(run, {
    resetCooldown: () => {
      attempted.clear();
    },
  });
}

// Widget snapshots must not persist account emails.
function accountName(
  { displayName, email }: LimitAccount,
  provider: string,
  alone: boolean,
  resolve: MessageResolver,
) {
  if (displayName && displayName !== provider && !displayName.includes("@")) return displayName;
  if (alone) return undefined;
  const address = email ?? displayName;
  if (!address?.includes("@"))
    return resolve(msg({ context: "an unnamed provider account" })`Account`);
  const [local = "", domain = ""] = address.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

// Redacted initials can collide, and the widget keys entries by name.
function distinctNames(names: readonly (string | undefined)[]) {
  const taken = new Set(names);
  const used = new Set<string | undefined>();
  return names.map((base) => {
    let name = base;
    if (used.has(name)) {
      let count = 2;
      while (taken.has(`${base}${count}`)) count += 1;
      name = `${base}${count}`;
      taken.add(name);
    }
    used.add(name);
    return name;
  });
}

function clockLabel(at: number, from: number) {
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (new Date(at).toDateString() === new Date(from).toDateString())
    return new Date(at).toLocaleTimeString(undefined, time);
  return new Date(at).toLocaleString(
    undefined,
    at - from < 6 * 86_400_000 ? { weekday: "short", ...time } : { month: "short", day: "numeric" },
  );
}

const resetTime = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

function subscriptionUsageText(
  resolve: MessageResolver,
  maxHiddenWindows: number,
): SubscriptionUsageText {
  return {
    refresh: resolve(msg`Open ${{ app: "T3" }} to refresh`),
    noSessionLimit: resolve(msg("No session limit reported")),
    noWeeklyLimit: resolve(msg("No weekly limit reported")),
    subscriptionRemaining: resolve(msg("Subscription remaining")),
    percentLeft: resolve(msg`${{ remaining: "{remaining}" }}% left`),
    windowPercentLeft: resolve(
      msg`${{ window: "{window}" }} · ${{ remaining: "{remaining}" }}% left`,
    ),
    left: resolve(msg({ context: "follows a bold percentage, as in 40% left" })`left`),
    notApplicable: resolve(msg({ context: "no usage limit for the chosen period" })`N/A`),
    openApp: resolve(msg`Open ${{ app: "T3" }}`),
    noLimits: resolve(msg("No subscription limits available.")),
    asOf: resolve(msg`As of ${{ time: "{time}" }}`),
    tapToConnect: resolve(msg`Tap to connect in ${{ app: "T3" }}`),
    providerAccessibility: resolve(
      // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
      msg`${{ provider: "{provider}" }}. ${{ detail: "{detail}" }}.`,
    ),
    windowAccessibility: resolve(
      // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
      msg`${{ provider: "{provider}" }}, ${{ window: "{window}" }}, ${{ remaining: "{remaining}" }} percent remaining. ${{ reset: "{reset}" }}. ${{ detail: "{detail}" }}.`,
    ),
    moreInApp: Object.fromEntries(
      Array.from({ length: maxHiddenWindows }, (_, index) => [
        String(index + 1),
        resolve(
          msg`${plural(
            { count: index + 1 },
            {
              one: part`${{ count: index + 1 }} more in ${{ app: "T3" }}`,
              other: part`${{ count: index + 1 }} more in ${{ app: "T3" }}`,
            },
          )}`,
        ),
      ]),
    ),
  };
}

function accountEntry(
  { account, windows }: AccountLimits,
  now: number,
  maxWindows: number,
  resolve: MessageResolver,
) {
  const checkedAt = Date.parse(account.limits.checkedAt);
  const readings = windows
    .map((window) => {
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      return {
        window,
        remaining: remainingPercent(window),
        resetsAt,
        // A reset at or before the observation already happened, so it cannot expire the entry.
        upcoming: resetsAt > checkedAt,
      };
    })
    .sort((a, b) => a.remaining - b.remaining);
  const expiresAt = Math.min(
    checkedAt + SNAPSHOT_MAX_AGE,
    ...readings.flatMap(({ upcoming, resetsAt }) => (upcoming ? [resetsAt] : [])),
  );
  if (!Number.isFinite(expiresAt) || expiresAt <= now)
    return {
      detail: resolve(msg`Open ${{ app: "T3" }} to refresh`),
      windows: [],
      expiresAt: 0,
      totalWindows: 0,
    };
  const selected = [
    ...new Set([
      readings.find(({ window }) => window.kind === "session"),
      readings.find(({ window }) => window.kind === "weekly"),
      ...readings,
    ]),
  ]
    .filter((reading) => reading !== undefined)
    .slice(0, maxWindows)
    .sort((a, b) => a.remaining - b.remaining);
  return {
    detail: resolve(msg("Subscription remaining")),
    windows: selected.map(({ window, remaining, resetsAt, upcoming }) => ({
      kind: window.kind,
      label: window.label,
      remaining,
      reset: Number.isNaN(resetsAt)
        ? resolve(msg("Reset time unavailable"))
        : upcoming
          ? resolve(msg`Next reset ${{ time: resetTime(resetsAt) }}`)
          : resolve(msg`Reset ${{ time: resetTime(resetsAt) }}`),
      refill: upcoming ? window.refillPercent : 0,
      ...(upcoming && { resetsAt, resetClock: clockLabel(resetsAt, checkedAt) }),
      ...(window.windowDurationMins && { durationMs: window.windowDurationMins * 60_000 }),
    })),
    expiresAt,
    totalWindows: windows.length,
  };
}

function subscriptionUsageProps(
  accounts: readonly LimitAccount[],
  now: number,
  configuredDrivers: ReadonlySet<string>,
  maxWindowsPerAccount: number,
  resolve: MessageResolver,
): SubscriptionUsageSnapshot {
  const reported = limitsByAccount(accounts, now);
  const checked = accounts
    .filter((account) => account.driver === "codex" || account.driver === "claudeAgent")
    .map((account) => Date.parse(account.limits.checkedAt));
  const byProvider = (["codex", "claudeAgent"] as const).map((driver) => {
    const name = driver === "codex" ? "Codex" : "Claude";
    const kind = driver === "codex" ? "codex" : "claude";
    const colors = { light: providerColors("light")[kind], dark: providerColors("dark")[kind] };
    const own = reported.filter(({ account }) => account.driver === driver);
    if (own.length === 0)
      return configuredDrivers.has(driver)
        ? [
            {
              name,
              colors,
              detail: resolve(msg("No limits available")),
              windows: [],
              expiresAt: 0,
              totalWindows: 0,
            },
          ]
        : [];
    const names = distinctNames(
      own.map(({ account }) => accountName(account, name, own.length === 1, resolve)),
    );
    return own.map((limits, index) => {
      const account = names[index];
      const color = normalizeProviderAccentColor(limits.account.accentColor);
      return {
        name,
        // expo-widgets cannot convert an explicit undefined into a Kotlin value.
        ...(account && { account }),
        ...(color && { color }),
        colors,
        ...accountEntry(limits, now, maxWindowsPerAccount, resolve),
      };
    });
  });
  // A small widget shows the first few entries, so no provider's second account precedes another's first.
  const rounds = Math.max(...byProvider.map((entries) => entries.length));
  return {
    checkedAt: checked.length > 0 && checked.every(Number.isFinite) ? Math.min(...checked) : 0,
    providers: Array.from({ length: rounds }, (_, round) =>
      byProvider.flatMap((entries) => entries.slice(round, round + 1)),
    ).flat(),
  };
}

export function buildSubscriptionUsageSnapshot(
  presentations: LimitPresentations,
  url: string,
  maxWindowsPerAccount = 6,
  resolve: MessageResolver = mSource,
): SubscriptionUsageSnapshot {
  const configuredDrivers = new Set(
    [...presentations.values()].flatMap((presentation) =>
      (presentation.serverConfig?.providers ?? [])
        // Servers report default-enabled drivers even when their CLI is missing.
        .filter(
          (provider) =>
            provider.enabled &&
            provider.installed &&
            provider.usageLimits?.unavailable?.reason !== "unsupported",
        )
        .map((provider) => provider.driver),
    ),
  );
  const props = subscriptionUsageProps(
    collectLimitAccounts(presentations),
    0,
    configuredDrivers,
    maxWindowsPerAccount,
    resolve,
  );
  return {
    ...props,
    url,
    // The Android widget counts hidden rows across accounts, a note row included.
    text: subscriptionUsageText(
      resolve,
      props.providers.reduce((sum, provider) => sum + Math.max(1, provider.totalWindows), 0),
    ),
  };
}

export function subscriptionUsageTimeline(snapshot: SubscriptionUsageSnapshot, now: number, m: M) {
  const deadlines = [...new Set(snapshot.providers.map((p) => p.expiresAt))]
    .filter((deadline) => deadline > now)
    .sort((a, b) => a - b);
  return [now, ...deadlines].map((date) => ({
    date: new Date(date),
    props: {
      ...snapshot,
      providers: snapshot.providers.map((provider) =>
        provider.windows.length > 0 && provider.expiresAt <= date
          ? {
              ...provider,
              detail: snapshot.text?.refresh ?? m(msg`Open ${{ app: "T3" }} to refresh`),
              windows: [],
              totalWindows: 0,
            }
          : provider,
      ),
    },
  }));
}
