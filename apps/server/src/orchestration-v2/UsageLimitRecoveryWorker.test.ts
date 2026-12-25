import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

it.effect(
  "auto_continue switches a usage-limited thread to a healthy sibling account once and stops after one hop",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-08-01T10:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const startAt = DateTime.makeUnsafe(startMs);
      const resetIso = DateTime.formatIso(DateTime.makeUnsafe(startMs + 3_600_000));
      const workId = ProviderInstanceId.make("claudeAgent");
      const personalId = ProviderInstanceId.make("claudeAgent_personal");
      const thirdId = ProviderInstanceId.make("claudeAgent_third");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const settings = {
        accountFailoverMode: "auto_continue" as const,
        autoResumeLimitedThreads: false,
        snoozeLimitedThreads: false,
        providerInstances: {
          [personalId]: { driver: claudeDriver, enabled: true },
          [thirdId]: { driver: claudeDriver, enabled: true },
        },
      };
      const stubAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapter["Service"] =>
        ({
          instanceId,
          driver: claudeDriver,
          getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ kind: "preserve_session" } as never),
        }) as unknown as ProviderAdapter.ProviderAdapter["Service"];
      const makeSnapshot = (
        instanceId: ProviderInstanceId,
        email: string,
        usedPercent: number,
      ) => ({
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready" as const,
        auth: { status: "authenticated" as const, email, workspaceId: `ws-${instanceId}` },
        checkedAt: DateTime.formatIso(startAt),
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: DateTime.formatIso(startAt),
          windows: [
            {
              id: "five_hour",
              kind: "session" as const,
              label: "Session",
              usedPercent,
              resetsAt: resetIso,
            },
          ],
        },
      });
      let snapshots = [
        makeSnapshot(workId, "work@example.com", 100),
        makeSnapshot(personalId, "personal@example.com", 20),
      ];
      const providerRegistryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.suspend(() => Effect.succeed(snapshots)),
        streamChanges: Stream.empty,
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]);

      const databaseLayer = SqlitePersistence.layerMemory;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "usage-limit-failover-worker" },
        ProviderAdapterRegistry.layerFromAdapters([
          stubAdapter(workId),
          stubAdapter(personalId),
          stubAdapter(thirdId),
        ]),
        { databaseLayer, runEffectWorker: false, settings },
      );
      const workerDeps = Layer.mergeAll(
        baseRuntime,
        Scheduler.layer,
        ServerSettings.layerTest(settings),
        providerRegistryLayer,
      );

      const threadId = ThreadId.make("thread:auto-failover");
      const firstRunId = RunId.make("run:auto-failover-1");
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const thread = makeThread(threadId, startAt, {
          providerInstanceId: workId,
          modelSelection: { instanceId: workId, model: "claude-opus-4-6" },
        });
        const firstRun = makeRun(threadId, firstRunId, startAt, {
          providerInstanceId: workId,
          modelSelection: { instanceId: workId, model: "claude-opus-4-6" },
          status: "failed",
          completedAt: startAt,
        });
        yield* sink.write({
          events: [
            threadCreatedEvent("event:failover:thread", thread, startAt),
            runEvent("event:failover:run1", "run.created", firstRun, startAt),
            turnItemUpdatedEvent(
              "event:failover:error1",
              {
                id: TurnItemId.make("item:failover:error1"),
                threadId,
                runId: firstRunId,
                nodeId: firstRun.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: null,
                startedAt: startAt,
                completedAt: startAt,
                updatedAt: startAt,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Usage limit reached",
                  code: null,
                  retryable: null,
                  resetAt: resetIso,
                },
              },
              startAt,
            ),
          ],
        });

        yield* Layer.build(UsageLimitRecoveryWorker.layer);
        yield* TestClock.adjust("5 seconds");

        const switched = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(switched.thread.modelSelection.instanceId, personalId);
        assert.equal(switched.runs.length, 2);
        const secondRun = switched.runs[1]!;
        assert.isTrue(
          String(secondRun.userMessageId).startsWith(
            UsageLimitRecoveryWorker.LIMIT_FAILOVER_MESSAGE_PREFIX,
          ),
        );

        // Even if the second account immediately hits a usage limit and a third account has room,
        // the 1-hop bound refuses another automatic failover until the user sends a new message.
        snapshots = [
          makeSnapshot(workId, "work@example.com", 100),
          makeSnapshot(personalId, "personal@example.com", 100),
          makeSnapshot(thirdId, "third@example.com", 10),
        ];
        const secondFailedAt = DateTime.makeUnsafe(startMs + 10_000);
        yield* sink.write({
          events: [
            runEvent(
              "event:failover:run2-failed",
              "run.updated",
              { ...secondRun, status: "failed", completedAt: secondFailedAt },
              secondFailedAt,
            ),
            turnItemUpdatedEvent(
              "event:failover:error2",
              {
                id: TurnItemId.make("item:failover:error2"),
                threadId,
                runId: secondRun.id,
                nodeId: secondRun.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: null,
                startedAt: secondFailedAt,
                completedAt: secondFailedAt,
                updatedAt: secondFailedAt,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Usage limit reached",
                  code: null,
                  retryable: null,
                  resetAt: resetIso,
                },
              },
              secondFailedAt,
            ),
          ],
        });
        yield* TestClock.adjust("10 seconds");

        const afterSecondLimit = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterSecondLimit.runs.length, 2);
        assert.equal(afterSecondLimit.thread.modelSelection.instanceId, personalId);
        assert.equal(secondRun.manualContinuationOfRunId, firstRunId);
      }).pipe(Effect.provide(workerDeps));
    }),
);

it.effect(
  "auto_continue respects snoozed threads, user-disabled recovery, and runs completed before auto_continue was active",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-08-01T10:00:00.000Z");
      yield* TestClock.setTime(startMs);
      const startAt = DateTime.makeUnsafe(startMs);
      const earlierAt = DateTime.makeUnsafe(startMs - 60_000);
      const resetIso = DateTime.formatIso(DateTime.makeUnsafe(startMs + 3_600_000));
      const snoozeUntil = DateTime.makeUnsafe(startMs + 1_800_000);
      const workId = ProviderInstanceId.make("claudeAgent");
      const personalId = ProviderInstanceId.make("claudeAgent_personal");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const settings = {
        accountFailoverMode: "auto_continue" as const,
        autoResumeLimitedThreads: false,
        snoozeLimitedThreads: false,
        providerInstances: {
          [personalId]: { driver: claudeDriver, enabled: true },
        },
      };
      const stubAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapter["Service"] =>
        ({
          instanceId,
          driver: claudeDriver,
          getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ kind: "preserve_session" } as never),
        }) as unknown as ProviderAdapter.ProviderAdapter["Service"];
      const snapshots = [
        {
          instanceId: workId,
          driver: claudeDriver,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: { status: "authenticated" as const, email: "work@example.com", workspaceId: "w1" },
          checkedAt: DateTime.formatIso(startAt),
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: DateTime.formatIso(startAt),
            windows: [
              {
                id: "five_hour",
                kind: "session" as const,
                label: "Session",
                usedPercent: 100,
                resetsAt: resetIso,
              },
            ],
          },
        },
        {
          instanceId: personalId,
          driver: claudeDriver,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: {
            status: "authenticated" as const,
            email: "personal@example.com",
            workspaceId: "w2",
          },
          checkedAt: DateTime.formatIso(startAt),
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: DateTime.formatIso(startAt),
            windows: [
              {
                id: "five_hour",
                kind: "session" as const,
                label: "Session",
                usedPercent: 10,
                resetsAt: resetIso,
              },
            ],
          },
        },
      ];
      const providerRegistryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed(snapshots),
        streamChanges: Stream.empty,
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
      const databaseLayer = SqlitePersistence.layerMemory;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "usage-limit-failover-guards" },
        ProviderAdapterRegistry.layerFromAdapters([stubAdapter(workId), stubAdapter(personalId)]),
        { databaseLayer, runEffectWorker: false, settings },
      );
      const workerDeps = Layer.mergeAll(
        baseRuntime,
        Scheduler.layer,
        ServerSettings.layerTest(settings),
        providerRegistryLayer,
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const seedLimited = (
          id: string,
          runIdStr: string,
          completedAt: DateTime.Utc,
          threadOverrides: Partial<OrchestrationV2AppThread> = {},
        ) => {
          const threadId = ThreadId.make(id);
          const runId = RunId.make(runIdStr);
          const thread = makeThread(threadId, completedAt, {
            providerInstanceId: workId,
            modelSelection: { instanceId: workId, model: "claude-opus-4-6" },
            ...threadOverrides,
          });
          const run = makeRun(threadId, runId, completedAt, {
            providerInstanceId: workId,
            modelSelection: { instanceId: workId, model: "claude-opus-4-6" },
            status: "failed",
            completedAt,
          });
          return sink.write({
            events: [
              threadCreatedEvent(`event:${id}:thread`, thread, completedAt),
              runEvent(`event:${id}:run`, "run.created", run, completedAt),
              turnItemUpdatedEvent(
                `event:${id}:err`,
                {
                  id: TurnItemId.make(`item:${id}:err`),
                  threadId,
                  runId,
                  nodeId: run.rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "failed",
                  title: null,
                  startedAt: completedAt,
                  completedAt,
                  updatedAt: completedAt,
                  type: "error",
                  failure: {
                    class: "usage_limit",
                    message: "Usage limit reached",
                    code: null,
                    retryable: null,
                    resetAt: resetIso,
                  },
                },
                completedAt,
              ),
            ],
          });
        };

        yield* seedLimited("thread:snoozed", "run:snoozed", startAt, { snoozedUntil: snoozeUntil });
        yield* seedLimited("thread:disabled", "run:disabled", startAt, {
          limitRecovery: {
            runId: RunId.make("run:disabled"),
            resetAt: resetIso,
            autoResume: false,
            snooze: false,
          },
        });
        yield* seedLimited("thread:stale", "run:stale", earlierAt);

        yield* Layer.build(UsageLimitRecoveryWorker.layer);
        yield* TestClock.adjust("5 seconds");

        for (const id of ["thread:snoozed", "thread:disabled", "thread:stale"]) {
          const projection = yield* orchestrator.getThreadProjection(ThreadId.make(id));
          assert.equal(projection.runs.length, 1);
          assert.equal(projection.thread.modelSelection.instanceId, workId);
        }
      }).pipe(Effect.provide(workerDeps));
    }),
);

it.effect("auto_continue never fails over an OAuth thread onto a custom API provider", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-08-01T10:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const resetIso = DateTime.formatIso(DateTime.makeUnsafe(startMs + 3_600_000));
    const oauthId = ProviderInstanceId.make("claudeAgent");
    const customApiId = ProviderInstanceId.make("claudeAgent_openrouter");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const settings = {
      accountFailoverMode: "auto_continue" as const,
      autoResumeLimitedThreads: false,
      snoozeLimitedThreads: false,
      providerInstances: {
        [customApiId]: {
          driver: claudeDriver,
          enabled: true,
          displayName: "OpenRouter",
          config: { customApiEnabled: true, customApiBaseUrl: "https://openrouter.ai/api" },
        },
      },
    };
    const stubAdapter = (
      instanceId: ProviderInstanceId,
    ): ProviderAdapter.ProviderAdapter["Service"] =>
      ({
        instanceId,
        driver: claudeDriver,
        getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ kind: "preserve_session" } as never),
      }) as unknown as ProviderAdapter.ProviderAdapter["Service"];
    const snapshots = [
      {
        instanceId: oauthId,
        driver: claudeDriver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready" as const,
        auth: {
          status: "authenticated" as const,
          type: "claudeai",
          email: "work@example.com",
          workspaceId: "w1",
        },
        checkedAt: DateTime.formatIso(startAt),
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: DateTime.formatIso(startAt),
          windows: [
            {
              id: "five_hour",
              kind: "session" as const,
              label: "Session",
              usedPercent: 100,
              resetsAt: resetIso,
            },
          ],
        },
      },
      {
        instanceId: customApiId,
        driver: claudeDriver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready" as const,
        auth: {
          status: "authenticated" as const,
          type: "customApi",
          label: "Custom API",
          endpoint: "https://openrouter.ai",
        },
        checkedAt: DateTime.formatIso(startAt),
        models: [{ slug: "claude-opus-4-6", name: "claude-opus-4-6" }],
        slashCommands: [],
        skills: [],
      },
    ];
    const providerRegistryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed(snapshots),
      streamChanges: Stream.empty,
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-failover-no-custom-api" },
      ProviderAdapterRegistry.layerFromAdapters([stubAdapter(oauthId), stubAdapter(customApiId)], {
        customApiInstances: new Set([customApiId]),
      }),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const workerDeps = Layer.mergeAll(
      baseRuntime,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
      providerRegistryLayer,
    );

    const threadId = ThreadId.make("thread:no-custom-api-failover");
    const runId = RunId.make("run:no-custom-api-failover-1");
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const thread = makeThread(threadId, startAt, {
        providerInstanceId: oauthId,
        modelSelection: { instanceId: oauthId, model: "claude-opus-4-6" },
      });
      const run = makeRun(threadId, runId, startAt, {
        providerInstanceId: oauthId,
        modelSelection: { instanceId: oauthId, model: "claude-opus-4-6" },
        status: "failed",
        completedAt: startAt,
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:no-custom:thread", thread, startAt),
          runEvent("event:no-custom:run", "run.created", run, startAt),
          turnItemUpdatedEvent(
            "event:no-custom:err",
            {
              id: TurnItemId.make("item:no-custom:err"),
              threadId,
              runId,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: null,
              startedAt: startAt,
              completedAt: startAt,
              updatedAt: startAt,
              type: "error",
              failure: {
                class: "usage_limit",
                message: "Usage limit reached",
                code: null,
                retryable: null,
                resetAt: resetIso,
              },
            },
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);
      yield* TestClock.adjust("5 seconds");

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.length, 1);
      assert.equal(after.thread.modelSelection.instanceId, oauthId);
      for (const instanceId of [customApiId, oauthId]) {
        const result = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`failover:stale-banner:${instanceId}`),
            messageId: MessageId.make(`failover:stale-banner:${instanceId}`),
            threadId,
            accountFailover: true,
            manualContinuationOfRunId: runId,
            modelSelection: { instanceId, model: "claude-opus-4-6" },
            text: "Continue",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
      }
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs.length, 1);
    }).pipe(Effect.provide(workerDeps));
  }),
);
