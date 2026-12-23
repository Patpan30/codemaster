import {
  normalizeCustomApiBaseUrl,
  type ClaudeSettings,
  type CodexSettings,
  type ModelCapabilities,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { createModelCapabilities, readCustomModelEntries } from "@t3tools/shared/model";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { claudeSettingsFilesByPrecedence, resolveClaudeHomePath } from "./Drivers/ClaudeHome.ts";

const CODEX_CUSTOM_API_PROVIDER_ID = "t3_custom_api";
export const CODEX_CUSTOM_API_ENV_KEY = "T3_CODEX_CUSTOM_API_KEY";

/** Each sends Claude Code's requests somewhere other than its base URL. */
const CLAUDE_REROUTING_VARIABLES = [
  "ANTHROPIC_UNIX_SOCKET",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
];

const CLAUDE_AMBIENT_AUTH_KEYS = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  ...CLAUDE_REROUTING_VARIABLES,
]);

const CODEX_AMBIENT_AUTH_KEYS = new Set([
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ACCESS_TOKEN",
  "T3CODE_CODEX_LAUNCH_ARGS",
]);

const CUSTOM_API_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const REAL_CLAUDE_SONNET_PATTERN = /(?:^|[/:])claude-[^/\s]*sonnet/i;
const REAL_CLAUDE_OPUS_PATTERN = /(?:^|[/:])claude-[^/\s]*opus/i;

function deleteEnvKeys(
  env: NodeJS.ProcessEnv,
  keys: ReadonlySet<string>,
  caseInsensitive: boolean,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(next)) {
    if (keys.has(caseInsensitive ? key.toUpperCase() : key)) {
      delete next[key];
    }
  }
  return next;
}

function readPlainSecret(value: ClaudeSettings["customApiKey"]): string {
  return typeof value === "string" ? value.trim() : "";
}

export const CUSTOM_API_MISSING_KEY_MESSAGE =
  "Custom API key is missing or could not be resolved. Re-enter the API key in Settings → Providers.";

export function hasResolvedCustomApiKey(value: ClaudeSettings["customApiKey"]): boolean {
  return readPlainSecret(value).length > 0;
}

const MIN_SECRET_LENGTH = 8;

/**
 * The key as endpoints quote it, plain or URL-encoded. None for the placeholders local servers
 * take, such as `lm-studio`: model names and prose can contain them.
 */
function quotedKeyForms(key: ClaudeSettings["customApiKey"]): ReadonlyArray<string> {
  const secret = readPlainSecret(key);
  const placeholder =
    secret.length < MIN_SECRET_LENGTH || (secret.length < 20 && !/\d/.test(secret));
  return placeholder ? [] : [...new Set([secret, encodeURIComponent(secret)])];
}

function replaceKey(text: string, forms: ReadonlyArray<string>): string {
  return forms.reduce((scrubbed, form) => scrubbed.replaceAll(form, "[redacted]"), text);
}

export function scrubCustomApiKey(text: string, key: ClaudeSettings["customApiKey"]): string {
  return replaceKey(text, quotedKeyForms(key));
}

/**
 * Scrubs text that arrives in pieces. A key the text stops inside stays hidden until the next
 * piece; once the text has `ended`, a few matching letters at its end are only prose.
 */
export function scrubStreamedCustomApiKey(
  text: string,
  key: ClaudeSettings["customApiKey"],
  ended: boolean,
): string {
  const forms = quotedKeyForms(key);
  const scrubbed = replaceKey(text, forms);
  const shortest = ended ? MIN_SECRET_LENGTH : 1;
  const hidden = forms.map((form) => {
    let length = Math.min(form.length - 1, scrubbed.length);
    while (length >= shortest && !scrubbed.endsWith(form.slice(0, length))) length--;
    return length >= shortest ? length : 0;
  });
  return scrubbed.slice(0, scrubbed.length - Math.max(0, ...hidden));
}

/**
 * The same value with the key scrubbed from its strings, however nested. Endpoint errors can quote
 * the caller's key, and both the CLI and the model repeat them.
 */
export function scrubCustomApiKeyDeep<T>(value: T, key: ClaudeSettings["customApiKey"]): T;
export function scrubCustomApiKeyDeep(value: unknown, key: ClaudeSettings["customApiKey"]) {
  const forms = quotedKeyForms(key);
  if (forms.length === 0) return value;
  const scrub = (entry: unknown): unknown => {
    if (typeof entry === "string") return replaceKey(entry, forms);
    if (Array.isArray(entry)) return entry.map(scrub);
    if (typeof entry !== "object" || entry === null) return entry;
    // A rebuilt date or other class instance would lose its prototype.
    const prototype: unknown = Object.getPrototypeOf(entry);
    if (prototype !== Object.prototype && prototype !== null) return entry;
    return Object.fromEntries(Object.entries(entry).map(([name, nested]) => [name, scrub(nested)]));
  };
  return scrub(value);
}

export function customApiProviderModels(
  customModels: ClaudeSettings["customModels"] | CodexSettings["customModels"],
  defaultModel: string,
): ReadonlyArray<ServerProviderModel> {
  const entries = readCustomModelEntries(customModels);
  const trimmedDefault = defaultModel.trim();
  const hasExplicitDefault =
    trimmedDefault.length > 0 && entries.some((entry) => entry.slug === trimmedDefault);
  return entries.map((entry, index) => {
    const isDefault = hasExplicitDefault ? entry.slug === trimmedDefault : index === 0;
    return {
      slug: entry.slug,
      name: entry.name,
      isCustom: true,
      ...(isDefault ? { isDefault: true } : {}),
      capabilities: CUSTOM_API_MODEL_CAPABILITIES,
    };
  });
}

export interface ClaudeCustomApiLaunch {
  readonly baseUrl: string;
  readonly env: NodeJS.ProcessEnv;
  readonly flagSettingsEnv: Readonly<Record<string, string>>;
}

export function buildClaudeCustomApiLaunch(
  config: ClaudeSettings,
  baseEnvironment: NodeJS.ProcessEnv,
  options?: {
    readonly windows?: boolean;
    readonly launchArgEnv?: Readonly<Record<string, unknown>> | undefined;
  },
): ClaudeCustomApiLaunch {
  const baseUrl =
    normalizeCustomApiBaseUrl(config.customApiBaseUrl) ?? config.customApiBaseUrl.trim();
  const apiKey = readPlainSecret(config.customApiKey);
  const cleanedEnv = deleteEnvKeys(
    baseEnvironment,
    CLAUDE_AMBIENT_AUTH_KEYS,
    options?.windows === true,
  );
  const env: NodeJS.ProcessEnv = {
    ...cleanedEnv,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: apiKey,
    ANTHROPIC_API_KEY: "",
  };

  const models = readCustomModelEntries(config.customModels).map((entry) => entry.slug);
  const defaultModel = config.customApiDefaultModel.trim() || models[0] || "";
  const backgroundModel = config.customApiBackgroundModel.trim() || defaultModel;
  const sonnetModel = models.find((slug) => REAL_CLAUDE_SONNET_PATTERN.test(slug)) ?? defaultModel;
  const opusModel = models.find((slug) => REAL_CLAUDE_OPUS_PATTERN.test(slug)) ?? defaultModel;

  const flagSettingsEnv: Record<string, string> = {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: "",
    // The user's settings files can set these too, and only flag settings outrank them.
    ...Object.fromEntries(CLAUDE_REROUTING_VARIABLES.map((name) => [name, ""])),
    // The account's own headers stay where it set them: flag settings are process arguments.
    ...(env.ANTHROPIC_CUSTOM_HEADERS || options?.launchArgEnv?.ANTHROPIC_CUSTOM_HEADERS
      ? {}
      : { ANTHROPIC_CUSTOM_HEADERS: "" }),
    ...(backgroundModel ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: backgroundModel } : {}),
    ...(sonnetModel ? { ANTHROPIC_DEFAULT_SONNET_MODEL: sonnetModel } : {}),
    ...(opusModel ? { ANTHROPIC_DEFAULT_OPUS_MODEL: opusModel } : {}),
  };

  return { baseUrl, env, flagSettingsEnv };
}

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export interface CodexCustomApiLaunch {
  readonly baseUrl: string;
  readonly launchArgs: string;
  readonly env: NodeJS.ProcessEnv;
}

export function buildCodexCustomApiLaunch(input: {
  readonly instanceId: ProviderInstanceId;
  readonly displayName?: string | undefined;
  readonly config: CodexSettings;
  readonly baseEnvironment: NodeJS.ProcessEnv;
  readonly launchArgs: string;
  readonly windows?: boolean;
}): CodexCustomApiLaunch {
  const normalizedBase =
    normalizeCustomApiBaseUrl(input.config.customApiBaseUrl) ??
    input.config.customApiBaseUrl.trim().replace(/\/+$/, "");
  const baseUrl = normalizedBase.length > 0 ? `${normalizedBase}/v1` : "";
  const providerName = (input.displayName?.trim() || "Custom API").replace(/[\r\n]+/g, " ");
  const apiKey = readPlainSecret(input.config.customApiKey);

  const cleanedEnv = deleteEnvKeys(
    input.baseEnvironment,
    CODEX_AMBIENT_AUTH_KEYS,
    input.windows === true,
  );
  const env: NodeJS.ProcessEnv = {
    ...cleanedEnv,
    [CODEX_CUSTOM_API_ENV_KEY]: apiKey,
  };

  const overrides = [
    `model_provider=${JSON.stringify(CODEX_CUSTOM_API_PROVIDER_ID)}`,
    `model_providers.${CODEX_CUSTOM_API_PROVIDER_ID}={name=${JSON.stringify(providerName)},base_url=${JSON.stringify(baseUrl)},env_key=${JSON.stringify(CODEX_CUSTOM_API_ENV_KEY)},wire_api="responses",requires_openai_auth=false}`,
  ].map((setting) => `-c ${quoteCliArg(setting)}`);
  // Requoted, or an unclosed quote in the user's arguments would swallow the provider after it.
  const userArgs = tokenizeCliArgs(input.launchArgs).map(quoteCliArg);

  return { baseUrl, launchArgs: [...userArgs, ...overrides].join(" "), env };
}

const ClaudeSettingsConflictShape = fromLenientJson(
  Schema.Struct({
    apiKeyHelper: Schema.optional(Schema.Unknown),
    env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeConflictSettings = Schema.decodeUnknownEffect(ClaudeSettingsConflictShape);

export interface ClaudeConflictSettingsSource {
  readonly apiKeyHelper?: unknown;
  readonly env?: Readonly<Record<string, unknown>> | undefined;
}

export interface ClaudeSettingsAuthConflict {
  readonly filePath: string;
  readonly keys: ReadonlyArray<string>;
}

function collectClaudeAuthConflicts(source: ClaudeConflictSettingsSource): ReadonlyArray<string> {
  const keys: string[] = [];
  if (typeof source.apiKeyHelper === "string" && source.apiKeyHelper.trim().length > 0) {
    keys.push("apiKeyHelper");
  }
  const env = source.env;
  if (env && typeof env === "object") {
    if (Object.hasOwn(env, "ANTHROPIC_AUTH_TOKEN") && env.ANTHROPIC_AUTH_TOKEN !== undefined) {
      keys.push("env.ANTHROPIC_AUTH_TOKEN");
    }
    if (
      Object.hasOwn(env, "CLAUDE_CODE_OAUTH_TOKEN") &&
      env.CLAUDE_CODE_OAUTH_TOKEN !== undefined
    ) {
      keys.push("env.CLAUDE_CODE_OAUTH_TOKEN");
    }
  }
  return keys;
}

function formatClaudeCustomApiSettingsConflictMessage(
  conflict: ClaudeSettingsAuthConflict,
): string {
  return `Claude settings source '${conflict.filePath}' sets ${conflict.keys.join(", ")}, which overrides this custom API provider's credentials. Remove those entries to run this custom API provider.`;
}

export const detectClaudeCustomApiSettingsConflicts = Effect.fn(
  "CustomApiLaunch.detectClaudeCustomApiSettingsConflicts",
)(function* (input: {
  readonly configDir: string;
  readonly cwd: string | null;
  readonly launchArgSettings?: ClaudeConflictSettingsSource | undefined;
}): Effect.fn.Return<ClaudeSettingsAuthConflict | null, never, FileSystem.FileSystem | Path.Path> {
  if (input.launchArgSettings !== undefined) {
    const launchKeys = collectClaudeAuthConflicts(input.launchArgSettings);
    if (launchKeys.length > 0) {
      return { filePath: "--settings launch argument", keys: launchKeys };
    }
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const candidateFiles = yield* claudeSettingsFilesByPrecedence({
    homePath: input.configDir,
    cwd: input.cwd,
  });

  for (const filePath of candidateFiles) {
    const raw = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) continue;
    const parsed = yield* decodeConflictSettings(raw).pipe(Effect.orElseSucceed(() => undefined));
    if (!parsed) continue;
    const keys = collectClaudeAuthConflicts(parsed);
    if (keys.length > 0) {
      return { filePath, keys };
    }
  }
  return null;
});

export type PreparedClaudeCustomApiLaunch =
  | { readonly _tag: "ok"; readonly launch: ClaudeCustomApiLaunch }
  | { readonly _tag: "missing_key"; readonly message: string }
  | {
      readonly _tag: "settings_conflict";
      readonly conflict: ClaudeSettingsAuthConflict;
      readonly message: string;
    };

export const prepareClaudeCustomApiLaunch = Effect.fn(
  "CustomApiLaunch.prepareClaudeCustomApiLaunch",
)(function* (input: {
  readonly settings: ClaudeSettings;
  readonly baseEnvironment: NodeJS.ProcessEnv;
  readonly cwd: string | null;
  readonly launchArgSettings?: ClaudeConflictSettingsSource | undefined;
  readonly windows?: boolean | undefined;
}): Effect.fn.Return<PreparedClaudeCustomApiLaunch, never, FileSystem.FileSystem | Path.Path> {
  if (!hasResolvedCustomApiKey(input.settings.customApiKey)) {
    return { _tag: "missing_key", message: CUSTOM_API_MISSING_KEY_MESSAGE };
  }
  const launch = buildClaudeCustomApiLaunch(input.settings, input.baseEnvironment, {
    windows: input.windows === true,
    launchArgEnv: input.launchArgSettings?.env,
  });
  const configDir = yield* resolveClaudeHomePath(input.settings, launch.env);
  const conflict = yield* detectClaudeCustomApiSettingsConflicts({
    configDir,
    cwd: input.cwd,
    launchArgSettings: input.launchArgSettings,
  });
  if (conflict !== null) {
    return {
      _tag: "settings_conflict",
      conflict,
      message: formatClaudeCustomApiSettingsConflictMessage(conflict),
    };
  }
  return { _tag: "ok", launch };
});
