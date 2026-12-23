import { ProviderInstanceId, type UsageProviderKind } from "@t3tools/contracts";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import { buildChartBars, buildChartDays } from "./usageChartData.ts";

function day(
  date: string,
  byProvider: Partial<Record<UsageProviderKind, { costUsd: number; totalTokens: number }>>,
  byCustomApiProvider?: ReadonlyMap<
    ProviderInstanceId,
    { readonly provider: UsageProviderKind; readonly totalTokens: number }
  >,
): DailyTotals {
  const entries = Object.entries(byProvider) as [
    UsageProviderKind,
    { costUsd: number; totalTokens: number },
  ][];
  const customTokens = byCustomApiProvider
    ? [...byCustomApiProvider.values()].reduce((sum, entry) => sum + entry.totalTokens, 0)
    : 0;
  return {
    day: date,
    costUsd: entries.reduce((sum, [, entry]) => sum + entry.costUsd, 0),
    totalTokens: entries.reduce((sum, [, entry]) => sum + entry.totalTokens, 0) + customTokens,
    byProvider: new Map(entries),
    ...(byCustomApiProvider ? { byCustomApiProvider } : {}),
  } as DailyTotals;
}

describe("buildChartBars", () => {
  const daily = [
    day("2026-11-01", {
      claude: { costUsd: 3, totalTokens: 100 },
      codex: { costUsd: 1, totalTokens: 300 },
    }),
    day("2026-11-03", { claude: { costUsd: 2, totalTokens: 0 } }),
  ];
  const days = ["2026-11-01", "2026-11-02", "2026-11-03"];

  it("scales the busiest period to the full height and stacks providers in chart order", () => {
    const bars = buildChartBars(days, daily, "cost", 100);
    expect(bars.map((bar) => bar.height)).toEqual([100, 0, 50]);
    expect(bars[0]!.segments).toEqual([
      { provider: "codex", height: 25 },
      { provider: "claude", height: 75 },
    ]);
    expect(bars[1]!.segments).toEqual([]);
  });

  it("charts tokens independently of cost and leaves empty providers out", () => {
    const bars = buildChartBars(days, daily, "tokens", 80);
    expect(bars.map((bar) => bar.height)).toEqual([80, 0, 0]);
    expect(bars[2]!.segments).toEqual([]);
  });

  it("preserves raw totals and provider breakdowns in buildChartDays for scrubbing", () => {
    const buckets = buildChartDays(days, daily, "cost");
    expect(buckets).toEqual([
      {
        day: "2026-11-01",
        total: 4,
        values: [
          { provider: "codex", value: 1 },
          { provider: "claude", value: 3 },
        ],
      },
      { day: "2026-11-02", total: 0, values: [] },
      {
        day: "2026-11-03",
        total: 2,
        values: [{ provider: "claude", value: 2 }],
      },
    ]);
  });

  it("keeps custom API instances sharing a driver as separate token series and excludes them from cost", () => {
    const gatewayA = ProviderInstanceId.make("claude_gateway_a");
    const gatewayB = ProviderInstanceId.make("claude_gateway_b");
    const customProviders = [
      { providerInstanceId: gatewayA, provider: "claude" as const, displayName: "OpenRouter" },
      { providerInstanceId: gatewayB, provider: "claude" as const, displayName: "Local Router" },
    ];
    const mixedDaily = [
      day(
        "2026-11-01",
        { claude: { costUsd: 2, totalTokens: 100 } },
        new Map([
          [gatewayA, { provider: "claude" as const, totalTokens: 200 }],
          [gatewayB, { provider: "claude" as const, totalTokens: 100 }],
        ]),
      ),
    ];

    const tokenDays = buildChartDays(["2026-11-01"], mixedDaily, "tokens", customProviders);
    expect(tokenDays).toEqual([
      {
        day: "2026-11-01",
        total: 400,
        values: [
          { provider: "claude", value: 100 },
          { provider: "claude", providerInstanceId: gatewayA, label: "OpenRouter", value: 200 },
          { provider: "claude", providerInstanceId: gatewayB, label: "Local Router", value: 100 },
        ],
      },
    ]);

    const tokenBars = buildChartBars(["2026-11-01"], mixedDaily, "tokens", 100, customProviders);
    expect(tokenBars[0]?.segments).toEqual([
      { provider: "claude", height: 25 },
      { provider: "claude", providerInstanceId: gatewayA, height: 50 },
      { provider: "claude", providerInstanceId: gatewayB, height: 25 },
    ]);

    const costDays = buildChartDays(["2026-11-01"], mixedDaily, "cost", customProviders);
    expect(costDays).toEqual([
      {
        day: "2026-11-01",
        total: 2,
        values: [{ provider: "claude", value: 2 }],
      },
    ]);
  });
});
