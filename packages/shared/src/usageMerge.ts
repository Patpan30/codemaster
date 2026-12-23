import {
  ProviderInstanceId,
  USAGE_MERGE_COMPATIBLE_SINCE,
  type EnvironmentId,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSource,
  type UsageSourceFingerprint,
  type UsageSummary,
  type UsageTokenTotals,
} from "@t3tools/contracts";

export interface EnvironmentUsage {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly summary: UsageSummary;
}

export interface ProviderTotals {
  readonly provider: UsageProviderKind;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly sessions: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

export interface CustomApiProviderTotals {
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: UsageProviderKind;
  readonly displayName: string;
  readonly endpointHost: string | null;
  readonly totalTokens: number;
  readonly tokens: UsageTokenTotals;
  readonly records: number;
  readonly sessions: number;
  readonly tokenShare: number;
}

export interface ModelTotals {
  readonly model: string;
  readonly provider: UsageProviderKind;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly providerDisplayName?: string | undefined;
  readonly customApiEndpointHost?: string | undefined;
  readonly excludeFromCost?: true | undefined;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly tokens: UsageTokenTotals;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly unpricedTokens: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

/** When every record lacks rates, costUsd is unknown and must not be displayed as a dollar figure. */
export function isModelCostUnknown(model: ModelTotals): boolean {
  return (
    model.excludeFromCost === true || (model.records > 0 && model.unpricedRecords >= model.records)
  );
}

export function splitOutputTokens({ outputTokens, reasoningTokens }: UsageTokenTotals) {
  const thinking = Math.min(outputTokens, reasoningTokens);
  return { thinking, otherOutput: outputTokens - thinking };
}

export interface DailyTotals {
  readonly day: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, { costUsd: number; totalTokens: number }>;
  readonly byCustomApiProvider?: ReadonlyMap<
    ProviderInstanceId,
    { provider: UsageProviderKind; totalTokens: number }
  >;
}

export interface HourlyTotals {
  readonly day: string;
  readonly hourStart: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, { costUsd: number; totalTokens: number }>;
  readonly byCustomApiProvider?: ReadonlyMap<
    ProviderInstanceId,
    { provider: UsageProviderKind; totalTokens: number }
  >;
}

export interface CostQuality {
  readonly providerReportedShare: number;
  readonly modelPricedShare: number;
  readonly unpricedShare: number;
  readonly cacheSavingsUsd: number;
}

export interface CategoryCost {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly unsplit: number;
}

export interface SpeedCost {
  readonly standard: number;
  readonly fast: number;
  readonly ultrafast: number;
  readonly premium: number;
}

export interface UsageContractMismatch {
  readonly environmentId: EnvironmentId;
  readonly direction: "serverBehind" | "clientBehind";
  readonly contractVersion: number;
}

export interface MergedUsage {
  readonly costUsd: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly sessions: number;
  readonly providers: readonly ProviderTotals[];
  readonly customApiProviders: readonly CustomApiProviderTotals[];
  readonly models: readonly ModelTotals[];
  readonly daily: readonly DailyTotals[];
  readonly hourly: readonly HourlyTotals[];
  readonly costQuality: CostQuality;
  readonly categoryCost: CategoryCost;
  readonly speedCost: SpeedCost;
  readonly duplicateSources: readonly string[];
  readonly contributingEnvironments: readonly EnvironmentId[];
  readonly contractMismatches: readonly UsageContractMismatch[];
}

// volumeId distinguishes machines sharing a hostname and home path.
function fingerprintKey(fingerprint: UsageSourceFingerprint): string {
  return [
    fingerprint.hostId,
    fingerprint.provider,
    fingerprint.resolvedHomePath,
    fingerprint.volumeId,
  ].join(" ");
}

// Sources are one directory when either their legacy key or their physicalSourceId matches.
// physicalSourceId joins a directory read natively by Windows and through a WSL mount (path
// and dev:ino both differ); the legacy key still joins installs whose host scopes differ.
export function sourceIdentity(
  fingerprints: Iterable<UsageSourceFingerprint>,
): (fingerprint: UsageSourceFingerprint) => string {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const next = parent.get(key);
    if (next === undefined || next === key) return key;
    const root = find(next);
    parent.set(key, root);
    return root;
  };
  for (const fingerprint of fingerprints) {
    if (fingerprint.physicalSourceId === undefined) continue;
    const legacy = find(fingerprintKey(fingerprint));
    const physical = find(`\u0000${fingerprint.provider}\u0000${fingerprint.physicalSourceId}`);
    if (legacy !== physical) parent.set(legacy, physical);
  }
  return (fingerprint) => find(fingerprintKey(fingerprint));
}

function bucketsForSource(summary: UsageSummary, source: UsageSource): readonly UsageBucket[] {
  const providerSources = summary.sources.filter(
    (entry) => entry.fingerprint.provider === source.fingerprint.provider,
  );
  return summary.buckets.filter(
    (bucket) =>
      bucket.provider === source.fingerprint.provider &&
      (bucket.sourcePath === source.fingerprint.resolvedHomePath ||
        (bucket.sourcePath === undefined && providerSources.length === 1)),
  );
}

function bucketKey(bucket: UsageBucket): string {
  return JSON.stringify([
    bucket.day,
    bucket.hourStart ?? null,
    bucket.provider,
    bucket.providerInstanceId ?? null,
    bucket.model,
  ]);
}

function claimSources(
  environments: readonly EnvironmentUsage[],
  sourceKey: (fingerprint: UsageSourceFingerprint) => string,
): {
  readonly ownerScanByFingerprint: ReadonlyMap<string, { readonly source: UsageSource }>;
  readonly supplementalBucketsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlySet<UsageBucket>>;
  readonly sessionsByFingerprint: ReadonlyMap<string, number>;
  readonly duplicates: readonly string[];
} {
  const ownerScanByFingerprint = new Map<
    string,
    { environment: EnvironmentUsage; source: UsageSource }
  >();
  const seenBucketKeysByFingerprint = new Map<string, Set<string>>();
  const supplementalBucketsByEnvironment = new Map<EnvironmentId, Set<UsageBucket>>();
  const sessionsByFingerprint = new Map<string, number>();
  const duplicates: string[] = [];

  const ordered = [...environments].sort(
    (a, b) =>
      (Date.parse(b.summary.readAt) || 0) - (Date.parse(a.summary.readAt) || 0) ||
      a.environmentId.localeCompare(b.environmentId),
  );

  for (const status of ["ok", "partial", "failed"] as const) {
    for (const environment of ordered) {
      for (const source of environment.summary.sources) {
        if (source.status !== status) continue;
        const key = sourceKey(source.fingerprint);
        if (ownerScanByFingerprint.has(key)) {
          duplicates.push(`${environment.label}: ${source.fingerprint.resolvedHomePath}`);
          continue;
        }
        ownerScanByFingerprint.set(key, { environment, source });
        sessionsByFingerprint.set(key, source.distinctSessions);
      }
    }
  }

  // Keep cells unique to newer partial scans; aggregates cannot reconcile overlapping records without double-counting.
  for (const environment of ordered) {
    for (const source of environment.summary.sources) {
      if (source.status !== "partial") continue;
      const key = sourceKey(source.fingerprint);
      const owner = ownerScanByFingerprint.get(key);
      // A scan under another model filter counts different records, so its cells are not missing ones.
      if (
        owner?.source.status !== "ok" ||
        Date.parse(environment.summary.readAt) <= Date.parse(owner.environment.summary.readAt) ||
        JSON.stringify(environment.summary.modelFilter) !==
          JSON.stringify(owner.environment.summary.modelFilter)
      ) {
        continue;
      }
      let seen = seenBucketKeysByFingerprint.get(key);
      if (seen === undefined) {
        seen = new Set(bucketsForSource(owner.environment.summary, owner.source).map(bucketKey));
        seenBucketKeysByFingerprint.set(key, seen);
      }
      const supplemental =
        supplementalBucketsByEnvironment.get(environment.environmentId) ?? new Set<UsageBucket>();
      let added = false;
      for (const bucket of bucketsForSource(environment.summary, source)) {
        const cell = bucketKey(bucket);
        if (seen.has(cell)) continue;
        seen.add(cell);
        supplemental.add(bucket);
        added = true;
      }
      if (!added) continue;
      supplementalBucketsByEnvironment.set(environment.environmentId, supplemental);
      sessionsByFingerprint.set(
        key,
        Math.max(sessionsByFingerprint.get(key) ?? 0, source.distinctSessions),
      );
    }
  }

  return {
    ownerScanByFingerprint,
    supplementalBucketsByEnvironment,
    sessionsByFingerprint,
    duplicates,
  };
}

function ownedContribution(
  environment: EnvironmentUsage,
  ownerScanByFingerprint: ReadonlyMap<string, { readonly source: UsageSource }>,
  supplementalBuckets: ReadonlySet<UsageBucket>,
  sessionsByFingerprint: ReadonlyMap<string, number>,
  sourceKey: (fingerprint: UsageSourceFingerprint) => string,
): {
  readonly buckets: readonly UsageBucket[];
  readonly sessionsByProvider: ReadonlyMap<UsageProviderKind, number>;
  readonly sessionsByCustomApiInstance: ReadonlyMap<ProviderInstanceId, number>;
} {
  const ownedProviders = new Set<UsageProviderKind>();
  const ownedSources = new Set<string>();
  const ownedSourceSessions = new Map<
    string,
    { readonly source: UsageSource; readonly sessions: number }
  >();
  for (const source of environment.summary.sources) {
    if (source.status === "missing") continue;
    const key = sourceKey(source.fingerprint);
    // By source, not environment: one server can reach a directory through two
    // mounts, and only the winning reading may count.
    if (ownerScanByFingerprint.get(key)?.source === source) {
      const provider = source.fingerprint.provider;
      const sourcePathKey = `${provider}\u0000${source.fingerprint.resolvedHomePath}`;
      ownedProviders.add(provider);
      ownedSources.add(sourcePathKey);
      ownedSourceSessions.set(sourcePathKey, {
        source,
        sessions: sessionsByFingerprint.get(key) ?? source.distinctSessions,
      });
    }
  }
  const buckets = environment.summary.buckets.filter(
    (bucket) =>
      supplementalBuckets.has(bucket) ||
      (bucket.sourcePath === undefined
        ? ownedProviders.has(bucket.provider)
        : ownedSources.has(`${bucket.provider}\u0000${bucket.sourcePath}`)),
  );
  const customApiInstanceBySourcePath = new Map<string, ProviderInstanceId | null>();
  for (const bucket of buckets) {
    if (bucket.sourcePath === undefined) continue;
    const sourcePathKey = `${bucket.provider}\u0000${bucket.sourcePath}`;
    if (bucket.excludeFromCost === true && bucket.providerInstanceId !== undefined) {
      const existing = customApiInstanceBySourcePath.get(sourcePathKey);
      if (existing === undefined) {
        customApiInstanceBySourcePath.set(sourcePathKey, bucket.providerInstanceId);
      } else if (existing !== bucket.providerInstanceId) {
        customApiInstanceBySourcePath.set(sourcePathKey, null);
      }
    } else {
      customApiInstanceBySourcePath.set(sourcePathKey, null);
    }
  }
  const sessionsByProvider = new Map<UsageProviderKind, number>();
  const sessionsByCustomApiInstance = new Map<ProviderInstanceId, number>();
  for (const [sourcePathKey, { source, sessions }] of ownedSourceSessions) {
    if (source.customApiDistinctSessions !== undefined) {
      for (const [rawId, count] of Object.entries(source.customApiDistinctSessions)) {
        const instanceId = ProviderInstanceId.make(rawId);
        sessionsByCustomApiInstance.set(
          instanceId,
          (sessionsByCustomApiInstance.get(instanceId) ?? 0) + count,
        );
      }
      const provider = source.fingerprint.provider;
      sessionsByProvider.set(provider, (sessionsByProvider.get(provider) ?? 0) + sessions);
      continue;
    }
    const fallbackInstanceId = customApiInstanceBySourcePath.get(sourcePathKey);
    const customInstanceId =
      source.excludeFromCost === true && source.providerInstanceId !== undefined
        ? source.providerInstanceId
        : fallbackInstanceId !== undefined && fallbackInstanceId !== null && sessions > 0
          ? fallbackInstanceId
          : undefined;
    if (customInstanceId !== undefined) {
      sessionsByCustomApiInstance.set(
        customInstanceId,
        (sessionsByCustomApiInstance.get(customInstanceId) ?? 0) + sessions,
      );
    } else {
      const provider = source.fingerprint.provider;
      sessionsByProvider.set(provider, (sessionsByProvider.get(provider) ?? 0) + sessions);
    }
  }
  return {
    buckets,
    sessionsByProvider,
    sessionsByCustomApiInstance,
  };
}

function bucketTokens(bucket: UsageBucket): number {
  // reasoningTokens is a subset of outputTokens and must not be added again.
  return (
    bucket.totals.uncachedInputTokens +
    bucket.totals.cachedInputTokens +
    bucket.totals.cacheCreationTokens +
    bucket.totals.outputTokens
  );
}

export function isCompatibleUsageContractVersion(version: number, expected: number): boolean {
  return version >= USAGE_MERGE_COMPATIBLE_SINCE && version <= expected;
}

const EMPTY_MERGED: MergedUsage = {
  costUsd: 0,
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  records: 0,
  sessions: 0,
  providers: [],
  customApiProviders: [],
  models: [],
  daily: [],
  hourly: [],
  costQuality: {
    providerReportedShare: 0,
    modelPricedShare: 0,
    unpricedShare: 0,
    cacheSavingsUsd: 0,
  },
  categoryCost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unsplit: 0 },
  speedCost: { standard: 0, fast: 0, ultrafast: 0, premium: 0 },
  duplicateSources: [],
  contributingEnvironments: [],
  contractMismatches: [],
};

export function mergeUsage(
  environments: readonly EnvironmentUsage[],
  expectedContractVersion: number,
): MergedUsage {
  if (environments.length === 0) return EMPTY_MERGED;

  const current: EnvironmentUsage[] = [];
  const contractMismatches: UsageContractMismatch[] = [];
  for (const environment of environments) {
    if (
      isCompatibleUsageContractVersion(environment.summary.contractVersion, expectedContractVersion)
    ) {
      current.push(environment);
    } else {
      contractMismatches.push({
        environmentId: environment.environmentId,
        direction:
          environment.summary.contractVersion < expectedContractVersion
            ? "serverBehind"
            : "clientBehind",
        contractVersion: environment.summary.contractVersion,
      });
    }
  }

  const sourceKey = sourceIdentity(
    current.flatMap((environment) =>
      environment.summary.sources.map((source) => source.fingerprint),
    ),
  );
  const {
    ownerScanByFingerprint,
    supplementalBucketsByEnvironment,
    sessionsByFingerprint,
    duplicates,
  } = claimSources(current, sourceKey);

  let costUsd = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let records = 0;
  let costEligibleRecords = 0;
  let sessions = 0;
  let cacheSavingsUsd = 0;
  let providerReportedRecords = 0;
  let unpricedRecords = 0;
  const categoryCost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const speedCost = { fast: 0, ultrafast: 0, premium: 0 };

  const providerAccumulator = new Map<
    UsageProviderKind,
    { costUsd: number; totalTokens: number; records: number; sessions: number }
  >();
  const customApiProviderAccumulator = new Map<
    ProviderInstanceId,
    {
      providerInstanceId: ProviderInstanceId;
      provider: UsageProviderKind;
      displayName: string;
      endpointHost: string | null;
      totalTokens: number;
      tokens: UsageTokenTotals;
      records: number;
      sessions: number;
      bucketSessions: number;
      hasDedicatedSource: boolean;
    }
  >();
  const modelAccumulator = new Map<
    string,
    {
      model: string;
      provider: UsageProviderKind;
      providerInstanceId?: ProviderInstanceId | undefined;
      providerDisplayName?: string | undefined;
      customApiEndpointHost?: string | undefined;
      excludeFromCost?: true | undefined;
      costUsd: number;
      totalTokens: number;
      tokens: UsageTokenTotals;
      records: number;
      unpricedRecords: number;
      unpricedTokens: number;
    }
  >();
  const dailyAccumulator = new Map<
    string,
    {
      costUsd: number;
      totalTokens: number;
      byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
      byCustomApiProvider: Map<
        ProviderInstanceId,
        { provider: UsageProviderKind; totalTokens: number }
      >;
    }
  >();
  const hourlyAccumulator = new Map<
    string,
    {
      day: string;
      hourStart: string;
      costUsd: number;
      totalTokens: number;
      byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
      byCustomApiProvider: Map<
        ProviderInstanceId,
        { provider: UsageProviderKind; totalTokens: number }
      >;
    }
  >();
  const contributingEnvironments: EnvironmentId[] = [];

  for (const environment of current) {
    const { buckets, sessionsByProvider, sessionsByCustomApiInstance } = ownedContribution(
      environment,
      ownerScanByFingerprint,
      supplementalBucketsByEnvironment.get(environment.environmentId) ?? new Set(),
      sessionsByFingerprint,
      sourceKey,
    );
    if (buckets.length > 0) contributingEnvironments.push(environment.environmentId);

    for (const [providerKind, providerSessions] of sessionsByProvider) {
      sessions += providerSessions;
      if (providerSessions === 0) continue;
      const provider = providerAccumulator.get(providerKind) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      provider.sessions += providerSessions;
      providerAccumulator.set(providerKind, provider);
    }

    for (const bucket of buckets) {
      const tokens = bucketTokens(bucket);
      const isCustomApi = bucket.excludeFromCost === true;
      const bucketCostUsd = isCustomApi ? 0 : bucket.costUsd;

      uncachedInputTokens += bucket.totals.uncachedInputTokens;
      cachedInputTokens += bucket.totals.cachedInputTokens;
      cacheCreationTokens += bucket.totals.cacheCreationTokens;
      outputTokens += bucket.totals.outputTokens;
      reasoningTokens += bucket.totals.reasoningTokens;
      records += bucket.records;

      if (!isCustomApi) {
        costUsd += bucket.costUsd;
        cacheSavingsUsd += bucket.cacheSavingsUsd;
        costEligibleRecords += bucket.records;
        unpricedRecords += bucket.unpricedRecords;
        if (bucket.costSource === "providerReported") providerReportedRecords += bucket.records;
        if (bucket.categoryCostUsd !== undefined) {
          categoryCost.input += bucket.categoryCostUsd.input;
          categoryCost.cacheRead += bucket.categoryCostUsd.cacheRead;
          categoryCost.cacheWrite += bucket.categoryCostUsd.cacheWrite;
          categoryCost.output += bucket.categoryCostUsd.output;
        }
        speedCost.fast += bucket.fastCostUsd ?? 0;
        speedCost.ultrafast += bucket.ultrafastCostUsd ?? 0;
        speedCost.premium += bucket.speedPremiumUsd ?? 0;

        const provider = providerAccumulator.get(bucket.provider) ?? {
          costUsd: 0,
          totalTokens: 0,
          records: 0,
          sessions: 0,
        };
        provider.costUsd += bucket.costUsd;
        provider.totalTokens += tokens;
        provider.records += bucket.records;
        providerAccumulator.set(bucket.provider, provider);
      } else if (bucket.providerInstanceId !== undefined) {
        const instanceId = bucket.providerInstanceId;
        const customProvider = customApiProviderAccumulator.get(instanceId) ?? {
          providerInstanceId: instanceId,
          provider: bucket.provider,
          displayName: bucket.providerDisplayName ?? instanceId,
          endpointHost: bucket.customApiEndpointHost ?? null,
          totalTokens: 0,
          tokens: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          records: 0,
          sessions: 0,
          bucketSessions: 0,
          hasDedicatedSource: false,
        };
        if (bucket.providerDisplayName) customProvider.displayName = bucket.providerDisplayName;
        if (bucket.customApiEndpointHost)
          customProvider.endpointHost = bucket.customApiEndpointHost;
        customProvider.totalTokens += tokens;
        customProvider.tokens = {
          uncachedInputTokens:
            customProvider.tokens.uncachedInputTokens + bucket.totals.uncachedInputTokens,
          cachedInputTokens:
            customProvider.tokens.cachedInputTokens + bucket.totals.cachedInputTokens,
          cacheCreationTokens:
            customProvider.tokens.cacheCreationTokens + bucket.totals.cacheCreationTokens,
          outputTokens: customProvider.tokens.outputTokens + bucket.totals.outputTokens,
          reasoningTokens: customProvider.tokens.reasoningTokens + bucket.totals.reasoningTokens,
        };
        customProvider.records += bucket.records;
        customProvider.bucketSessions += bucket.sessions;
        customApiProviderAccumulator.set(instanceId, customProvider);
      }

      const modelKey =
        isCustomApi && bucket.providerInstanceId !== undefined
          ? `${bucket.provider}\u0000${bucket.providerInstanceId}\u0000${bucket.model}`
          : `${bucket.provider}\u0000\u0000${bucket.model}`;
      const model = modelAccumulator.get(modelKey) ?? {
        model: bucket.model,
        provider: bucket.provider,
        ...(isCustomApi && bucket.providerInstanceId !== undefined
          ? { providerInstanceId: bucket.providerInstanceId }
          : {}),
        ...(isCustomApi && bucket.providerDisplayName !== undefined
          ? { providerDisplayName: bucket.providerDisplayName }
          : {}),
        ...(isCustomApi && bucket.customApiEndpointHost !== undefined
          ? { customApiEndpointHost: bucket.customApiEndpointHost }
          : {}),
        ...(isCustomApi ? { excludeFromCost: true as const } : {}),
        costUsd: 0,
        totalTokens: 0,
        tokens: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        records: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
      };
      model.costUsd += bucketCostUsd;
      model.totalTokens += tokens;
      model.tokens = {
        uncachedInputTokens: model.tokens.uncachedInputTokens + bucket.totals.uncachedInputTokens,
        cachedInputTokens: model.tokens.cachedInputTokens + bucket.totals.cachedInputTokens,
        cacheCreationTokens: model.tokens.cacheCreationTokens + bucket.totals.cacheCreationTokens,
        outputTokens: model.tokens.outputTokens + bucket.totals.outputTokens,
        reasoningTokens: model.tokens.reasoningTokens + bucket.totals.reasoningTokens,
      };
      model.records += bucket.records;
      if (isCustomApi) {
        model.unpricedRecords += bucket.records;
        model.unpricedTokens += tokens;
      } else {
        model.unpricedRecords += bucket.unpricedRecords;
        if (bucket.unpricedTokens !== undefined) {
          model.unpricedTokens += bucket.unpricedTokens;
        } else if (bucket.records > 0) {
          model.unpricedTokens += (tokens * bucket.unpricedRecords) / bucket.records;
        }
      }
      modelAccumulator.set(modelKey, model);

      const day = dailyAccumulator.get(bucket.day) ?? {
        costUsd: 0,
        totalTokens: 0,
        byProvider: new Map<UsageProviderKind, { costUsd: number; totalTokens: number }>(),
        byCustomApiProvider: new Map<
          ProviderInstanceId,
          { provider: UsageProviderKind; totalTokens: number }
        >(),
      };
      day.costUsd += bucketCostUsd;
      day.totalTokens += tokens;
      if (isCustomApi && bucket.providerInstanceId !== undefined) {
        const dayCustom = day.byCustomApiProvider.get(bucket.providerInstanceId) ?? {
          provider: bucket.provider,
          totalTokens: 0,
        };
        dayCustom.totalTokens += tokens;
        day.byCustomApiProvider.set(bucket.providerInstanceId, dayCustom);
      } else {
        const dayProvider = day.byProvider.get(bucket.provider) ?? { costUsd: 0, totalTokens: 0 };
        dayProvider.costUsd += bucketCostUsd;
        dayProvider.totalTokens += tokens;
        day.byProvider.set(bucket.provider, dayProvider);
      }
      dailyAccumulator.set(bucket.day, day);

      if (bucket.hourStart !== undefined) {
        const hour = hourlyAccumulator.get(bucket.hourStart) ?? {
          day: bucket.day,
          hourStart: bucket.hourStart,
          costUsd: 0,
          totalTokens: 0,
          byProvider: new Map<UsageProviderKind, { costUsd: number; totalTokens: number }>(),
          byCustomApiProvider: new Map<
            ProviderInstanceId,
            { provider: UsageProviderKind; totalTokens: number }
          >(),
        };
        hour.costUsd += bucketCostUsd;
        hour.totalTokens += tokens;
        if (isCustomApi && bucket.providerInstanceId !== undefined) {
          const hourCustom = hour.byCustomApiProvider.get(bucket.providerInstanceId) ?? {
            provider: bucket.provider,
            totalTokens: 0,
          };
          hourCustom.totalTokens += tokens;
          hour.byCustomApiProvider.set(bucket.providerInstanceId, hourCustom);
        } else {
          const hourProvider = hour.byProvider.get(bucket.provider) ?? {
            costUsd: 0,
            totalTokens: 0,
          };
          hourProvider.costUsd += bucketCostUsd;
          hourProvider.totalTokens += tokens;
          hour.byProvider.set(bucket.provider, hourProvider);
        }
        hourlyAccumulator.set(bucket.hourStart, hour);
      }
    }

    for (const [instanceId, instanceSessions] of sessionsByCustomApiInstance) {
      sessions += instanceSessions;
      const existing = customApiProviderAccumulator.get(instanceId);
      if (existing) {
        existing.sessions += instanceSessions;
        existing.hasDedicatedSource = true;
      } else if (instanceSessions > 0) {
        const sourceMeta = environment.summary.sources.find(
          (source) => source.providerInstanceId === instanceId,
        );
        if (sourceMeta) {
          customApiProviderAccumulator.set(instanceId, {
            providerInstanceId: instanceId,
            provider: sourceMeta.fingerprint.provider,
            displayName: sourceMeta.providerDisplayName ?? instanceId,
            endpointHost: sourceMeta.customApiEndpointHost ?? null,
            totalTokens: 0,
            tokens: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
            records: 0,
            sessions: instanceSessions,
            bucketSessions: 0,
            hasDedicatedSource: true,
          });
        }
      }
    }
  }

  const totalTokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;

  const providers: ProviderTotals[] = [...providerAccumulator.entries()]
    .map(([provider, totals]) => ({
      provider,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      records: totals.records,
      sessions: totals.sessions,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  for (const totals of customApiProviderAccumulator.values()) {
    if (!totals.hasDedicatedSource && totals.bucketSessions > 0) {
      totals.sessions += totals.bucketSessions;
      sessions += totals.bucketSessions;
    }
  }

  const customApiProviders: CustomApiProviderTotals[] = [...customApiProviderAccumulator.values()]
    .map((totals) => ({
      providerInstanceId: totals.providerInstanceId,
      provider: totals.provider,
      displayName: totals.displayName,
      endpointHost: totals.endpointHost,
      totalTokens: totals.totalTokens,
      tokens: totals.tokens,
      records: totals.records,
      sessions: totals.sessions,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.displayName.localeCompare(b.displayName));

  const models: ModelTotals[] = [...modelAccumulator.values()]
    .map((totals) => ({
      model: totals.model,
      provider: totals.provider,
      ...(totals.providerInstanceId !== undefined
        ? { providerInstanceId: totals.providerInstanceId }
        : {}),
      ...(totals.providerDisplayName !== undefined
        ? { providerDisplayName: totals.providerDisplayName }
        : {}),
      ...(totals.customApiEndpointHost !== undefined
        ? { customApiEndpointHost: totals.customApiEndpointHost }
        : {}),
      ...(totals.excludeFromCost !== undefined ? { excludeFromCost: totals.excludeFromCost } : {}),
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      tokens: totals.tokens,
      records: totals.records,
      unpricedRecords: totals.unpricedRecords,
      unpricedTokens: totals.unpricedTokens,
      costShare: totals.excludeFromCost === true || costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const daily: DailyTotals[] = [...dailyAccumulator.entries()]
    .map(([day, totals]) => ({
      day,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      byProvider: totals.byProvider,
      ...(totals.byCustomApiProvider.size > 0
        ? { byCustomApiProvider: totals.byCustomApiProvider }
        : {}),
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const hourly: HourlyTotals[] = [...hourlyAccumulator.values()]
    .map((totals) => ({
      day: totals.day,
      hourStart: totals.hourStart,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      byProvider: totals.byProvider,
      ...(totals.byCustomApiProvider.size > 0
        ? { byCustomApiProvider: totals.byCustomApiProvider }
        : {}),
    }))
    .sort((a, b) => a.hourStart.localeCompare(b.hourStart));

  return {
    costUsd,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    records,
    sessions,
    providers,
    customApiProviders,
    models,
    daily,
    hourly,
    costQuality: {
      providerReportedShare:
        costEligibleRecords === 0 ? 0 : providerReportedRecords / costEligibleRecords,
      unpricedShare: costEligibleRecords === 0 ? 0 : unpricedRecords / costEligibleRecords,
      modelPricedShare:
        costEligibleRecords === 0
          ? 0
          : (costEligibleRecords - providerReportedRecords - unpricedRecords) / costEligibleRecords,
      cacheSavingsUsd,
    },
    categoryCost: {
      ...categoryCost,
      unsplit: Math.max(
        0,
        costUsd -
          categoryCost.input -
          categoryCost.cacheRead -
          categoryCost.cacheWrite -
          categoryCost.output,
      ),
    },
    speedCost: {
      ...speedCost,
      standard: Math.max(0, costUsd - speedCost.fast - speedCost.ultrafast),
    },
    duplicateSources: duplicates,
    contributingEnvironments,
    contractMismatches,
  };
}

const CUSTOM_API_SERIES_FALLBACK_COLORS = [
  "#2563eb",
  "#7c3aed",
  "#059669",
  "#d97706",
  "#e11d48",
  "#0891b2",
  "#4f46e5",
  "#c026d3",
  "#ca8a04",
  "#db2777",
] as const;

function normalizeSeriesColorKey(color: string): string {
  return color.trim().toLowerCase();
}

export function resolveCustomApiSeriesColors(input: {
  readonly customApiProviders: readonly Pick<CustomApiProviderTotals, "providerInstanceId">[];
  readonly usedColors?: Iterable<string> | undefined;
  readonly accentColors?: ReadonlyMap<ProviderInstanceId, string> | undefined;
}): ReadonlyMap<ProviderInstanceId, string> {
  const taken = new Set<string>();
  if (input.usedColors !== undefined) {
    for (const color of input.usedColors) {
      const normalized = normalizeSeriesColorKey(color);
      if (normalized.length > 0) taken.add(normalized);
    }
  }
  const resolved = new Map<ProviderInstanceId, string>();
  const remaining: ProviderInstanceId[] = [];
  for (const entry of input.customApiProviders) {
    const accent = input.accentColors?.get(entry.providerInstanceId)?.trim();
    const accentKey = accent ? normalizeSeriesColorKey(accent) : undefined;
    if (accent && accentKey && !taken.has(accentKey)) {
      taken.add(accentKey);
      resolved.set(entry.providerInstanceId, accent);
    } else {
      remaining.push(entry.providerInstanceId);
    }
  }
  let fallbackIndex = 0;
  for (const instanceId of remaining) {
    let chosen: string | undefined;
    for (let offset = 0; offset < CUSTOM_API_SERIES_FALLBACK_COLORS.length; offset += 1) {
      const candidate =
        CUSTOM_API_SERIES_FALLBACK_COLORS[
          (fallbackIndex + offset) % CUSTOM_API_SERIES_FALLBACK_COLORS.length
        ]!;
      const candidateKey = normalizeSeriesColorKey(candidate);
      if (!taken.has(candidateKey)) {
        chosen = candidate;
        taken.add(candidateKey);
        fallbackIndex = (fallbackIndex + offset + 1) % CUSTOM_API_SERIES_FALLBACK_COLORS.length;
        break;
      }
    }
    if (chosen === undefined) {
      chosen =
        CUSTOM_API_SERIES_FALLBACK_COLORS[
          fallbackIndex % CUSTOM_API_SERIES_FALLBACK_COLORS.length
        ]!;
      fallbackIndex = (fallbackIndex + 1) % CUSTOM_API_SERIES_FALLBACK_COLORS.length;
    }
    resolved.set(instanceId, chosen);
  }
  return resolved;
}
