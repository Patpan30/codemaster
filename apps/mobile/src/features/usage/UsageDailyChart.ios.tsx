import { Chart, Host, type ChartDataPoint } from "@expo/ui/swift-ui";
import { frame } from "@expo/ui/swift-ui/modifiers";
import type { ProviderInstanceId } from "@t3tools/contracts";

import {
  resolveCustomApiSeriesColors,
  type CustomApiProviderTotals,
  type DailyTotals,
} from "@t3tools/shared/usageMerge";

import { buildChartDays, type UsageChartMetric } from "./usageChartData";
import { useProviderColors } from "./usageProviders";

export interface UsageDailyChartProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly customApiProviders?: readonly CustomApiProviderTotals[];
  readonly customApiColors?: ReadonlyMap<ProviderInstanceId, string>;
  readonly metric: UsageChartMetric;
  readonly height: number;
}

export function UsageDailyChart({
  days,
  daily,
  customApiProviders,
  customApiColors,
  metric,
  height,
}: UsageDailyChartProps) {
  const colors = useProviderColors();
  const resolvedCustomColors =
    customApiColors ??
    resolveCustomApiSeriesColors({
      customApiProviders: customApiProviders ?? [],
      usedColors: Object.values(colors),
    });

  const data: ChartDataPoint[] = buildChartDays(days, daily, metric, customApiProviders).flatMap(
    (day) =>
      day.values.map((entry) => ({
        x: day.day,
        y: entry.value,
        color:
          (entry.providerInstanceId
            ? resolvedCustomColors.get(entry.providerInstanceId)
            : undefined) ?? colors[entry.provider],
      })),
  );

  return (
    // SwiftUI would push the fixed-height chart down by any safe area the host overlaps (the header).
    <Host ignoreSafeArea="all" style={{ height, width: "100%" }}>
      <Chart
        type="bar"
        data={data}
        animate
        showGrid={false}
        barStyle={{ cornerRadius: 2 }}
        modifiers={[frame({ height })]}
      />
    </Host>
  );
}
