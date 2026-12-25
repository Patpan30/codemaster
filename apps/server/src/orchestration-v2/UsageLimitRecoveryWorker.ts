import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { resolveHealthySiblingAccounts } from "@t3tools/shared/usageLimits";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

export const LIMIT_FAILOVER_MESSAGE_PREFIX = "limit-failover:";
const MAX_CACHED_FAILOVER_ENTRIES = 500;

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

function failoverProviderSignature(providers: ReadonlyArray<ServerProvider>): string {
  return providers
    .map((provider) => {
      const windows = (provider.usageLimits?.windows ?? [])
        .map((window) => `${window.id}:${window.usedPercent ?? ""}:${window.resetsAt ?? ""}`)
        .join(",");
      return `${provider.instanceId}|${provider.enabled}|${provider.installed}|${provider.status}|${provider.auth.status}|${provider.auth.type ?? ""}|${provider.auth.endpoint ?? ""}|${windows}`;
    })
    .join(";");
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHED_FAILOVER_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const due = DueHint.make();
  const completedFailoverRuns = new Map<string, true>();
  const noSiblingCheckedVersion = new Map<string, number>();

  const initialSettings = yield* settings.getSettings;
  let autoContinueEnabled = initialSettings.accountFailoverMode === "auto_continue";
  let autoContinueEnabledSince: DateTime.Utc | null = autoContinueEnabled
    ? yield* DateTime.now
    : null;
  let providerVersion = 0;
  let lastProviderSignature = Option.isSome(providerRegistry)
    ? failoverProviderSignature(yield* providerRegistry.value.getProviders)
    : "";

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, (nextSettings) =>
      Effect.gen(function* () {
        const nextAutoContinue = nextSettings.accountFailoverMode === "auto_continue";
        if (nextAutoContinue && !autoContinueEnabled) {
          autoContinueEnabledSince = yield* DateTime.now;
          noSiblingCheckedVersion.clear();
        } else if (!nextAutoContinue) {
          autoContinueEnabledSince = null;
          noSiblingCheckedVersion.clear();
        }
        autoContinueEnabled = nextAutoContinue;
        yield* due.invalidate;
      }),
    ),
  );
  if (Option.isSome(providerRegistry)) {
    yield* forkParked(
      Stream.runForEach(providerRegistry.value.streamChanges, (providers) => {
        if (!autoContinueEnabled) return Effect.void;
        const signature = failoverProviderSignature(providers);
        if (signature === lastProviderSignature) return Effect.void;
        lastProviderSignature = signature;
        providerVersion += 1;
        return due.invalidate;
      }),
    );
  }
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    let acted = false;
    const failoverHandledThreadIds = new Set<string>();

    const isAutoContinue = preferences.accountFailoverMode === "auto_continue";
    if (isAutoContinue && autoContinueEnabledSince === null) {
      autoContinueEnabledSince = now;
    } else if (!isAutoContinue) {
      autoContinueEnabledSince = null;
    }
    autoContinueEnabled = isAutoContinue;

    if (isAutoContinue && autoContinueEnabledSince !== null && Option.isSome(providerRegistry)) {
      const [eligibleLimited, providers] = yield* Effect.all([
        projections.getLimitRecoveryCandidates({
          autoFailoverSince: autoContinueEnabledSince,
          now,
          autoResume: false,
          snooze: false,
        }),
        providerRegistry.value.getProviders,
      ]);
      const currentSignature = failoverProviderSignature(providers);
      if (currentSignature !== lastProviderSignature) {
        lastProviderSignature = currentSignature;
        providerVersion += 1;
      }
      for (const candidate of eligibleLimited) {
        if (!candidate.latestRunId) continue;
        const attemptKey = `${candidate.id}:${candidate.latestRunId}`;
        if (completedFailoverRuns.has(attemptKey)) continue;
        if (noSiblingCheckedVersion.get(attemptKey) === providerVersion) continue;

        const [fullThread, runRecords] = yield* Effect.all([
          projections.findThread(candidate.id),
          projections.getThreadRecords(candidate.id, ["runs"], {
            runIds: [candidate.latestRunId],
          }),
        ]);
        const latestRun = runRecords.runs[0];
        if (
          !fullThread ||
          !latestRun ||
          latestRun.providerInstanceId !== fullThread.providerInstanceId
        )
          continue;
        // Bound automatic account failover to at most one hop per user turn so exhausted pools cannot loop.
        if (
          latestRun.manualContinuationOfRunId !== undefined ||
          String(latestRun.userMessageId).startsWith(LIMIT_FAILOVER_MESSAGE_PREFIX)
        ) {
          rememberBounded(completedFailoverRuns, attemptKey, true);
          continue;
        }

        const nextAccount = resolveHealthySiblingAccounts({
          providers,
          currentSelection: latestRun.modelSelection,
          settings: preferences,
          projectId: fullThread.projectId,
          now: nowMs,
        })[0];
        if (!nextAccount) {
          rememberBounded(noSiblingCheckedVersion, attemptKey, providerVersion);
          continue;
        }

        const identity = `${candidate.id}:${candidate.latestRunId}:${nextAccount.selection.instanceId}`;
        const switched = yield* orchestrator
          .autoFailoverLimitRecovery({
            commandId: CommandId.make(`limit-failover:${identity}`),
            messageId: MessageId.make(`${LIMIT_FAILOVER_MESSAGE_PREFIX}${identity}`),
            threadId: candidate.id,
            sourceRunId: candidate.latestRunId,
            expectedProviderInstanceId: candidate.providerInstanceId,
            modelSelection: nextAccount.selection,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-recovery.failover-failed", {
                threadId: candidate.id,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (switched) {
          rememberBounded(completedFailoverRuns, attemptKey, true);
          failoverHandledThreadIds.add(candidate.id);
          acted = true;
        }
      }
    }

    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    for (const thread of candidates) {
      if (failoverHandledThreadIds.has(thread.id)) continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
