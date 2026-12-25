import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ClaudeShadowHomePrivateEntrySymlinkError,
  managedProviderInstanceDirName,
  materializeClaudeHomeLayout,
  resolveInstanceClaudeHomeLayout,
} from "./ClaudeHomeLayout.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const writeTextFile = Effect.fn("ClaudeHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("ClaudeHomeLayout", (it) => {
  it.effect("separates case-variant instance directory names on case-insensitive filesystems", () =>
    Effect.sync(() => {
      const lower = managedProviderInstanceDirName(ProviderInstanceId.make("claudeAgent_work"));
      const upper = managedProviderInstanceDirName(ProviderInstanceId.make("claudeAgent_Work"));
      expect(lower).not.toBe(upper);
      expect(lower.toLowerCase()).not.toBe(upper.toLowerCase());
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "shares user skills, config, and projects while keeping account credentials and synced org folders private",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3code-claude-layout-" })
          .pipe(Effect.flatMap((dir) => fileSystem.realPath(dir)));
        const fakeHome = path.join(root, "home");
        const stateDir = path.join(root, "state");
        const primaryClaudeDir = path.join(fakeHome, ".claude");

        yield* writeTextFile(path.join(primaryClaudeDir, "CLAUDE.md"), "# User instructions\n");
        yield* writeTextFile(
          path.join(primaryClaudeDir, "settings.json"),
          '{"alwaysThinkingEnabled":true}\n',
        );
        yield* writeTextFile(
          path.join(primaryClaudeDir, ".credentials.json"),
          '{"claudeAiOauth":{"accessToken":"primary-secret"}}\n',
        );
        yield* writeTextFile(
          path.join(primaryClaudeDir, ".claude.json"),
          '{"oauthAccount":{"organizationUuid":"org-primary"}}\n',
        );
        yield* writeTextFile(
          path.join(primaryClaudeDir, "skills", "local-skill", "SKILL.md"),
          "local\n",
        );
        yield* writeTextFile(
          path.join(primaryClaudeDir, "skills", "synced", "org_acct", "SKILL.md"),
          "org-secret\n",
        );
        yield* writeTextFile(
          path.join(primaryClaudeDir, "plugins", "installed_plugins.json"),
          '{"plugins":{}}\n',
        );
        yield* writeTextFile(
          path.join(primaryClaudeDir, "plugins", "synced", "org_acct", "manifest.json"),
          '{"plugins":[]}\n',
        );
        yield* writeTextFile(
          path.join(primaryClaudeDir, "projects", "repo", "session-1.jsonl"),
          "{}\n",
        );

        const withHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));

        const primaryLayout = yield* withHome(
          resolveInstanceClaudeHomeLayout({
            config: decodeClaudeSettings({}),
            stateDir,
            instanceId: ProviderInstanceId.make("claudeAgent"),
          }),
        );
        const personalLayout = yield* withHome(
          resolveInstanceClaudeHomeLayout({
            config: decodeClaudeSettings({ isolationMode: "shared" }),
            stateDir,
            instanceId: ProviderInstanceId.make("claudeAgent_personal"),
          }),
        );

        expect(personalLayout.mode).toBe("authOverlay");
        expect(personalLayout.continuationKey).toBe(primaryLayout.continuationKey);
        expect(personalLayout.credentialKey).not.toBe(primaryLayout.credentialKey);

        yield* materializeClaudeHomeLayout(personalLayout);
        const shadowDir = personalLayout.effectiveHomePath!;

        expect(yield* fileSystem.exists(path.join(shadowDir, ".credentials.json"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(shadowDir, ".claude.json"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(shadowDir, "skills", "synced"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(shadowDir, "plugins", "synced"))).toBe(false);

        expect(yield* fileSystem.readFileString(path.join(shadowDir, "CLAUDE.md"))).toBe(
          "# User instructions\n",
        );
        expect(
          yield* fileSystem.readFileString(
            path.join(shadowDir, "skills", "local-skill", "SKILL.md"),
          ),
        ).toBe("local\n");
        expect(
          yield* fileSystem.readFileString(
            path.join(shadowDir, "plugins", "installed_plugins.json"),
          ),
        ).toBe('{"plugins":{}}\n');
        expect(
          yield* fileSystem.exists(path.join(shadowDir, "projects", "repo", "session-1.jsonl")),
        ).toBe(true);

        // The CLI saves this file by renaming a new one over it, which replaces the link.
        const marketplaces = path.join("plugins", "known_marketplaces.json");
        yield* writeTextFile(path.join(primaryClaudeDir, marketplaces), "{}\n");
        yield* materializeClaudeHomeLayout(personalLayout);
        yield* fileSystem.remove(path.join(shadowDir, marketplaces));
        yield* writeTextFile(path.join(shadowDir, marketplaces), '{"refreshed":{}}\n');
        yield* materializeClaudeHomeLayout(personalLayout);
        expect(yield* fileSystem.readFileString(path.join(shadowDir, marketplaces))).toBe(
          '{"refreshed":{}}\n',
        );

        const installed = path.join(shadowDir, "plugins", "installed_plugins.json");
        yield* fileSystem.remove(installed);
        yield* materializeClaudeHomeLayout(personalLayout).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            symlink: (target, link) =>
              link === installed
                ? fileSystem
                    .writeFileString(link, '{"local":true}\n')
                    .pipe(Effect.andThen(fileSystem.symlink(target, link)))
                : fileSystem.symlink(target, link),
          }),
        );
        expect(yield* fileSystem.readFileString(installed)).toBe('{"local":true}\n');
        if (!(yield* HostProcess.isWindows)) {
          yield* fileSystem.remove(installed);
          yield* fileSystem.makeDirectory(installed);
          const conflict = yield* materializeClaudeHomeLayout(personalLayout).pipe(Effect.flip);
          expect(conflict._tag).toBe("ClaudeShadowHomeEntryConflictError");
          yield* fileSystem.remove(installed, { recursive: true });
        }

        // Rejects a symlinked private credential file so two accounts can never silently share tokens.
        yield* fileSystem.symlink(
          path.join(primaryClaudeDir, ".credentials.json"),
          path.join(shadowDir, ".credentials.json"),
        );
        const exit = yield* materializeClaudeHomeLayout(personalLayout).pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(String(exit.cause)).toContain(ClaudeShadowHomePrivateEntrySymlinkError.name);
        }
      }),
  );

  it.effect(
    "provisions an isolated Claude directory with its own continuation and credential keys",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3code-claude-isolated-" })
          .pipe(Effect.flatMap((dir) => fileSystem.realPath(dir)));
        const fakeHome = path.join(root, "home");
        const stateDir = path.join(root, "state");
        yield* writeTextFile(path.join(fakeHome, ".claude", "CLAUDE.md"), "# Primary\n");

        const withHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));

        const primaryLayout = yield* withHome(
          resolveInstanceClaudeHomeLayout({
            config: decodeClaudeSettings({}),
            stateDir,
            instanceId: ProviderInstanceId.make("claudeAgent"),
          }),
        );
        const isolatedLayout = yield* withHome(
          resolveInstanceClaudeHomeLayout({
            config: decodeClaudeSettings({ isolationMode: "isolated" }),
            stateDir,
            instanceId: ProviderInstanceId.make("claudeAgent_clean"),
          }),
        );

        yield* materializeClaudeHomeLayout(isolatedLayout);

        expect(isolatedLayout.mode).toBe("direct");
        expect(isolatedLayout.effectiveHomePath).toContain(
          path.join(stateDir, "providers", "claude", "accounts"),
        );
        expect(isolatedLayout.continuationKey).not.toBe(primaryLayout.continuationKey);
        expect(isolatedLayout.credentialKey).not.toBe(primaryLayout.credentialKey);
        expect(yield* fileSystem.exists(isolatedLayout.effectiveHomePath!)).toBe(true);
        expect(
          yield* fileSystem.exists(path.join(isolatedLayout.effectiveHomePath!, "CLAUDE.md")),
        ).toBe(false);

        if (symlinksSupported) {
          yield* writeTextFile(path.join(fakeHome, ".claude", ".credentials.json"), "{}\n");
          yield* fileSystem.symlink(
            path.join(fakeHome, ".claude", ".credentials.json"),
            path.join(isolatedLayout.effectiveHomePath!, ".credentials.json"),
          );
          const exit = yield* materializeClaudeHomeLayout(isolatedLayout).pipe(Effect.exit);
          expect(exit._tag).toBe("Failure");
          if (exit._tag === "Failure") {
            expect(String(exit.cause)).toContain(ClaudeShadowHomePrivateEntrySymlinkError.name);
          }
        }
      }),
  );

  it.effect("expands ~ in instance CLAUDE_CONFIG_DIR environment variables consistently", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3code-claude-tilde-env-" })
        .pipe(Effect.flatMap((dir) => fileSystem.realPath(dir)));
      const fakeHome = path.join(root, "home");
      const layout = yield* resolveInstanceClaudeHomeLayout({
        config: decodeClaudeSettings({ isolationMode: "shared" }),
        stateDir: path.join(root, "state"),
        instanceId: ProviderInstanceId.make("claudeAgent_custom"),
        instanceEnvironment: [{ name: "CLAUDE_CONFIG_DIR", value: "~/.claude-custom" }],
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));

      expect(layout.mode).toBe("direct");
      expect(layout.isManagedDirectory).toBe(false);
      expect(layout.sharedHomePath).toBe(path.resolve(path.join(fakeHome, ".claude-custom")));
      expect(layout.credentialHomePath).toBe(path.resolve(path.join(fakeHome, ".claude-custom")));
    }),
  );
});
