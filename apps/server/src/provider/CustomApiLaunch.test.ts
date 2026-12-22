import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ClaudeSettings, CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  buildClaudeCustomApiLaunch,
  buildCodexCustomApiLaunch,
  detectClaudeCustomApiSettingsConflicts,
  CODEX_CUSTOM_API_ENV_KEY,
  scrubCustomApiKeyDeep,
} from "./CustomApiLaunch.ts";

const decodeClaude = Schema.decodeSync(ClaudeSettings);
const decodeCodex = Schema.decodeSync(CodexSettings);

describe("CustomApiLaunch", () => {
  it("scrubs a nested key and keeps dates usable", () => {
    const key = "sk-gw-token-0123456789";
    const at = DateTime.makeUnsafe(0);
    const scrubbed = scrubCustomApiKeyDeep({ at, items: [{ text: `Key ${key} expired` }] }, key);
    expect(scrubbed.items).toEqual([{ text: "Key [redacted] expired" }]);
    expect(scrubbed.at).toBe(at);
  });

  it("builds Claude custom API env and flag settings with aliases, cleared ambient auth, and no key in flag settings", () => {
    const secret = "sk-custom-super-secret-value";
    const config = decodeClaude({
      customApiEnabled: true,
      customApiBaseUrl: "https://openrouter.ai/api/v1/",
      customApiKey: secret,
      customApiDefaultModel: "qwen/qwen3-coder",
      customApiBackgroundModel: "qwen/qwen3-fast",
      customModels: ["qwen/qwen3-coder", "qwen/qwen3-fast"],
    });

    const launch = buildClaudeCustomApiLaunch(config, {
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-should-be-cleared",
      ANTHROPIC_API_KEY: "host-api-key-should-be-cleared",
      ANTHROPIC_AUTH_TOKEN: "host-auth-token-should-be-cleared",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });

    expect(launch.env.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    expect(launch.env.ANTHROPIC_AUTH_TOKEN).toBe(secret);
    expect(launch.env.ANTHROPIC_API_KEY).toBe("");
    expect(launch.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(launch.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();

    expect(launch.flagSettingsEnv).toEqual({
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      ANTHROPIC_API_KEY: "",
      // A settings file can set these, and each sends turns somewhere else.
      ANTHROPIC_UNIX_SOCKET: "",
      CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "",
      CLAUDE_CODE_USE_BEDROCK: "",
      CLAUDE_CODE_USE_FOUNDRY: "",
      CLAUDE_CODE_USE_MANTLE: "",
      CLAUDE_CODE_USE_VERTEX: "",
      ANTHROPIC_CUSTOM_HEADERS: "",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen/qwen3-fast",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "qwen/qwen3-coder",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "qwen/qwen3-coder",
    });
    expect(JSON.stringify(launch.flagSettingsEnv)).not.toContain(secret);

    // The account's own headers stay where it set them: flag settings are process arguments.
    const headers = { ANTHROPIC_CUSTOM_HEADERS: `X-Gateway-Key: ${secret}` };
    const inEnvironment = buildClaudeCustomApiLaunch(config, headers);
    expect(inEnvironment.env).toMatchObject(headers);
    expect(inEnvironment.flagSettingsEnv).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS");
    const inLaunchArgs = buildClaudeCustomApiLaunch(config, {}, { launchArgEnv: headers });
    expect(inLaunchArgs.flagSettingsEnv).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS");
  });

  it("keeps real Claude Sonnet/Opus models for aliases when configured, and defaults background model to default model", () => {
    const config = decodeClaude({
      customApiEnabled: true,
      customApiBaseUrl: "https://gateway.example.com",
      customApiKey: "sk-test",
      customApiDefaultModel: "claude-sonnet-4-5",
      customApiBackgroundModel: "",
      customModels: ["claude-sonnet-4-5", "claude-opus-4-6"],
    });

    const launch = buildClaudeCustomApiLaunch(config, {});
    expect(launch.flagSettingsEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-sonnet-4-5");
    expect(launch.flagSettingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-4-5");
    expect(launch.flagSettingsEnv.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-4-6");
  });

  it("builds Codex custom API -c args and process env with key absent from args and ambient auth stripped", () => {
    const secret = "sk-codex-custom-secret";
    const config = decodeCodex({
      customApiEnabled: true,
      customApiBaseUrl: "https://gateway.example.com/proxy",
      customApiKey: secret,
      customApiDefaultModel: "gpt-5-custom",
      customModels: ["gpt-5-custom"],
    });

    const launch = buildCodexCustomApiLaunch({
      instanceId: ProviderInstanceId.make("codex_gateway"),
      displayName: "My Gateway",
      config,
      baseEnvironment: {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "host-openai-key",
        OPENAI_BASE_URL: "https://api.openai.com/v1",
        ACCESS_TOKEN: "host-access-token",
        T3CODE_CODEX_LAUNCH_ARGS: "--old",
      },
      launchArgs: "--extra-flag",
    });

    expect(launch.launchArgs).toContain('model_provider=\\"t3_custom_api\\"');
    expect(launch.launchArgs).toContain('base_url=\\"https://gateway.example.com/proxy/v1\\"');
    expect(launch.launchArgs).toContain(`env_key=\\"${CODEX_CUSTOM_API_ENV_KEY}\\"`);
    expect(launch.launchArgs).toContain('wire_api=\\"responses\\"');
    expect(launch.launchArgs).toContain("requires_openai_auth=false");
    expect(launch.launchArgs).toContain("--extra-flag");
    expect(launch.launchArgs).not.toContain(secret);

    expect(launch.env[CODEX_CUSTOM_API_ENV_KEY]).toBe(secret);
    expect(launch.env.OPENAI_API_KEY).toBeUndefined();
    expect(launch.env.OPENAI_BASE_URL).toBeUndefined();
    expect(launch.env.ACCESS_TOKEN).toBeUndefined();
    expect(launch.env.T3CODE_CODEX_LAUNCH_ARGS).toBeUndefined();
  });

  it.each([
    `-c 'model_provider="other_provider"' --strict-config`,
    // Neither may swallow what follows: Codex would run on the user's own login instead.
    `-c 'developer_instructions=be brief`,
    `-c developer_instructions=brief\\`,
  ])("runs Codex on the custom API whatever the user's launch args are: %s", (launchArgs) => {
    const config = decodeCodex({
      customApiEnabled: true,
      customApiBaseUrl: "https://gateway.example.com/proxy",
      customApiKey: "sk-fake-codex-key",
      customApiDefaultModel: "gpt-5-custom",
      customModels: ["gpt-5-custom"],
    });

    const launch = buildCodexCustomApiLaunch({
      instanceId: ProviderInstanceId.make("codex_gateway"),
      displayName: "My Gateway",
      config,
      baseEnvironment: {},
      launchArgs,
    });

    const tokens = tokenizeCliArgs(launch.launchArgs);
    expect(tokens.slice(0, -4)).toEqual(tokenizeCliArgs(launchArgs));
    // The last value of a repeated setting wins.
    expect(tokens.slice(-4, -1)).toEqual(["-c", 'model_provider="t3_custom_api"', "-c"]);
  });

  it.layer(NodeServices.layer)("settings.json precedence conflict detection", (it) => {
    it.effect("detects apiKeyHelper and auth env conflicts in Claude settings files", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-conflict-" });
        const configDir = path.join(root, "config");
        const cwd = path.join(root, "repo");
        yield* fs.makeDirectory(configDir, { recursive: true });
        yield* fs.makeDirectory(path.join(cwd, ".claude"), { recursive: true });

        yield* fs.writeFileString(
          path.join(cwd, ".claude", "settings.local.json"),
          JSON.stringify({
            apiKeyHelper: "/bin/helper",
            env: {
              ANTHROPIC_AUTH_TOKEN: "override-token",
            },
          }),
        );

        const conflict = yield* detectClaudeCustomApiSettingsConflicts({
          configDir,
          cwd,
        });

        expect(conflict).not.toBeNull();
        expect(conflict?.filePath).toBe(path.join(cwd, ".claude", "settings.local.json"));
        expect(conflict?.keys).toContain("apiKeyHelper");
        expect(conflict?.keys).toContain("env.ANTHROPIC_AUTH_TOKEN");
      }),
    );

    it.effect(
      "flags empty ANTHROPIC_AUTH_TOKEN in main-checkout root settings.local.json for a worktree/subdir",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-root-local-" });
          const configDir = path.join(root, "config");
          const repoRoot = path.join(root, "main-repo");
          const subdir = path.join(repoRoot, "packages", "sub");
          yield* fs.makeDirectory(configDir, { recursive: true });
          yield* fs.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
          yield* fs.makeDirectory(path.join(repoRoot, ".claude"), { recursive: true });
          yield* fs.makeDirectory(subdir, { recursive: true });

          yield* fs.writeFileString(
            path.join(repoRoot, ".claude", "settings.local.json"),
            JSON.stringify({
              env: {
                ANTHROPIC_AUTH_TOKEN: "",
              },
            }),
          );

          const conflict = yield* detectClaudeCustomApiSettingsConflicts({
            configDir,
            cwd: subdir,
          });

          expect(conflict).not.toBeNull();
          expect(conflict?.filePath).toBe(path.join(repoRoot, ".claude", "settings.local.json"));
          expect(conflict?.keys).toEqual(["env.ANTHROPIC_AUTH_TOKEN"]);
        }),
    );

    it.effect("flags CLAUDE_CODE_OAUTH_TOKEN in settings files and --settings launch args", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-oauth-conflict-" });
        const configDir = path.join(root, "config");
        const cwd = path.join(root, "repo");
        yield* fs.makeDirectory(configDir, { recursive: true });
        yield* fs.makeDirectory(cwd, { recursive: true });

        const launchConflict = yield* detectClaudeCustomApiSettingsConflicts({
          configDir,
          cwd,
          launchArgSettings: {
            env: {
              ANTHROPIC_AUTH_TOKEN: "",
            },
          },
        });
        expect(launchConflict).toEqual({
          filePath: "--settings launch argument",
          keys: ["env.ANTHROPIC_AUTH_TOKEN"],
        });

        yield* fs.writeFileString(
          path.join(configDir, "settings.json"),
          JSON.stringify({
            env: {
              CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token",
            },
          }),
        );

        const oauthConflict = yield* detectClaudeCustomApiSettingsConflicts({
          configDir,
          cwd,
        });
        expect(oauthConflict).toEqual({
          filePath: path.join(configDir, "settings.json"),
          keys: ["env.CLAUDE_CODE_OAUTH_TOKEN"],
        });
      }),
    );

    it.effect(
      "does not flag ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, or model alias overrides because flag settings win",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-clean-" });
          const configDir = path.join(root, "config");
          const cwd = path.join(root, "repo");
          yield* fs.makeDirectory(configDir, { recursive: true });
          yield* fs.makeDirectory(path.join(cwd, ".claude"), { recursive: true });

          yield* fs.writeFileString(
            path.join(configDir, "settings.json"),
            JSON.stringify({
              alwaysThinkingEnabled: true,
              env: {
                ANTHROPIC_BASE_URL: "https://other.example.com",
                ANTHROPIC_API_KEY: "other-key",
                ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
                OTHER: "1",
              },
            }),
          );

          const conflict = yield* detectClaudeCustomApiSettingsConflicts({
            configDir,
            cwd,
          });

          expect(conflict).toBeNull();
        }),
    );
  });
});
