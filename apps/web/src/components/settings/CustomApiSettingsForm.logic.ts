import {
  normalizeCustomApiBaseUrl,
  type ProviderCustomApiDriver,
  type SecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import { readCustomModelEntries } from "@t3tools/shared/model";

export const REDACTED_SECRET_PLACEHOLDER = "\u2022\u2022\u2022\u2022\u2022\u2022";

export interface CustomApiFormDraft {
  readonly baseUrl: string;
  readonly apiKey: SettingsSecretValue;
  readonly apiKeyConfigured: boolean;
  readonly models: ReadonlyArray<string>;
  readonly defaultModel: string;
  readonly backgroundModel: string;
}

export function emptyCustomApiFormDraft(): CustomApiFormDraft {
  return {
    baseUrl: "",
    apiKey: "",
    apiKeyConfigured: false,
    models: [],
    defaultModel: "",
    backgroundModel: "",
  };
}

function isSecretRef(value: unknown): value is SecretReference {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).provider === "string" &&
    typeof (value as Record<string, unknown>).reference === "string"
  );
}

export function normalizeCustomApiModels(models: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of models) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function resolveCustomApiDefaultModel(
  models: ReadonlyArray<string>,
  defaultModel: string,
): string {
  const normalized = normalizeCustomApiModels(models);
  const trimmed = defaultModel.trim();
  if (trimmed.length > 0 && normalized.includes(trimmed)) {
    return trimmed;
  }
  return normalized[0] ?? "";
}

export function readCustomApiFormDraft(config: unknown): CustomApiFormDraft {
  if (config === null || typeof config !== "object") {
    return emptyCustomApiFormDraft();
  }
  const record = config as Record<string, unknown>;
  const baseUrl = typeof record.customApiBaseUrl === "string" ? record.customApiBaseUrl : "";
  const rawKey = record.customApiKey;
  const apiKeyConfigured = rawKey === REDACTED_SECRET_PLACEHOLDER;
  const apiKey: SettingsSecretValue = apiKeyConfigured
    ? ""
    : isSecretRef(rawKey)
      ? rawKey
      : typeof rawKey === "string"
        ? rawKey
        : "";
  const models = normalizeCustomApiModels(
    readCustomModelEntries(record.customModels).map((entry) => entry.slug),
  );
  const defaultModel = resolveCustomApiDefaultModel(
    models,
    typeof record.customApiDefaultModel === "string" ? record.customApiDefaultModel : "",
  );
  const rawBackground =
    typeof record.customApiBackgroundModel === "string"
      ? record.customApiBackgroundModel.trim()
      : "";
  const backgroundModel =
    rawBackground.length > 0 && models.includes(rawBackground) ? rawBackground : "";
  return {
    baseUrl,
    apiKey,
    apiKeyConfigured,
    models,
    defaultModel,
    backgroundModel,
  };
}

export function customApiConnectionSignature(draft: CustomApiFormDraft): string {
  const normalizedUrl = normalizeCustomApiBaseUrl(draft.baseUrl) ?? draft.baseUrl.trim();
  const keyToken = draft.apiKeyConfigured
    ? "__saved__"
    : typeof draft.apiKey === "string"
      ? draft.apiKey.trim()
      : `${draft.apiKey.provider}:${draft.apiKey.reference}`;
  const models = normalizeCustomApiModels(draft.models);
  const defaultModel = resolveCustomApiDefaultModel(models, draft.defaultModel);
  return JSON.stringify([normalizedUrl, keyToken, models, defaultModel]);
}

export function needsCustomApiConnectionTest(input: {
  readonly draft: CustomApiFormDraft;
  readonly savedDraft: CustomApiFormDraft | null;
  readonly lastPassedSignature: string | null;
}): boolean {
  const current = customApiConnectionSignature(input.draft);
  if (input.savedDraft !== null && customApiConnectionSignature(input.savedDraft) === current) {
    return false;
  }
  return input.lastPassedSignature !== current;
}

export function customApiDraftChanged(
  draft: CustomApiFormDraft,
  savedDraft: CustomApiFormDraft,
): boolean {
  return (
    customApiConnectionSignature(draft) !== customApiConnectionSignature(savedDraft) ||
    draft.backgroundModel.trim() !== savedDraft.backgroundModel.trim()
  );
}

export type CustomApiDraftValidationError =
  | "missing_base_url"
  | "invalid_base_url"
  | "base_url_changed"
  | "missing_key"
  | "missing_models";

export function validateCustomApiDraft(
  draft: CustomApiFormDraft,
  savedDraft?: CustomApiFormDraft | null,
): CustomApiDraftValidationError | null {
  if (draft.baseUrl.trim().length === 0) return "missing_base_url";
  const normalizedBaseUrl = normalizeCustomApiBaseUrl(draft.baseUrl);
  if (normalizedBaseUrl === null) return "invalid_base_url";
  const keptSecretReference =
    savedDraft != null &&
    isSecretRef(draft.apiKey) &&
    isSecretRef(savedDraft.apiKey) &&
    draft.apiKey.provider === savedDraft.apiKey.provider &&
    draft.apiKey.reference === savedDraft.apiKey.reference;
  if (savedDraft != null && (draft.apiKeyConfigured || keptSecretReference)) {
    const savedBaseUrl = normalizeCustomApiBaseUrl(savedDraft.baseUrl) ?? savedDraft.baseUrl.trim();
    if (savedBaseUrl.length > 0 && savedBaseUrl !== normalizedBaseUrl) {
      return "base_url_changed";
    }
  }
  const hasKey =
    draft.apiKeyConfigured ||
    (typeof draft.apiKey === "string" ? draft.apiKey.trim().length > 0 : true);
  if (!hasKey) return "missing_key";
  if (normalizeCustomApiModels(draft.models).length === 0) return "missing_models";
  return null;
}

export function apiKeyForCustomApiRpc(draft: CustomApiFormDraft): SettingsSecretValue | undefined {
  if (draft.apiKeyConfigured) return REDACTED_SECRET_PLACEHOLDER;
  if (typeof draft.apiKey === "string") {
    const trimmed = draft.apiKey.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return draft.apiKey;
}

export function buildCustomApiConfigBlob(input: {
  readonly driver: ProviderCustomApiDriver;
  readonly draft: CustomApiFormDraft;
  readonly existingConfig?: unknown;
}): Record<string, unknown> {
  const base: Record<string, unknown> =
    input.existingConfig !== null && typeof input.existingConfig === "object"
      ? { ...(input.existingConfig as Record<string, unknown>) }
      : {};
  const normalizedBaseUrl =
    normalizeCustomApiBaseUrl(input.draft.baseUrl) ?? input.draft.baseUrl.trim();
  const models = normalizeCustomApiModels(input.draft.models);
  const defaultModel = resolveCustomApiDefaultModel(models, input.draft.defaultModel);
  const next: Record<string, unknown> = {
    ...base,
    customApiEnabled: true,
    customApiBaseUrl: normalizedBaseUrl,
    customApiKey: input.draft.apiKeyConfigured
      ? REDACTED_SECRET_PLACEHOLDER
      : typeof input.draft.apiKey === "string"
        ? input.draft.apiKey.trim()
        : input.draft.apiKey,
    customModels: models,
    customApiDefaultModel: defaultModel,
  };
  if (input.driver === "claudeAgent") {
    const background = input.draft.backgroundModel.trim();
    next.customApiBackgroundModel =
      background.length > 0 && models.includes(background) ? background : "";
  }
  return next;
}
