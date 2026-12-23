import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as ProviderSwitch from "./ProviderSwitchService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const driver = ProviderDriverKind.make("codex");
const currentInstanceId = ProviderInstanceId.make("codex_primary");
const currentSessionId = ProviderSessionId.make("session_primary");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const capabilitiesWithoutModelSwitch = {
  ...CodexProviderCapabilities,
  sessions: {
    ...CodexProviderCapabilities.sessions,
    supportsModelSwitchInSession: false,
  },
};

function projection(): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: ThreadId.make("thread_switch_service"),
      modelSelection: { instanceId: currentInstanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: "/repo",
    },
    providerSessions: [
      {
        id: currentSessionId,
        providerInstanceId: currentInstanceId,
        status: "ready",
        cwd: "/repo",
        capabilities: capabilitiesWithoutModelSwitch,
        updatedAt: now,
      },
    ],
    providerThreads: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

function deadSessionRecord(
  id: string,
  status: "stopped" | "error",
  updatedAt: DateTime.Utc = DateTime.add(now, { seconds: 1 }),
) {
  return {
    ...projection().providerSessions[0]!,
    id: ProviderSessionId.make(id),
    status,
    updatedAt,
  };
}

type PlanSelectionTransition =
  ProviderAdapter.ProviderAdapter["Service"]["planSelectionTransition"];

const makeAdapter = (
  instanceId: ProviderInstanceId,
  planSelectionTransition: PlanSelectionTransition = () =>
    Effect.succeed({ type: "restart_session" }),
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(capabilitiesWithoutModelSwitch),
  planSelectionTransition,
  openSession: () => Effect.die("ProviderSwitchService tests do not open sessions."),
});

function layerTest(
  metadata: Readonly<Record<string, { continuationKey: string; isCustomApi?: boolean }>>,
  planSelectionTransition?: PlanSelectionTransition,
) {
  const adapters = Object.keys(metadata).map((id) =>
    makeAdapter(ProviderInstanceId.make(id), planSelectionTransition),
  );
  const continuationKeys = Object.fromEntries(
    Object.entries(metadata).map(([id, value]) => [id, value.continuationKey]),
  );
  const customApiInstances = new Set(
    Object.entries(metadata)
      .filter(([, value]) => value.isCustomApi)
      .map(([id]) => id),
  );
  return ProviderSwitch.layer.pipe(
    Layer.provide(
      ProviderAdapterRegistry.layerFromAdapters(adapters, {
        continuationKeys,
        ...(customApiInstances.size > 0 ? { customApiInstances } : {}),
      }),
    ),
  );
}

it.effect("releases the newest live session, not the newest record overall", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const thread = projection();
    const newerLiveSessionId = ProviderSessionId.make("session_newer_live");
    const result = yield* service.plan({
      projection: {
        ...thread,
        providerSessions: [
          ...thread.providerSessions,
          {
            ...thread.providerSessions[0]!,
            id: newerLiveSessionId,
            updatedAt: DateTime.add(now, { seconds: 1 }),
          },
          deadSessionRecord("dead_session", "stopped", DateTime.add(now, { seconds: 2 })),
        ],
      },
      targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
    });
    assert.equal(result.transition.type, "restart_and_resume");
    assert.deepEqual(result.releaseProviderSessionIds, [newerLiveSessionId]);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }),
    ),
  ),
);

function deadNativeThreadProjection(
  status: "stopped" | "error",
  capabilities = capabilitiesWithoutModelSwitch,
): OrchestrationV2ThreadProjection {
  const thread = projection();
  return {
    ...thread,
    thread: {
      ...thread.thread,
      activeProviderThreadId: ProviderThreadId.make("provider-thread:native"),
    },
    providerSessions: [{ ...deadSessionRecord("dead_session", status), capabilities }],
    providerThreads: [
      {
        id: ProviderThreadId.make("provider-thread:native"),
        driver,
        providerInstanceId: currentInstanceId,
        providerSessionId: ProviderSessionId.make("dead_session"),
        appThreadId: thread.thread.id,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:abc",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  } as OrchestrationV2ThreadProjection;
}

it.effect("rejects a model change the dead record never negotiated support for", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const result = yield* service
      .plan({
        projection: deadNativeThreadProjection("stopped"),
        targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
      })
      .pipe(Effect.flip);
    assert.instanceOf(result, ProviderSwitch.ProviderSwitchPlanError);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, (input) =>
        Effect.succeed(acpSelectionTransition(input)),
      ),
    ),
  ),
);

it.effect(
  "applies a next-turn selection change when a shared session's cwd is another thread's",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const thread = projection();
      const result = yield* service.plan({
        projection: {
          ...thread,
          providerSessions: [{ ...thread.providerSessions[0]!, cwd: "/other-thread-worktree" }],
        },
        targetModelSelection: {
          instanceId: currentInstanceId,
          model: "gpt-5.1-codex",
          options: [{ id: "fastMode", value: true }],
        },
      });
      assert.equal(result.transition.type, "switch_model_in_session");
      assert.deepEqual(result.releaseProviderSessionIds, []);
    }).pipe(
      Effect.provide(
        layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, () =>
          Effect.succeed({ type: "apply_on_next_turn" }),
        ),
      ),
    ),
);

it.effect(
  "rejects switching a started thread between an OAuth account and a custom API provider",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const customApiId = ProviderInstanceId.make("codex_custom_api");
      const thread = projection();

      const oauthToCustom = yield* service
        .plan({
          projection: thread,
          targetModelSelection: { instanceId: customApiId, model: "gpt-5.2-codex" },
        })
        .pipe(Effect.flip);
      assert.instanceOf(oauthToCustom, ProviderSwitch.ProviderSwitchPlanError);
      assert.include(String(oauthToCustom.cause), "custom API");

      const customToOauth = yield* service
        .plan({
          projection: {
            ...thread,
            thread: {
              ...thread.thread,
              modelSelection: { instanceId: customApiId, model: "gpt-5.2-codex" },
            },
            providerSessions: [
              {
                ...thread.providerSessions[0]!,
                providerInstanceId: customApiId,
              },
            ],
          },
          targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.1-codex" },
        })
        .pipe(Effect.flip);
      assert.instanceOf(customToOauth, ProviderSwitch.ProviderSwitchPlanError);
      assert.include(String(customToOauth.cause), "custom API");
    }).pipe(
      Effect.provide(
        layerTest({
          [currentInstanceId]: { continuationKey: "codex:account:primary" },
          codex_custom_api: { continuationKey: "codex:custom-api:custom", isCustomApi: true },
        }),
      ),
    ),
);

// A key its password manager has not unlocked yet takes the account out of the live registry.
it.effect("keeps a started thread on its custom API while that account cannot run", () => {
  const customApiId = ProviderInstanceId.make("codex_custom_api");
  const planLeaving = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const thread = projection();
    return yield* service.plan({
      projection: {
        ...thread,
        thread: { ...thread.thread, modelSelection: { instanceId, model: "gateway-model" } },
        providerSessions: [{ ...thread.providerSessions[0]!, providerInstanceId: instanceId }],
      },
      targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.1-codex" },
    });
  });
  return Effect.gen(function* () {
    const refused = yield* planLeaving(customApiId).pipe(Effect.flip);
    assert.include(String(refused.cause), "custom API");

    const removed = yield* planLeaving(ProviderInstanceId.make("codex_removed"));
    assert.equal(removed.transition.type, "create_with_handoff");
  }).pipe(
    Effect.provide(
      ProviderSwitch.layer.pipe(
        Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
        Layer.provide(ModelManifest.layerTest),
        Layer.provide(
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(
                instanceId === currentInstanceId
                  ? ({
                      instanceId,
                      driverKind: driver,
                      continuationIdentity: { driverKind: driver, continuationKey: "codex:oauth" },
                      enabled: true,
                      orchestrationAdapter: makeAdapter(instanceId),
                    } as ProviderInstance)
                  : undefined,
              ),
            listInstances: Effect.succeed([]),
            listUnavailable: Effect.succeed([
              {
                instanceId: customApiId,
                auth: { status: "unknown", type: "customApi" },
              } as ServerProvider,
            ]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          }),
        ),
      ),
    ),
  );
});

it.effect("allows an unstarted thread to switch between OAuth and custom API providers", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const customApiId = ProviderInstanceId.make("codex_custom_api");
    const thread = projection();
    const result = yield* service.plan({
      projection: {
        ...thread,
        providerSessions: [],
        providerThreads: [],
      },
      targetModelSelection: { instanceId: customApiId, model: "gpt-5.2-codex" },
    });
    assert.equal(result.transition.type, "create_with_handoff");
  }).pipe(
    Effect.provide(
      layerTest({
        [currentInstanceId]: { continuationKey: "codex:account:primary" },
        codex_custom_api: { continuationKey: "codex:custom-api:custom", isCustomApi: true },
      }),
    ),
  ),
);
