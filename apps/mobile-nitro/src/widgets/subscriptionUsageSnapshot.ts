import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectLimitAccounts,
  limitsByAccount,
  remainingPercent,
  type AccountLimits,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { msg, part, plural } from "gt-i18n";

import { m, type MessageResolver } from "../i18n/messages.ts";
import type { WidgetTheme } from "./widgetTheme.ts";

export interface SubscriptionUsageText {
  readonly refresh: string;
  readonly noSessionLimit: string;
  readonly noWeeklyLimit: string;
  readonly subscriptionRemaining: string;
  readonly percentLeft: string;
  readonly windowPercentLeft: string;
  readonly left: string;
  readonly notApplicable: string;
  readonly openApp: string;
  readonly noLimits: string;
  readonly asOf: string;
  readonly tapToConnect: string;
  readonly providerAccessibility: string;
  readonly windowAccessibility: string;
  readonly moreInApp: Readonly<Record<string, string>>;
}

export interface SubscriptionUsageSnapshot {
  readonly theme?: WidgetTheme;
  readonly url?: string;
  readonly text?: SubscriptionUsageText;
  readonly checkedAt: number;
  /** One entry per account. */
  readonly providers: ReadonlyArray<{
    readonly name: string;
    /** Absent when the provider's name alone identifies the account. */
    readonly account?: string;
    /** The account's own accent color, used in place of the provider's. */
    readonly color?: string;
    readonly colors?: { readonly light: string; readonly dark: string };
    readonly detail: string;
    readonly windows: ReadonlyArray<{
      readonly kind?: string;
      readonly label: string;
      readonly remaining: number;
      readonly reset: string;
    }>;
    readonly expiresAt: number;
    readonly totalWindows: number;
  }>;
}

const SNAPSHOT_MAX_AGE = 15 * 60_000;
export const WIDGET_REFRESH_INTERVAL = 5 * 60_000;

const PROVIDER_WIDGET_COLORS = {
  claude: { light: "#d97757", dark: "#d97757" },
  codex: { light: "#3c3c43", dark: "#e6e6e6" },
} as const;

export function createWidgetRefresher<Id>(refresh: (id: Id) => Promise<unknown>) {
  const attempted = new Map<Id, number>();
  const pending = new Set<Id>();
  const run = async (connected: ReadonlyArray<Id>, now: number) => {
    await Promise.allSettled(
      connected.map(async (id) => {
        if (pending.has(id) || now - (attempted.get(id) ?? -Infinity) < WIDGET_REFRESH_INTERVAL) {
          return;
        }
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
    /** Lets the next run refresh every environment, for a widget the user just added. */
    resetCooldown: () => attempted.clear(),
  });
}

// Widget snapshots must not persist account emails.
function accountName(
  { displayName, email }: LimitAccount,
  provider: string,
  alone: boolean,
  resolve: MessageResolver,
): string | undefined {
  if (displayName && displayName !== provider && !displayName.includes("@")) return displayName;
  if (alone) return undefined;
  const address = email ?? displayName;
  if (!address?.includes("@")) {
    return resolve(msg({ context: "an unnamed provider account" })`Account`);
  }
  const [local = "", domain = ""] = address.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

// Redacted initials can collide, and the widget keys entries by name.
function distinctNames(names: ReadonlyArray<string | undefined>) {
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

// toLocaleString builds a new ICU NSDateFormatter per call, which costs milliseconds on Hermes.
let resetTimeFormatter: Intl.DateTimeFormat | undefined;

const resetTime = (at: number) => {
  resetTimeFormatter ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return resetTimeFormatter.format(new Date(at));
};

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
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return {
      detail: resolve(msg`Open ${{ app: "T3" }} to refresh`),
      windows: [],
      expiresAt: 0,
      totalWindows: 0,
    };
  }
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
    })),
    expiresAt,
    totalWindows: windows.length,
  };
}

function subscriptionUsageProps(
  accounts: ReadonlyArray<LimitAccount>,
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
    const colors =
      driver === "codex" ? PROVIDER_WIDGET_COLORS.codex : PROVIDER_WIDGET_COLORS.claude;
    const own = reported.filter(({ account }) => account.driver === driver);
    if (own.length === 0) {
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
    }
    const names = distinctNames(
      own.map(({ account }) => accountName(account, name, own.length === 1, resolve)),
    );
    return own.map((limits, index) => {
      const account = names[index];
      const color = normalizeProviderAccentColor(limits.account.accentColor);
      return {
        name,
        ...(account ? { account } : {}),
        ...(color ? { color } : {}),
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
  resolve: MessageResolver = m,
): SubscriptionUsageSnapshot {
  const configuredDrivers = new Set(
    [...presentations.values()].flatMap((presentation) =>
      (presentation.serverConfig?.providers ?? [])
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
    text: subscriptionUsageText(
      resolve,
      props.providers.reduce((sum, provider) => sum + Math.max(1, provider.totalWindows), 0),
    ),
  };
}

/** Future provider expiry timestamps for OS widget expiry wakeups (Android AlarmManager / iOS timeline). */
export function subscriptionUsageDeadlines(
  snapshot: SubscriptionUsageSnapshot,
  now: number,
): number[] {
  return [...new Set(snapshot.providers.map((provider) => provider.expiresAt))]
    .filter((deadline) => deadline > now)
    .sort((a, b) => a - b);
}
