import {
  Box,
  Button,
  Column,
  getMaterialColors,
  Image,
  Row,
  Spacer,
  Text,
} from "@expo/ui/jetpack-compose";
import {
  background,
  cornerRadius,
  fillMaxSize,
  fillMaxWidth,
  height,
  padding,
  paddingAll,
  size,
  width,
} from "@expo/ui/jetpack-compose/modifiers";
import { createWidget, type WidgetEnvironment } from "expo-widgets";

import type { SubscriptionUsageSnapshot as SubscriptionUsageProps } from "./subscriptionUsageSnapshot";

export function SubscriptionUsage(props: SubscriptionUsageProps, environment: WidgetEnvironment) {
  "widget";
  // The widget runtime evaluates this function without the app's module scope.
  const now = Date.now();
  const mode = props.theme?.mode;
  const appearance =
    mode === "light" || mode === "dark"
      ? mode
      : environment.colorScheme === "dark"
        ? "dark"
        : "light";
  const palette = props.theme?.[appearance];
  const material = getMaterialColors({ scheme: appearance });
  const colors = palette
    ? {
        surface: palette.background,
        onSurface: palette.foreground,
        muted: palette.secondary,
        track: palette.track,
        error: palette.danger,
      }
    : {
        surface: material.surface,
        onSurface: material.onSurface,
        muted: material.onSurfaceVariant,
        track: material.surfaceVariant,
        error: material.error,
      };
  // English until the app publishes its first snapshot in the UI language.
  const text = props.text ?? {
    refresh: "Open T3 to refresh",
    left: "left",
    asOf: "As of {time}",
    tapToConnect: "Tap to connect in T3",
    moreInApp: {} as Record<string, string>,
  };
  const providers = props.providers ?? [
    // oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text
    { name: "Codex", detail: "Open T3 to connect", windows: [], expiresAt: 0, totalWindows: 0 },
    // oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text
    { name: "Claude", detail: "Open T3 to connect", windows: [], expiresAt: 0, totalWindows: 0 },
  ];

  const pad = 14;
  const labelWidth = 92;
  const footer = 16;
  const widgetWidth = environment.width ?? 320;
  const widgetHeight = environment.height ?? 200;
  const contentWidth = Math.max(0, widgetWidth - pad * 2);
  const contentHeight = Math.max(0, widgetHeight - pad * 2 - footer);
  const kindOrder: Record<string, number> = { session: 0, weekly: 1 };

  type UsageWindow = SubscriptionUsageProps["providers"][number]["windows"][number];
  type Line = {
    title: string;
    /** Its place among the account's limits, tightest first. */
    rank: number;
  } & (
    | {
        type: "window";
        provider: string;
        account: string | undefined;
        color: string;
        window: UsageWindow;
      }
    | { type: "note"; text: string }
  );
  // The snapshot keeps a few windows per account; the rest still count toward "N more".
  let dropped = 0;
  const lines: Line[] = providers.flatMap((provider): Line[] => {
    const title = provider.account ? `${provider.name} · ${provider.account}` : provider.name;
    const stale =
      provider.windows.length > 0 && provider.expiresAt > 0 && now >= provider.expiresAt;
    if (stale || provider.windows.length === 0)
      return [{ type: "note", title, rank: 0, text: stale ? text.refresh : provider.detail }];
    dropped += Math.max(0, (provider.totalWindows ?? 0) - provider.windows.length);
    // Windows arrive tightest first but read session before weekly.
    return [...provider.windows.entries()]
      .sort(([, a], [, b]) => (kindOrder[a.kind ?? ""] ?? 2) - (kindOrder[b.kind ?? ""] ?? 2))
      .map(([rank, window]) => ({
        type: "window",
        title,
        rank,
        provider: provider.name,
        account: provider.account,
        color: provider.color ?? provider.colors?.[appearance] ?? colors.onSurface,
        window,
      }));
  });
  const slots = lines.length + (dropped > 0 ? 1 : 0);
  // Narrow widgets stack the label above a full-width bar so bars and reset badges fit without clipping.
  const narrow = contentWidth < 250;
  const stackedRow = 48;
  const wideRow = 34;
  const compactRow = 20;
  const layout: "stacked" | "wide" | "compact" = narrow
    ? slots * stackedRow <= contentHeight
      ? "stacked"
      : "compact"
    : slots * wideRow <= contentHeight
      ? "wide"
      : "compact";
  const minRow = layout === "stacked" ? stackedRow : layout === "wide" ? wideRow : compactRow;
  // Glance columns hold at most ten children, the overflow note included.
  const capacity = Math.max(1, Math.min(9, Math.floor(contentHeight / minRow)));
  // Out of room, every account keeps its tightest limit before anyone shows a second.
  const kept = new Set([...lines].sort((a, b) => a.rank - b.rank).slice(0, capacity - 1));
  const shown = slots > capacity ? lines.filter((line) => kept.has(line)) : lines;
  const hidden = lines.length - shown.length + dropped;
  const visibleSlots = Math.max(1, shown.length + (hidden > 0 ? 1 : 0));
  // Share spare height across rows and center short lists so tall widgets do not leave a bottom void.
  const maxRowHeight = layout === "stacked" ? 88 : layout === "wide" ? 80 : 30;
  const rowHeight = Math.min(maxRowHeight, contentHeight / visibleSlots);
  const rowBarHeight =
    layout === "stacked"
      ? rowHeight >= 68
        ? 24
        : rowHeight >= 52
          ? 20
          : 18
      : rowHeight >= 68
        ? 24
        : 20;
  const stackedSpacerHeight = rowHeight >= 52 ? 4 : 2;
  const estimateSuffixWidth = (value: string) => {
    if (!value) return 0;
    let total = 8;
    for (let i = 0; i < value.length; i += 1) {
      total += value.charCodeAt(i) > 0x2e7f ? 11 : 6.5;
    }
    return Math.ceil(total);
  };
  const stackedHeaderGap = 6;
  const showStackedLeft =
    contentWidth - 48 - estimateSuffixWidth(`${text.left} ↗`) - stackedHeaderGap >= 64;

  const low = (remaining: number) => remaining <= 10;
  const timeLeft = (window: UsageWindow) =>
    window.resetsAt && window.durationMs
      ? Math.max(0, Math.min(1, (window.resetsAt - now) / window.durationMs))
      : null;
  const paceArrow = (window: UsageWindow) => {
    const left = timeLeft(window);
    if (left === null) return "";
    const gap = 100 - window.remaining - (1 - left) * 100;
    return gap > 5 ? " ↗" : gap < -5 ? " ↘" : " →";
  };

  const bar = (
    { window, color, account }: Extract<Line, { type: "window" }>,
    barWidth: number,
    barHeight: number,
    fillWidth: boolean,
  ) => {
    const safeWidth = Math.max(0, barWidth);
    const fill = Math.max(0, Math.min(safeWidth, (safeWidth * window.remaining) / 100));
    const refill = Math.max(
      0,
      Math.min(safeWidth, (safeWidth * Math.min(100 - window.remaining, window.refill ?? 0)) / 100),
    );
    const left = timeLeft(window);
    const tick =
      left === null || safeWidth < 5
        ? null
        : Math.max(0, Math.min(safeWidth - 5, safeWidth * left - 2.5));
    const labeled = barHeight >= 16;
    const resetPillWidth = window.resetClock ? window.resetClock.length * 5.6 + 20 : 0;
    // The account's name comes before the reset time when a narrow bar cannot hold both.
    const showReset = Boolean(
      labeled && window.resetClock && safeWidth >= resetPillWidth + (account ? 64 : 24),
    );
    const showTick = tick !== null && (!showReset || tick + 5 < safeWidth - resetPillWidth - 4);
    const fullFill = fillWidth && window.remaining >= 100;
    return (
      <Box
        modifiers={[
          ...(fillWidth ? [fillMaxWidth(), height(barHeight)] : [size(safeWidth, barHeight)]),
          background(colors.track),
          cornerRadius(6),
        ]}
      >
        {fullFill || fill > 0 ? (
          <Box
            modifiers={[
              fullFill ? fillMaxSize() : size(fill, barHeight),
              background(`${color}59`),
              cornerRadius(6),
            ]}
          />
        ) : null}
        {refill > 0 ? (
          <Box contentAlignment="centerEnd" modifiers={[fillMaxSize()]}>
            <Image
              source={{ uri: "t3_widget_hatch" }}
              tint={color}
              alpha={0.22}
              contentScale="fillBounds"
              modifiers={[size(refill, barHeight)]}
            />
          </Box>
        ) : null}
        {showTick ? (
          <Row modifiers={[fillMaxSize()]}>
            <Spacer modifiers={[width(tick)]} />
            <Box
              contentAlignment="center"
              modifiers={[size(5, barHeight), background(colors.surface)]}
            >
              <Box
                modifiers={[
                  size(2, Math.max(2, barHeight - 4)),
                  background(colors.onSurface),
                  cornerRadius(1),
                ]}
              />
            </Box>
          </Row>
        ) : null}
        {labeled && account ? (
          <Row verticalAlignment="center" modifiers={[fillMaxSize(), padding(6, 0, 6, 0)]}>
            <Text
              color={colors.onSurface}
              maxLines={1}
              style={{ fontSize: 10 }}
              modifiers={[width(Math.max(0, safeWidth - 12 - (showReset ? resetPillWidth : 0)))]}
            >
              {account}
            </Text>
          </Row>
        ) : null}
        {showReset ? (
          <Box contentAlignment="centerEnd" modifiers={[fillMaxSize(), padding(0, 0, 3, 0)]}>
            <Box modifiers={[background(colors.surface), cornerRadius(4), padding(4, 1, 4, 1)]}>
              <Text color={colors.onSurface} maxLines={1} style={{ fontSize: 9 }}>
                {`↻ ${window.resetClock}`}
              </Text>
            </Box>
          </Box>
        ) : null}
      </Box>
    );
  };

  const percentText = (remaining: number, fontSize: number) => (
    <Text
      color={low(remaining) ? colors.error : colors.onSurface}
      maxLines={1}
      style={{ fontSize, fontWeight: "bold" }}
    >
      {`${remaining}%`}
    </Text>
  );

  // Compact rows share one label column; with account names a narrow row has no room for a bar.
  const named = providers.some((provider) => provider.account);
  const compactBar = !(narrow && named);
  const compactGap = 4;
  const percentWidth = 40;
  const compactLabelWidth = !compactBar
    ? contentWidth - percentWidth
    : named
      ? 132
      : Math.min(labelWidth, Math.floor(contentWidth * 0.45));

  const row = (line: Line) => {
    if (line.type === "note")
      return (
        <Row
          key={`${line.title}-note`}
          verticalAlignment="center"
          modifiers={[fillMaxWidth(), height(rowHeight)]}
        >
          <Text color={colors.onSurface} maxLines={1} style={{ fontSize: 11 }}>
            {`${line.title}  `}
          </Text>
          <Text color={colors.muted} maxLines={1} style={{ fontSize: 11 }}>
            {line.text}
          </Text>
        </Row>
      );
    const fullLabel = `${line.title} ${line.window.label}`;
    if (layout === "compact") {
      return (
        <Row
          key={fullLabel}
          verticalAlignment="center"
          modifiers={[fillMaxWidth(), height(rowHeight)]}
        >
          <Text
            color={colors.muted}
            maxLines={1}
            style={{ fontSize: 10 }}
            modifiers={[width(compactLabelWidth)]}
          >
            {fullLabel}
          </Text>
          {compactBar ? <Spacer modifiers={[width(compactGap)]} /> : null}
          {compactBar
            ? bar(line, contentWidth - compactLabelWidth - compactGap - percentWidth, 6, false)
            : null}
          <Box contentAlignment="centerEnd" modifiers={[width(percentWidth)]}>
            {percentText(line.window.remaining, 10)}
          </Box>
        </Row>
      );
    }
    // The taller layouts name the account inside its bar.
    const label = `${line.provider} ${line.window.label}`;
    if (layout === "stacked") {
      const arrow = paceArrow(line.window);
      const suffix = showStackedLeft ? `${text.left}${arrow}` : arrow.trim();
      const metricWidth = `${line.window.remaining}%`.length * 10 + 8 + estimateSuffixWidth(suffix);
      const stackedLabelWidth = Math.max(0, contentWidth - metricWidth - stackedHeaderGap);
      return (
        <Column
          key={fullLabel}
          verticalAlignment="center"
          modifiers={[fillMaxWidth(), height(rowHeight)]}
        >
          <Row verticalAlignment="center" modifiers={[fillMaxWidth()]}>
            <Text
              color={colors.muted}
              maxLines={1}
              style={{ fontSize: 11 }}
              modifiers={[width(stackedLabelWidth)]}
            >
              {label}
            </Text>
            <Spacer modifiers={[width(stackedHeaderGap)]} />
            <Box contentAlignment="centerEnd" modifiers={[fillMaxWidth()]}>
              <Row verticalAlignment="bottom">
                {percentText(line.window.remaining, 15)}
                {suffix ? (
                  <Text
                    color={colors.muted}
                    maxLines={1}
                    style={{ fontSize: 10 }}
                    modifiers={[padding(3, 0, 0, 2)]}
                  >
                    {suffix}
                  </Text>
                ) : null}
              </Row>
            </Box>
          </Row>
          <Spacer modifiers={[height(stackedSpacerHeight)]} />
          {bar(line, contentWidth, rowBarHeight, true)}
        </Column>
      );
    }
    return (
      <Row
        key={fullLabel}
        verticalAlignment="center"
        modifiers={[fillMaxWidth(), height(rowHeight)]}
      >
        <Column modifiers={[width(labelWidth)]}>
          <Text color={colors.muted} maxLines={1} style={{ fontSize: 10 }}>
            {label}
          </Text>
          <Row verticalAlignment="bottom">
            {percentText(line.window.remaining, 18)}
            <Text
              color={colors.muted}
              maxLines={1}
              style={{ fontSize: 10 }}
              modifiers={[padding(3, 0, 0, 3)]}
            >
              {`${text.left}${paceArrow(line.window)}`}
            </Text>
          </Row>
        </Column>
        <Spacer modifiers={[width(8)]} />
        {bar(line, contentWidth - labelWidth - 8, rowBarHeight, true)}
      </Row>
    );
  };

  return (
    // Android lacks widgetURL; one card Button routes taps to the app listener opening props.url.
    <Button
      colors={{ containerColor: colors.surface }}
      modifiers={[fillMaxSize()]}
      onClick={() => {}}
    >
      <Column modifiers={[fillMaxSize(), paddingAll(pad)]}>
        <Column verticalAlignment="center" modifiers={[fillMaxWidth(), height(contentHeight)]}>
          {shown.map(row)}
          {hidden > 0 ? (
            <Text color={colors.muted} maxLines={1} style={{ fontSize: 10 }}>
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text */}
              {text.moreInApp[String(hidden)] ?? `${hidden} more in T3`}
            </Text>
          ) : null}
        </Column>
        <Text
          color={colors.muted}
          maxLines={1}
          style={{ fontSize: 10 }}
          modifiers={[height(footer)]}
        >
          {props.checkedAt
            ? text.asOf.replace(
                "{time}",
                new Date(props.checkedAt).toLocaleString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                  month: "short",
                  day: "numeric",
                }),
              )
            : text.tapToConnect}
        </Text>
      </Column>
    </Button>
  );
}

export default createWidget("SubscriptionUsage", SubscriptionUsage);
