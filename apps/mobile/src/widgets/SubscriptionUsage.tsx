import { HStack, ProgressView, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import {
  accessibilityElement,
  accessibilityLabel,
  containerBackground,
  dynamicTypeSize,
  environment,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  layoutPriority,
  lineLimit,
  progressViewStyle,
  tint,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import { createWidget, type WidgetEnvironment } from "expo-widgets";

import type { SubscriptionUsageSnapshot as SubscriptionUsageProps } from "./subscriptionUsageSnapshot";

type UsageConfiguration = {
  codexPeriod?: "auto" | "session" | "weekly";
  claudePeriod?: "auto" | "session" | "weekly";
};

function SubscriptionUsage(
  props: SubscriptionUsageProps,
  widgetEnvironment: WidgetEnvironment<UsageConfiguration> & {
    showsContainerBackground?: boolean;
  },
) {
  "widget";
  // The extension evaluates this function without the app's module scope.
  const family = widgetEnvironment.widgetFamily;
  // Gallery snapshots can render an old timeline entry after it has expired.
  const now = Math.max(widgetEnvironment.date?.getTime() ?? 0, Date.now());
  const accessory = family === "accessoryRectangular";
  const glance = accessory || widgetEnvironment.levelOfDetail === "simplified";
  const stacked = glance || family === "systemSmall";
  const dense = family === "systemSmall" || family === "systemMedium";
  const monochrome =
    widgetEnvironment.widgetRenderingMode !== "fullColor" || widgetEnvironment.isLuminanceReduced;
  const mode = props.theme?.mode;
  const appearance =
    mode === "light" || mode === "dark"
      ? mode
      : widgetEnvironment.colorScheme === "dark"
        ? "dark"
        : "light";
  // StandBy can remove the card even in full color; text must then follow the host.
  const palette =
    !accessory && !monochrome && widgetEnvironment.showsContainerBackground !== false
      ? props.theme?.[appearance]
      : undefined;
  const primary = palette?.foreground ?? "primary";
  const secondary = palette?.secondary ?? "secondary";
  // English until the app publishes its first snapshot in the UI language.
  const text = props.text ?? {
    refresh: "Open T3 to refresh",
    noSessionLimit: "No session limit reported",
    noWeeklyLimit: "No weekly limit reported",
    subscriptionRemaining: "Subscription remaining",
    percentLeft: "{remaining}% left",
    windowPercentLeft: "{window} · {remaining}% left",
    notApplicable: "N/A",
    openApp: "Open T3",
    noLimits: "No subscription limits available.",
    asOf: "As of {time}",
    tapToConnect: "Tap to connect in T3",
    providerAccessibility: "{provider}. {detail}.",
    windowAccessibility: "{provider}, {window}, {remaining} percent remaining. {reset}. {detail}.",
    moreInApp: {} as Record<string, string>,
  };
  const providers = props.providers ?? [
    // oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text
    { name: "Codex", detail: "Open T3 to connect", windows: [], expiresAt: 0 },
    // oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text
    { name: "Claude", detail: "Open T3 to connect", windows: [], expiresAt: 0 },
  ];
  // Each entry is one account; past one row they share a grid of smaller cells.
  const perRow = stacked ? 1 : family === "systemExtraLarge" ? 4 : 2;
  const entries = providers.slice(0, stacked ? 3 : family === "systemMedium" ? 4 : 8);
  const hiddenEntries = providers.length - entries.length;
  const rowCount = Math.ceil(entries.length / perRow);
  const grid = !stacked && rowCount > 1;
  const compact = stacked || (grid && (dense || rowCount > 2));
  const limit = grid ? 2 : family === "systemExtraLarge" ? 6 : family === "systemLarge" ? 4 : 2;
  const cells = entries.map((provider) => {
    const title = provider.account ? `${provider.name} · ${provider.account}` : provider.name;
    const stale = provider.windows.length > 0 && now >= provider.expiresAt;
    const period =
      widgetEnvironment.configuration?.[
        provider.name === "Claude" ? "claudePeriod" : "codexPeriod"
      ] ?? "auto";
    const windows = stale
      ? []
      : provider.windows.filter((window) => period === "auto" || window.kind === period);
    const tightest = windows.reduce<(typeof windows)[number] | undefined>(
      (result, window) => (!result || window.remaining < result.remaining ? window : result),
      undefined,
    );
    const compactWindows = [
      windows.find((window) => window.kind === "session"),
      windows.find((window) => window.kind === "weekly"),
    ].filter((window) => window !== undefined);
    const shown =
      glance || (stacked && entries.length > 2)
        ? tightest
          ? [tightest]
          : []
        : family === "systemSmall" && compactWindows.length > 0
          ? compactWindows
          : period === "auto" && compactWindows.length > 0
            ? [
                ...compactWindows,
                ...windows.filter((window) => !compactWindows.includes(window)),
              ].slice(0, limit)
            : windows.slice(0, limit);
    const detail = stale
      ? text.refresh
      : period !== "auto" && windows.length === 0 && provider.windows.length > 0
        ? period === "session"
          ? text.noSessionLimit
          : text.noWeeklyLimit
        : provider.detail;
    const hiddenCount =
      (period === "auto" ? (provider.totalWindows ?? windows.length) : windows.length) - limit;
    const note = detail === text.subscriptionRemaining ? undefined : detail;
    const subtitles = compact
      ? shown.length === 0
        ? [note ?? " "]
        : []
      : provider.account
        ? [provider.account, ...(note ? [note] : [])]
        : [note ?? " "];
    const barModifiers = [
      progressViewStyle("linear"),
      frame({ height: 4 }),
      ...(monochrome
        ? []
        : [tint(provider.color ?? (provider.name === "Claude" ? "#d97757" : "#8e8e93"))]),
    ];
    if (accessory) {
      const label = provider.account ?? tightest?.label;
      return (
        <VStack
          key={title}
          alignment="leading"
          spacing={2}
          modifiers={[
            accessibilityElement("ignore"),
            accessibilityLabel(
              tightest
                ? text.windowAccessibility
                    .replace("{provider}", title)
                    .replace("{window}", tightest.label)
                    .replace("{remaining}", String(tightest.remaining))
                    .replace("{reset}", tightest.reset)
                    .replace("{detail}", provider.detail)
                : text.providerAccessibility
                    .replace("{provider}", title)
                    .replace("{detail}", detail),
            ),
          ]}
        >
          <HStack spacing={4}>
            <Text
              modifiers={[
                font({ textStyle: "caption", weight: "semibold" }),
                lineLimit(1),
                foregroundStyle(primary),
              ]}
            >
              {label ? `${provider.name} · ${label}` : provider.name}
            </Text>
            <Spacer minLength={2} />
            <Text
              modifiers={[
                font({ textStyle: "caption", weight: "semibold" }),
                lineLimit(1),
                layoutPriority(1),
                foregroundStyle(primary),
              ]}
            >
              {tightest
                ? text.percentLeft.replace("{remaining}", String(tightest.remaining))
                : period !== "auto" && !stale && provider.windows.length > 0
                  ? text.notApplicable
                  : text.openApp}
            </Text>
          </HStack>
          {tightest ? (
            <ProgressView value={tightest.remaining / 100} modifiers={barModifiers} />
          ) : null}
        </VStack>
      );
    }
    return (
      <VStack
        key={title}
        alignment="leading"
        spacing={dense ? 1 : compact ? 2 : 4}
        modifiers={[
          frame({ maxWidth: Infinity, alignment: "leading" }),
          fixedSize({ horizontal: false, vertical: true }),
        ]}
      >
        <Text
          modifiers={[
            font({ textStyle: compact ? "caption" : "headline", weight: "bold" }),
            lineLimit(1),
            foregroundStyle(primary),
          ]}
        >
          {compact ? title : provider.name}
        </Text>
        {subtitles.map((subtitle) => (
          <Text
            key={subtitle}
            modifiers={[font({ textStyle: "caption2" }), foregroundStyle(secondary), lineLimit(1)]}
          >
            {subtitle}
          </Text>
        ))}
        {shown.map((window) => (
          <VStack
            key={window.label}
            alignment="leading"
            spacing={dense ? 1 : 2}
            modifiers={[
              accessibilityElement("ignore"),
              accessibilityLabel(
                text.windowAccessibility
                  .replace("{provider}", title)
                  .replace("{window}", window.label)
                  .replace("{remaining}", String(window.remaining))
                  .replace("{reset}", window.reset)
                  .replace("{detail}", provider.detail),
              ),
            ]}
          >
            <HStack spacing={4}>
              <Text
                modifiers={[
                  font({ textStyle: compact || dense ? "caption2" : "caption" }),
                  foregroundStyle(secondary),
                  lineLimit(1),
                ]}
              >
                {window.label}
              </Text>
              <Spacer minLength={2} />
              <Text
                modifiers={[
                  font({
                    textStyle: compact || dense ? "caption2" : "caption",
                    weight: "semibold",
                  }),
                  lineLimit(1),
                  layoutPriority(1),
                  foregroundStyle(
                    window.remaining <= 10 && !monochrome
                      ? (palette?.danger ??
                          (widgetEnvironment.colorScheme === "light" ? "#dc2626" : "#fca5a5"))
                      : primary,
                  ),
                ]}
              >
                {text.percentLeft.replace("{remaining}", String(window.remaining))}
              </Text>
            </HStack>
            <ProgressView value={window.remaining / 100} modifiers={barModifiers} />
            {!compact ? (
              <Text modifiers={[font({ size: 10 }), foregroundStyle(secondary), lineLimit(1)]}>
                {window.reset}
              </Text>
            ) : null}
          </VStack>
        ))}
        {!compact && !grid && !stale && hiddenCount > 0 ? (
          <Text
            modifiers={[font({ textStyle: "caption2" }), foregroundStyle(secondary), lineLimit(1)]}
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text */}
            {text.moreInApp[String(hiddenCount)] ?? `${hiddenCount} more in T3`}
          </Text>
        ) : null}
      </VStack>
    );
  });
  const hiddenText = text.moreInApp[String(hiddenEntries)] ?? `${hiddenEntries} more in T3`;
  const checkedText = props.checkedAt
    ? text.asOf.replace(
        "{time}",
        new Date(props.checkedAt).toLocaleString(undefined, {
          hour: "numeric",
          minute: "2-digit",
          month: "short",
          day: "numeric",
        }),
      )
    : text.tapToConnect;
  return (
    <VStack
      alignment="leading"
      spacing={accessory || dense ? 2 : 6}
      modifiers={[
        ...(props.url ? [widgetURL(props.url)] : []),
        // Stacked accounts leave no height for the largest text sizes, which would clip the outer rows.
        ...(rowCount > (accessory ? 2 : 1)
          ? [dynamicTypeSize({ max: accessory ? "large" : "xLarge" })]
          : []),
        ...(palette
          ? [
              containerBackground(palette.background, "widget"),
              environment("colorScheme", appearance),
            ]
          : []),
      ]}
    >
      {providers.length === 0 ? (
        <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(secondary)]}>
          {text.noLimits}
        </Text>
      ) : (
        <VStack
          alignment="leading"
          spacing={accessory && rowCount > 2 ? 2 : accessory || dense ? 4 : 8}
        >
          {Array.from({ length: rowCount }, (_, row) => {
            const rowCells = cells.slice(row * perRow, (row + 1) * perRow);
            return (
              <HStack key={row} alignment="top" spacing={16}>
                {rowCells}
                {/* Empty cells keep a short last row on the columns above it. */}
                {Array.from({ length: grid ? perRow - rowCells.length : 0 }, (_, index) => (
                  <Text key={index} modifiers={[frame({ maxWidth: Infinity })]}>
                    {" "}
                  </Text>
                ))}
              </HStack>
            );
          })}
        </VStack>
      )}
      {!accessory ? <Spacer minLength={0} /> : null}
      {!accessory ? (
        <Text
          modifiers={[font({ textStyle: "caption2" }), foregroundStyle(secondary), lineLimit(1)]}
        >
          {hiddenEntries > 0 ? `${hiddenText} · ${checkedText}` : checkedText}
        </Text>
      ) : null}
    </VStack>
  );
}

export default createWidget("SubscriptionUsage", SubscriptionUsage);
