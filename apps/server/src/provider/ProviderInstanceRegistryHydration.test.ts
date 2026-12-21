import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { ServerSettingsService } from "../serverSettings.ts";
import { managedProviderInstanceDirName } from "./Drivers/ClaudeHomeLayout.ts";
import {
  cleanupRemovedManagedProviderInstance,
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect(
    "removes managed account folders for explicitly deleted custom instances without touching default, external, or case-variant sibling folders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-provider-cleanup-" });
        const externalDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-user-claude-" });
        const customClaudeId = ProviderInstanceId.make("claudeAgent_personal");
        const managedClaudeDir = path.join(
          stateDir,
          "providers",
          "claude",
          "accounts",
          managedProviderInstanceDirName(customClaudeId),
        );
        const defaultClaudeId = ProviderInstanceId.make("claudeAgent");
        const defaultManagedDir = path.join(
          stateDir,
          "providers",
          "claude",
          "accounts",
          managedProviderInstanceDirName(defaultClaudeId),
        );
        const codexUpperId = ProviderInstanceId.make("codex_Work");
        const codexLowerId = ProviderInstanceId.make("codex_work");
        const legacyRawCodexDir = path.join(stateDir, "providers", "codex", "codex_work");
        const upperManagedCodexDir = path.join(
          stateDir,
          "providers",
          "codex",
          "accounts",
          managedProviderInstanceDirName(codexUpperId),
        );

        yield* fs.makeDirectory(managedClaudeDir, { recursive: true });
        yield* fs.makeDirectory(defaultManagedDir, { recursive: true });
        yield* fs.makeDirectory(legacyRawCodexDir, { recursive: true });
        yield* fs.makeDirectory(upperManagedCodexDir, { recursive: true });
        yield* fs.writeFileString(path.join(externalDir, "keep.txt"), "keep");

        yield* cleanupRemovedManagedProviderInstance({
          stateDir,
          instanceId: customClaudeId,
          previousInstance: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { homePath: externalDir, isolationMode: "shared" },
          },
          survivingInstances: {},
        });
        yield* cleanupRemovedManagedProviderInstance({
          stateDir,
          instanceId: defaultClaudeId,
          previousInstance: { driver: ProviderDriverKind.make("claudeAgent") },
          survivingInstances: {},
        });
        // Removing codex_Work while codex_work survives must not delete the case-variant legacy folder.
        yield* cleanupRemovedManagedProviderInstance({
          stateDir,
          instanceId: codexUpperId,
          previousInstance: {
            driver: ProviderDriverKind.make("codex"),
            config: { setupMode: "managed" },
          },
          survivingInstances: {
            [codexLowerId]: {
              driver: ProviderDriverKind.make("codex"),
              config: { setupMode: "managed" },
            },
          },
        });

        expect(yield* fs.exists(managedClaudeDir)).toBe(false);
        expect(yield* fs.exists(defaultManagedDir)).toBe(true);
        expect(yield* fs.exists(path.join(externalDir, "keep.txt"))).toBe(true);
        expect(yield* fs.exists(upperManagedCodexDir)).toBe(false);
        expect(yield* fs.exists(legacyRawCodexDir)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "does not traverse symlinked Codex shadow/skills into the primary home during cleanup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3code-codex-symlink-cleanup-" })
          .pipe(Effect.flatMap((dir) => fs.realPath(dir)));
        const stateDir = path.join(root, "state");
        const primarySkillsDir = path.join(root, "primary-codex", "skills");
        const skillTargetDir = path.join(root, "external-skill");
        const primarySkillLink = path.join(primarySkillsDir, "my-skill");
        const codexPersonalId = ProviderInstanceId.make("codex_personal");
        const shadowDir = path.join(
          stateDir,
          "providers",
          "codex",
          "accounts",
          managedProviderInstanceDirName(codexPersonalId),
          "shadow",
        );

        yield* fs.makeDirectory(primarySkillsDir, { recursive: true });
        yield* fs.makeDirectory(skillTargetDir, { recursive: true });
        yield* fs.writeFileString(path.join(skillTargetDir, "SKILL.md"), "skill");
        yield* fs.symlink(skillTargetDir, primarySkillLink);
        yield* fs.makeDirectory(shadowDir, { recursive: true });
        yield* fs.symlink(primarySkillsDir, path.join(shadowDir, "skills"));

        yield* cleanupRemovedManagedProviderInstance({
          stateDir,
          instanceId: codexPersonalId,
          previousInstance: {
            driver: ProviderDriverKind.make("codex"),
            config: { isolationMode: "shared" },
          },
          survivingInstances: {},
        });

        expect(yield* fs.exists(shadowDir)).toBe(false);
        expect(yield* fs.exists(primarySkillLink)).toBe(true);
        expect(yield* fs.readLink(primarySkillLink)).toBe(skillTargetDir);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "does not delete managed account folders when settings watcher observes a settings fallback without instances",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-watcher-safe-" });
        const personalId = ProviderInstanceId.make("claudeAgent_personal");
        const managedClaudeDir = path.join(
          stateDir,
          "providers",
          "claude",
          "accounts",
          managedProviderInstanceDirName(personalId),
        );
        yield* fs.makeDirectory(managedClaudeDir, { recursive: true });
        yield* fs.writeFileString(path.join(managedClaudeDir, "keep.json"), "{}");

        const settings = yield* ServerSettingsService;
        const seeded = yield* settings.updateProviderInstance({
          operation: "create",
          instanceId: personalId,
          instance: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { isolationMode: "shared" },
          },
        });
        const { change } = yield* watch(seeded);
        // Simulate a settings reload/fallback where providerInstances disappears from the snapshot.
        yield* change({ ...seeded, providerInstances: {} });

        expect(yield* fs.exists(path.join(managedClaudeDir, "keep.json"))).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(ServerSettingsService.layerTest(), NodeServices.layer)),
      ),
  );
});
