import type { ProviderInstanceId, UsageProviderKind } from "@t3tools/contracts";
import type { CustomApiProviderTotals, DailyTotals } from "@t3tools/shared/usageMerge";

import { PROVIDER_ORDER } from "./usageProviders.ts";

export type UsageChartMetric = "cost" | "tokens";

interface UsageChartDayValue {
  readonly provider: UsageProviderKind;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly label?: string;
  readonly value: number;
}

export interface UsageChartDay {
  readonly day: string;
  readonly total: number;
  /** Bottom-first, empty providers left out. */
  readonly values: readonly UsageChartDayValue[];
}

interface UsageChartBarSegment {
  readonly provider: UsageProviderKind;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly height: number;
}

export interface UsageChartBar {
  readonly day: string;
  readonly height: number;
  /** Bottom-first, empty providers left out. */
  readonly segments: readonly UsageChartBarSegment[];
}

function resolveCustomApiOrder(
  daily: readonly DailyTotals[],
  customApiProviders?: readonly Pick<
    CustomApiProviderTotals,
    "providerInstanceId" | "provider" | "displayName"
  >[],
): readonly {
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: UsageProviderKind;
  readonly displayName?: string;
}[] {
  if (customApiProviders !== undefined) {
    return customApiProviders.map((entry) => ({
      providerInstanceId: entry.providerInstanceId,
      provider: entry.provider,
      displayName: entry.displayName,
    }));
  }
  const seen = new Map<ProviderInstanceId, UsageProviderKind>();
  for (const totals of daily) {
    if (totals.byCustomApiProvider === undefined) continue;
    for (const [instanceId, entry] of totals.byCustomApiProvider) {
      if (!seen.has(instanceId)) seen.set(instanceId, entry.provider);
    }
  }
  return [...seen.entries()].map(([providerInstanceId, provider]) => ({
    providerInstanceId,
    provider,
  }));
}

/** Raw stacked totals per period, preserving PROVIDER_ORDER for interactive scrubbing. */
export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  customApiProviders?: readonly Pick<
    CustomApiProviderTotals,
    "providerInstanceId" | "provider" | "displayName"
  >[],
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  const customSeries = metric === "tokens" ? resolveCustomApiOrder(daily, customApiProviders) : [];
  return days.map((day) => {
    const totals = byDay.get(day);
    const providerValues: UsageChartDayValue[] = PROVIDER_ORDER.flatMap((provider) => {
      const entry = totals?.byProvider.get(provider);
      const value = entry === undefined ? 0 : metric === "cost" ? entry.costUsd : entry.totalTokens;
      return value > 0 ? [{ provider, value }] : [];
    });
    const customValues: UsageChartDayValue[] = customSeries.flatMap(
      ({ providerInstanceId, provider, displayName }) => {
        const value = totals?.byCustomApiProvider?.get(providerInstanceId)?.totalTokens ?? 0;
        return value > 0
          ? [
              {
                provider,
                providerInstanceId,
                ...(displayName ? { label: displayName } : {}),
                value,
              },
            ]
          : [];
      },
    );
    const values = [...providerValues, ...customValues];
    return { day, values, total: values.reduce((sum, entry) => sum + entry.value, 0) };
  });
}

/** One stacked bar per period, scaled so the tallest period fills `height`. */
export function buildChartBars(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  height: number,
  customApiProviders?: readonly Pick<
    CustomApiProviderTotals,
    "providerInstanceId" | "provider" | "displayName"
  >[],
): readonly UsageChartBar[] {
  const periods = buildChartDays(days, daily, metric, customApiProviders);
  const peak = periods.reduce((max, period) => Math.max(max, period.total), 0);
  const scale = peak === 0 ? 0 : height / peak;
  return periods.map((period) => ({
    day: period.day,
    height: period.total * scale,
    segments: period.values.map((entry) => ({
      provider: entry.provider,
      ...(entry.providerInstanceId !== undefined
        ? { providerInstanceId: entry.providerInstanceId }
        : {}),
      height: entry.value * scale,
    })),
  }));
}
