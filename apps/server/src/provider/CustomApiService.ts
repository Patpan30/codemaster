import {
  normalizeCustomApiBaseUrl,
  ProviderCustomApiError,
  type ProviderCustomApiDriver,
  type ProviderCustomApiFailureCategory,
  type ProviderCustomApiListModelsInput,
  type ProviderCustomApiListModelsResult,
  type ProviderCustomApiModel,
  type ProviderCustomApiTestConnectionInput,
  type ProviderCustomApiTestConnectionResult,
  type SettingsSecretValue,
  isSecretReference,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";

const LIST_MODELS_TIMEOUT = Duration.seconds(10);
const TEST_GENERATE_TIMEOUT = Duration.seconds(15);
const MAX_MODEL_LIST_BODY_BYTES = 8 * 1024 * 1024;
const MAX_GENERATION_BODY_BYTES = 1 * 1024 * 1024;
const MAX_MODEL_LIST_COUNT = 1_000;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_MODEL_NAME_LENGTH = 200;
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_ERROR_DETAIL_LENGTH = 300;
const BASE_URL_CHANGED_MESSAGE = "The Base URL changed. Enter the API key again.";
const MISSING_API_KEY_MESSAGE =
  "Enter an API key. If your endpoint doesn't check keys, enter any value.";

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const TLS_ERROR_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);

const ModelListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      display_name: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
    }),
  ),
});
const decodeModelListResponse = Schema.decodeUnknownOption(ModelListResponse);

const ApiErrorEnvelope = Schema.Struct({
  type: Schema.optional(Schema.String),
  error: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        type: Schema.optional(Schema.String),
        code: Schema.optional(Schema.NullOr(Schema.String)),
        message: Schema.optional(Schema.String),
      }),
    ),
  ),
  message: Schema.optional(Schema.String),
});
const decodeApiErrorEnvelope = Schema.decodeUnknownOption(ApiErrorEnvelope);

const ClaudeMessagesResponse = Schema.Struct({
  type: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Array(Schema.Unknown)),
  error: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        type: Schema.optional(Schema.String),
        message: Schema.optional(Schema.String),
      }),
    ),
  ),
});
const decodeClaudeMessagesResponse = Schema.decodeUnknownOption(ClaudeMessagesResponse);

const CodexResponsesResponse = Schema.Struct({
  object: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  error: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        code: Schema.optional(Schema.NullOr(Schema.String)),
        message: Schema.optional(Schema.String),
      }),
    ),
  ),
  incomplete_details: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        reason: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
const decodeCodexResponsesResponse = Schema.decodeUnknownOption(CodexResponsesResponse);

function scrubSecret(raw: string, apiKey: string): string {
  if (apiKey.length === 0) return raw;
  let scrubbed = raw.replaceAll(apiKey, "[redacted]");
  const encoded = encodeURIComponent(apiKey);
  if (encoded !== apiKey) {
    scrubbed = scrubbed.replaceAll(encoded, "[redacted]");
  }
  return scrubbed;
}

function capLength(raw: string, maxLength: number): string {
  return raw.length > maxLength ? `${raw.slice(0, maxLength)}…` : raw;
}

function sanitizeDetail(raw: string | undefined, apiKey: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = scrubSecret(raw, apiKey).trim();
  if (!trimmed) return undefined;
  return capLength(trimmed, MAX_ERROR_DETAIL_LENGTH);
}

function expectedEndpointPath(driver: ProviderCustomApiDriver): string {
  return driver === "claudeAgent" ? "/v1/messages" : "/v1/responses";
}

function expectedFormatLabel(driver: ProviderCustomApiDriver): string {
  return driver === "claudeAgent" ? "Anthropic Messages API" : "OpenAI Responses API";
}

function isTlsError(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (typeof current === "object") {
      const record = current as {
        readonly code?: unknown;
        readonly message?: unknown;
        readonly cause?: unknown;
      };
      if (typeof record.code === "string" && TLS_ERROR_CODES.has(record.code)) return true;
      if (
        typeof record.message === "string" &&
        /\b(tls|ssl|certificate|cert_|self[- ]signed)\b/i.test(record.message)
      ) {
        return true;
      }
      current = record.cause;
    } else {
      break;
    }
  }
  return false;
}

function classifyTransportError(
  error: HttpClientError.HttpClientError,
  baseUrl: string,
): { readonly category: ProviderCustomApiFailureCategory; readonly message: string } {
  if (isTlsError(error.reason) || isTlsError(error.cause)) {
    return {
      category: "tls",
      message: `TLS certificate verification failed when connecting to ${baseUrl}.`,
    };
  }
  return {
    category: "unreachable",
    message: `Could not reach ${baseUrl}. Check the base URL, DNS, and network connection.`,
  };
}

function extractApiError(body: unknown): {
  readonly type?: string | undefined;
  readonly code?: string | undefined;
  readonly message?: string | undefined;
} {
  const decoded = decodeApiErrorEnvelope(body);
  if (Option.isNone(decoded)) return {};
  return {
    type: decoded.value.error?.type,
    code: decoded.value.error?.code ?? undefined,
    message: decoded.value.error?.message ?? decoded.value.message,
  };
}

function isModelNotFoundError(
  status: number,
  info: ReturnType<typeof extractApiError>,
  model: string,
): boolean {
  const code = info.code?.toLowerCase() ?? "";
  const type = info.type?.toLowerCase() ?? "";
  const msg = info.message?.toLowerCase() ?? "";
  if (code === "model_not_found" || type === "model_not_found") return true;
  if (type === "not_found_error") return true;
  if (
    status === 404 &&
    (msg.includes(model.toLowerCase()) ||
      (msg.includes("model") &&
        (msg.includes("not found") ||
          msg.includes("does not exist") ||
          msg.includes("unknown") ||
          msg.includes("unavailable"))))
  ) {
    return true;
  }
  return false;
}

function parseModelsBody(
  body: unknown,
  apiKey: string,
): ReadonlyArray<ProviderCustomApiModel> | null {
  const decoded = decodeModelListResponse(body);
  if (Option.isNone(decoded)) return null;
  const deduped = new Map<string, ProviderCustomApiModel>();
  for (const entry of decoded.value.data) {
    const id = capLength(scrubSecret(entry.id, apiKey).trim(), MAX_MODEL_ID_LENGTH);
    if (!id) continue;
    const rawName = entry.display_name?.trim() || entry.name?.trim();
    const name = rawName
      ? capLength(scrubSecret(rawName, apiKey).trim(), MAX_MODEL_NAME_LENGTH)
      : id;
    if (!deduped.has(id)) {
      deduped.set(id, { id, name: name || id });
      if (deduped.size >= MAX_MODEL_LIST_COUNT) break;
    }
  }
  return [...deduped.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function validateGenerationResponse(
  driver: ProviderCustomApiDriver,
  body: unknown,
  apiKey: string,
  generationUrl: string,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly category: ProviderCustomApiFailureCategory;
      readonly message: string;
    } {
  if (driver === "claudeAgent") {
    const parsed = decodeClaudeMessagesResponse(body);
    if (Option.isNone(parsed)) {
      return {
        ok: false,
        category: "wrong_format",
        message: `POST ${generationUrl} did not return a valid ${expectedFormatLabel(driver)} response.`,
      };
    }
    if (parsed.value.type === "error") {
      const detail = sanitizeDetail(parsed.value.error?.message, apiKey);
      return {
        ok: false,
        category: "api_error",
        message: detail
          ? `POST ${generationUrl} returned an error: ${detail}`
          : `POST ${generationUrl} returned an error response.`,
      };
    }
    if (parsed.value.type === "message" && Array.isArray(parsed.value.content)) {
      return { ok: true };
    }
    return {
      ok: false,
      category: "wrong_format",
      message: `POST ${generationUrl} did not return a valid ${expectedFormatLabel(driver)} response.`,
    };
  }

  const parsed = decodeCodexResponsesResponse(body);
  if (Option.isNone(parsed) || parsed.value.object !== "response") {
    return {
      ok: false,
      category: "wrong_format",
      message: `POST ${generationUrl} did not return a valid ${expectedFormatLabel(driver)} response.`,
    };
  }
  if (parsed.value.error !== undefined && parsed.value.error !== null) {
    const detail = sanitizeDetail(parsed.value.error.message, apiKey);
    return {
      ok: false,
      category: "api_error",
      message: detail
        ? `POST ${generationUrl} failed: ${detail}`
        : `POST ${generationUrl} returned an error response.`,
    };
  }
  const status = parsed.value.status;
  if (status === "failed" || status === "cancelled") {
    const reason = sanitizeDetail(parsed.value.incomplete_details?.reason ?? undefined, apiKey);
    return {
      ok: false,
      category: "api_error",
      message: reason
        ? `POST ${generationUrl} returned status '${status}': ${reason}`
        : `POST ${generationUrl} returned status '${status}'.`,
    };
  }
  if (status === "completed") {
    return { ok: true };
  }
  if (status === "incomplete") {
    if (parsed.value.incomplete_details?.reason === "max_output_tokens") {
      return { ok: true };
    }
    const reason = sanitizeDetail(parsed.value.incomplete_details?.reason ?? undefined, apiKey);
    return {
      ok: false,
      category: "api_error",
      message: reason
        ? `POST ${generationUrl} returned incomplete response: ${reason}`
        : `POST ${generationUrl} returned an incomplete response.`,
    };
  }
  return {
    ok: false,
    category: "wrong_format",
    message: `POST ${generationUrl} did not return a valid ${expectedFormatLabel(driver)} response.`,
  };
}

function withAuthHeaders(
  request: HttpClientRequest.HttpClientRequest,
  driver: ProviderCustomApiDriver,
  apiKey: string,
): HttpClientRequest.HttpClientRequest {
  let next = request;
  if (apiKey.length > 0) {
    next = HttpClientRequest.bearerToken(next, apiKey);
  }
  if (driver === "claudeAgent") {
    next = HttpClientRequest.setHeader(next, "anthropic-version", ANTHROPIC_VERSION);
  }
  return next;
}

export class CustomApiService extends Context.Service<
  CustomApiService,
  {
    readonly listModels: (
      input: ProviderCustomApiListModelsInput,
    ) => Effect.Effect<ProviderCustomApiListModelsResult, ProviderCustomApiError>;
    readonly testConnection: (
      input: ProviderCustomApiTestConnectionInput,
    ) => Effect.Effect<ProviderCustomApiTestConnectionResult, ProviderCustomApiError>;
  }
>()("t3/provider/CustomApiService") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;

  const resolveApiKey = Effect.fn("CustomApiService.resolveApiKey")(function* (input: {
    readonly driver: ProviderCustomApiDriver;
    readonly normalizedBaseUrl: string;
    readonly apiKey: SettingsSecretValue | undefined;
    readonly instanceId: ProviderCustomApiListModelsInput["instanceId"];
  }): Effect.fn.Return<
    | { readonly _tag: "ok"; readonly apiKey: string }
    | { readonly _tag: "error"; readonly message: string },
    ProviderCustomApiError
  > {
    const isInputReference = isSecretReference(input.apiKey);
    const shouldCheckSaved =
      input.instanceId !== undefined &&
      (input.apiKey === undefined ||
        input.apiKey === "" ||
        input.apiKey === SECRET_REDACTED ||
        isInputReference);
    let candidate: SettingsSecretValue = input.apiKey ?? "";
    if (shouldCheckSaved) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.tapError((cause) => Effect.logWarning("custom-api.settings-read-failed", { cause })),
        Effect.mapError(
          () =>
            new ProviderCustomApiError({
              category: "invalid_config",
              detail: "Could not read saved provider settings.",
            }),
        ),
      );
      const saved = settings.providerInstances[input.instanceId];
      if (
        saved &&
        saved.driver === input.driver &&
        saved.config !== null &&
        typeof saved.config === "object"
      ) {
        const config = saved.config as Record<string, unknown>;
        const savedBase =
          typeof config.customApiBaseUrl === "string"
            ? normalizeCustomApiBaseUrl(config.customApiBaseUrl)
            : null;
        const savedKey = config.customApiKey;
        const keptReference =
          isInputReference &&
          isSecretReference(savedKey) &&
          input.apiKey.provider === savedKey.provider &&
          input.apiKey.reference === savedKey.reference;
        const keptKey = !isInputReference || keptReference;
        if (keptKey && savedBase !== null && savedBase !== input.normalizedBaseUrl) {
          return { _tag: "error", message: BASE_URL_CHANGED_MESSAGE };
        }
        // Only send the stored key back to the same base URL it was saved for.
        if (!isInputReference && savedBase === input.normalizedBaseUrl) {
          if (typeof savedKey === "string" || isSecretReference(savedKey)) {
            candidate = savedKey;
          }
        }
      }
    }
    if (candidate === SECRET_REDACTED) {
      return { _tag: "error", message: MISSING_API_KEY_MESSAGE };
    }
    if (isSecretReference(candidate)) {
      const resolved = yield* requireSettingsSecret(secretResolver, candidate).pipe(
        Effect.mapError(
          (error) =>
            new ProviderCustomApiError({
              category: "invalid_config",
              detail: error.message,
            }),
        ),
      );
      const trimmed = resolved.trim();
      return trimmed.length > 0
        ? { _tag: "ok", apiKey: trimmed }
        : { _tag: "error", message: MISSING_API_KEY_MESSAGE };
    }
    const trimmed = candidate.trim();
    return trimmed.length > 0
      ? { _tag: "ok", apiKey: trimmed }
      : { _tag: "error", message: MISSING_API_KEY_MESSAGE };
  });

  const executeJsonRequest = Effect.fn("CustomApiService.executeJsonRequest")(function* (
    request: HttpClientRequest.HttpClientRequest,
    timeout: Duration.Duration,
    maxBytes: number,
    baseUrl: string,
  ): Effect.fn.Return<
    | {
        readonly _tag: "ok";
        readonly status: number;
        readonly body: unknown;
        readonly bodyTooLarge: boolean;
      }
    | {
        readonly _tag: "error";
        readonly category: ProviderCustomApiFailureCategory;
        readonly message: string;
      }
  > {
    const readBounded = Effect.gen(function* () {
      const response = yield* http.execute(request).pipe(
        // Never follow redirects so credentials cannot be forwarded to another origin.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      );
      const contentLength = Number(response.headers["content-length"]);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        return {
          status: response.status,
          body: undefined as unknown,
          bodyTooLarge: true,
        };
      }
      let bytes = 0;
      const textResult = yield* response.stream.pipe(
        Stream.mapEffect((chunk) => {
          bytes += chunk.byteLength;
          return bytes > maxBytes ? Effect.fail("body_too_large" as const) : Effect.succeed(chunk);
        }),
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (acc, chunk) => acc + chunk,
        ),
        Effect.result,
      );
      if (textResult._tag === "Failure") {
        if (textResult.failure === "body_too_large") {
          return {
            status: response.status,
            body: undefined as unknown,
            bodyTooLarge: true,
          };
        }
        return yield* textResult.failure;
      }
      const body = yield* decodeUnknownJson(textResult.success).pipe(
        Effect.orElseSucceed((): unknown => undefined),
      );
      return { status: response.status, body, bodyTooLarge: false };
    });

    const result = yield* readBounded.pipe(Effect.timeoutOption(timeout), Effect.result);
    if (result._tag === "Failure") {
      const classified = classifyTransportError(result.failure, baseUrl);
      return { _tag: "error", ...classified };
    }
    if (Option.isNone(result.success)) {
      return {
        _tag: "error",
        category: "timeout",
        message: `Timed out waiting for a response from ${baseUrl}.`,
      };
    }
    return { _tag: "ok", ...result.success.value };
  });

  const fetchModelsFromEndpoint = Effect.fn("CustomApiService.fetchModelsFromEndpoint")(function* (
    driver: ProviderCustomApiDriver,
    normalizedBaseUrl: string,
    apiKey: string,
  ): Effect.fn.Return<ProviderCustomApiListModelsResult> {
    const modelsUrl = `${normalizedBaseUrl}/v1/models`;
    const request = withAuthHeaders(HttpClientRequest.get(modelsUrl), driver, apiKey);
    const outcome = yield* executeJsonRequest(
      request,
      LIST_MODELS_TIMEOUT,
      MAX_MODEL_LIST_BODY_BYTES,
      normalizedBaseUrl,
    );
    if (outcome._tag === "error") {
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category: outcome.category,
        message: outcome.message,
      };
    }
    const { status, body, bodyTooLarge } = outcome;
    if (status === 401 || status === 403) {
      const detail = sanitizeDetail(extractApiError(body).message, apiKey);
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category: "auth_rejected",
        message: detail
          ? `API key was rejected (HTTP ${status}): ${detail}`
          : `API key was rejected (HTTP ${status}).`,
      };
    }
    if (bodyTooLarge) {
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category: "wrong_format",
        message: `GET ${modelsUrl} response exceeded the 8 MiB size limit. You can still add model IDs manually.`,
      };
    }
    if (status < 200 || status >= 300) {
      const detail = sanitizeDetail(extractApiError(body).message, apiKey);
      const category: ProviderCustomApiFailureCategory =
        status === 404 || status === 405 || status === 501 ? "wrong_format" : "api_error";
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category,
        message:
          category === "wrong_format"
            ? `This endpoint does not expose GET ${modelsUrl} (HTTP ${status}). You can still add model IDs manually.`
            : `Endpoint returned HTTP ${status}${detail ? `: ${detail}` : "."}`,
      };
    }
    const parsed = parseModelsBody(body, apiKey);
    if (parsed === null) {
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category: "wrong_format",
        message: `GET ${modelsUrl} returned an unexpected response shape. You can still add model IDs manually.`,
      };
    }
    return {
      ok: true,
      normalizedBaseUrl,
      models: parsed,
    };
  });

  const listModels = Effect.fn("CustomApiService.listModels")(function* (
    input: ProviderCustomApiListModelsInput,
  ): Effect.fn.Return<ProviderCustomApiListModelsResult, ProviderCustomApiError> {
    const normalizedBaseUrl = normalizeCustomApiBaseUrl(input.baseUrl);
    if (normalizedBaseUrl === null) {
      return {
        ok: false,
        models: [],
        category: "invalid_config",
        message:
          "Enter a valid http:// or https:// base URL without credentials or query parameters.",
      };
    }
    const keyResult = yield* resolveApiKey({
      driver: input.driver,
      normalizedBaseUrl,
      apiKey: input.apiKey,
      instanceId: input.instanceId,
    });
    if (keyResult._tag === "error") {
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category: "invalid_config",
        message: keyResult.message,
      };
    }
    return yield* fetchModelsFromEndpoint(input.driver, normalizedBaseUrl, keyResult.apiKey);
  });

  const testConnection = Effect.fn("CustomApiService.testConnection")(function* (
    input: ProviderCustomApiTestConnectionInput,
  ): Effect.fn.Return<ProviderCustomApiTestConnectionResult, ProviderCustomApiError> {
    const normalizedBaseUrl = normalizeCustomApiBaseUrl(input.baseUrl);
    if (normalizedBaseUrl === null) {
      return {
        ok: false,
        category: "invalid_config",
        message:
          "Enter a valid http:// or https:// base URL without credentials or query parameters.",
      };
    }
    const keyResult = yield* resolveApiKey({
      driver: input.driver,
      normalizedBaseUrl,
      apiKey: input.apiKey,
      instanceId: input.instanceId,
    });
    if (keyResult._tag === "error") {
      return {
        ok: false,
        normalizedBaseUrl,
        category: "invalid_config",
        message: keyResult.message,
      };
    }
    const apiKey = keyResult.apiKey;

    // Best-effort model list check: fails fast on unreachable/TLS/timeout/auth, tolerates missing /v1/models.
    const modelsResult = yield* fetchModelsFromEndpoint(input.driver, normalizedBaseUrl, apiKey);
    if (
      !modelsResult.ok &&
      (modelsResult.category === "unreachable" ||
        modelsResult.category === "timeout" ||
        modelsResult.category === "tls" ||
        modelsResult.category === "auth_rejected")
    ) {
      return {
        ok: false,
        normalizedBaseUrl,
        category: modelsResult.category,
        message: modelsResult.message ?? "Connection check failed.",
      };
    }

    const endpointPath = expectedEndpointPath(input.driver);
    const generationUrl = `${normalizedBaseUrl}${endpointPath}`;
    const payload =
      input.driver === "claudeAgent"
        ? {
            model: input.model,
            max_tokens: 1,
            messages: [{ role: "user", content: "hi" }],
          }
        : {
            model: input.model,
            max_output_tokens: 16,
            input: "hi",
          };
    const request = withAuthHeaders(
      HttpClientRequest.post(generationUrl).pipe(HttpClientRequest.bodyJsonUnsafe(payload)),
      input.driver,
      apiKey,
    );
    const outcome = yield* executeJsonRequest(
      request,
      TEST_GENERATE_TIMEOUT,
      MAX_GENERATION_BODY_BYTES,
      normalizedBaseUrl,
    );
    if (outcome._tag === "error") {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: outcome.category,
        message: outcome.message,
      };
    }

    const { status, body, bodyTooLarge } = outcome;
    const apiError = extractApiError(body);
    const detail = sanitizeDetail(apiError.message, apiKey);

    if (status === 401 || status === 403) {
      return {
        ok: false,
        normalizedBaseUrl,
        category: "auth_rejected",
        message: detail
          ? `API key was rejected (HTTP ${status}): ${detail}`
          : `API key was rejected (HTTP ${status}).`,
      };
    }

    if (bodyTooLarge) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: "wrong_format",
        message: `POST ${generationUrl} response exceeded the 1 MiB size limit.`,
      };
    }

    if (isModelNotFoundError(status, apiError, input.model)) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: "model_not_found",
        message: detail
          ? `Model '${input.model}' is not available on this endpoint: ${detail}`
          : `Model '${input.model}' is not available on this endpoint.`,
      };
    }

    if (status === 404 || status === 405 || status === 501) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: "wrong_format",
        message: `Endpoint does not appear to speak the ${expectedFormatLabel(input.driver)} (expected POST ${generationUrl}, got HTTP ${status}).`,
      };
    }

    if (status < 200 || status >= 300) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: "api_error",
        message: `POST ${generationUrl} returned HTTP ${status}${detail ? `: ${detail}` : "."}`,
      };
    }

    const validated = validateGenerationResponse(input.driver, body, apiKey, generationUrl);
    if (!validated.ok) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: validated.category,
        message: validated.message,
      };
    }

    return {
      ok: true,
      normalizedBaseUrl,
      testedModel: input.model,
      ...(modelsResult.ok ? { models: modelsResult.models } : {}),
      message: `Connected to ${normalizedBaseUrl} using ${input.model}.`,
    };
  });

  return CustomApiService.of({ listModels, testConnection });
});

export const layerRaw = Layer.effect(CustomApiService, make);

export const layer = layerRaw.pipe(Layer.provide(SecretResolverLayer.layer));
