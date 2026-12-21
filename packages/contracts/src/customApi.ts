import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const ProviderCustomApiDriver = Schema.Literals(["claudeAgent", "codex"]);
export type ProviderCustomApiDriver = typeof ProviderCustomApiDriver.Type;

export const CUSTOM_API_BASE_URL_MAX_LENGTH = 2048;

/**
 * Validates and normalizes a custom API base URL, stripping trailing slashes and a single trailing
 * `/v1` segment so Claude (`{base}/v1/messages`), Codex (`{base}/v1` -> `/responses`), and model
 * listing (`{base}/v1/models`) all resolve from one consistent stored form.
 */
export function normalizeCustomApiBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > CUSTOM_API_BASE_URL_MAX_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.toLowerCase() === "/v1") {
    pathname = "";
  } else if (pathname.toLowerCase().endsWith("/v1")) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  }
  return `${parsed.origin}${pathname}`;
}

export function customApiEndpointHost(baseUrl: string): string | null {
  const normalized = normalizeCustomApiBaseUrl(baseUrl);
  if (normalized === null) return null;
  try {
    return new URL(normalized).host;
  } catch {
    return null;
  }
}

export function customApiEndpointOrigin(baseUrl: string): string | null {
  const normalized = normalizeCustomApiBaseUrl(baseUrl);
  if (normalized === null) return null;
  try {
    return new URL(normalized).origin;
  } catch {
    return null;
  }
}

export function isCustomApiConfig(config: unknown): boolean {
  return (
    config !== null &&
    typeof config === "object" &&
    !Array.isArray(config) &&
    (config as { readonly customApiEnabled?: unknown }).customApiEnabled === true
  );
}

export const ProviderCustomApiModel = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});
export type ProviderCustomApiModel = typeof ProviderCustomApiModel.Type;

export const ProviderCustomApiFailureCategory = Schema.Literals([
  "unreachable",
  "timeout",
  "tls",
  "auth_rejected",
  "wrong_format",
  "model_not_found",
  "api_error",
  "invalid_config",
]);
export type ProviderCustomApiFailureCategory = typeof ProviderCustomApiFailureCategory.Type;

export const ProviderCustomApiListModelsInput = Schema.Struct({
  driver: ProviderCustomApiDriver,
  baseUrl: TrimmedNonEmptyString,
  /** Optional unsaved API key or secret reference; omitted/redacted reads the stored secret by `instanceId`. */
  apiKey: Schema.optional(SettingsSecretValue),
  /** Existing provider instance whose saved secret should be used when `apiKey` is omitted or redacted. */
  instanceId: Schema.optional(ProviderInstanceId),
});
export type ProviderCustomApiListModelsInput = typeof ProviderCustomApiListModelsInput.Type;

export const ProviderCustomApiListModelsResult = Schema.Struct({
  ok: Schema.Boolean,
  normalizedBaseUrl: Schema.optional(TrimmedNonEmptyString),
  models: Schema.Array(ProviderCustomApiModel),
  category: Schema.optional(ProviderCustomApiFailureCategory),
  message: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderCustomApiListModelsResult = typeof ProviderCustomApiListModelsResult.Type;

export const ProviderCustomApiTestConnectionInput = Schema.Struct({
  driver: ProviderCustomApiDriver,
  baseUrl: TrimmedNonEmptyString,
  apiKey: Schema.optional(SettingsSecretValue),
  instanceId: Schema.optional(ProviderInstanceId),
  model: TrimmedNonEmptyString,
});
export type ProviderCustomApiTestConnectionInput = typeof ProviderCustomApiTestConnectionInput.Type;

export const ProviderCustomApiTestConnectionResult = Schema.Struct({
  ok: Schema.Boolean,
  normalizedBaseUrl: Schema.optional(TrimmedNonEmptyString),
  testedModel: Schema.optional(TrimmedNonEmptyString),
  models: Schema.optional(Schema.Array(ProviderCustomApiModel)),
  category: Schema.optional(ProviderCustomApiFailureCategory),
  message: TrimmedNonEmptyString,
});
export type ProviderCustomApiTestConnectionResult =
  typeof ProviderCustomApiTestConnectionResult.Type;

export class ProviderCustomApiError extends Schema.TaggedError<ProviderCustomApiError>()(
  "ProviderCustomApiError",
  {
    category: ProviderCustomApiFailureCategory,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
