import type { ProviderInstanceId, UsageProviderKind } from "@t3tools/contracts";
import type { CustomApiProviderTotals, DailyTotals } from "@t3tools/shared/usageMerge";

import { PROVIDER_ORDER } from "./usageProviders";

export type UsageChartMetric = "cost" | "tokens";

interface UsageChartDayValue {
  readonly key: string;
  readonly provider: UsageProviderKind;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly value: number;
}

export interface UsageChartDay {
  readonly day: string;
  readonly values: readonly UsageChartDayValue[];
  readonly total: number;
}

function resolveCustomApiOrder(
  daily: readonly DailyTotals[],
  customApiProviders?: readonly Pick<CustomApiProviderTotals, "providerInstanceId" | "provider">[],
): readonly {
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: UsageProviderKind;
}[] {
  if (customApiProviders !== undefined) {
    return customApiProviders.map((entry) => ({
      providerInstanceId: entry.providerInstanceId,
      provider: entry.provider,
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

export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  customApiProviders?: readonly Pick<CustomApiProviderTotals, "providerInstanceId" | "provider">[],
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  const customSeries = metric === "tokens" ? resolveCustomApiOrder(daily, customApiProviders) : [];
  return days.map((day) => {
    const totals = byDay.get(day);
    const providerValues: UsageChartDayValue[] = PROVIDER_ORDER.map((provider) => {
      const entry = totals?.byProvider.get(provider);
      const value = entry === undefined ? 0 : metric === "cost" ? entry.costUsd : entry.totalTokens;
      return { key: `provider:${provider}`, provider, value };
    });
    const customValues: UsageChartDayValue[] = customSeries.map(
      ({ providerInstanceId, provider }) => ({
        key: `customApi:${providerInstanceId}`,
        provider,
        providerInstanceId,
        value: totals?.byCustomApiProvider?.get(providerInstanceId)?.totalTokens ?? 0,
      }),
    );
    const values = [...providerValues, ...customValues];
    return {
      day,
      values,
      total: values.reduce((sum, entry) => sum + entry.value, 0),
    };
  });
}
