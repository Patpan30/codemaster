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
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";

const LIST_MODELS_TIMEOUT = Duration.seconds(10);
const TEST_GENERATE_TIMEOUT = Duration.seconds(15);
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_ERROR_DETAIL_LENGTH = 300;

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
  error: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      code: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.optional(Schema.String),
    }),
  ),
  message: Schema.optional(Schema.String),
});
const decodeApiErrorEnvelope = Schema.decodeUnknownOption(ApiErrorEnvelope);

const ClaudeMessagesResponse = Schema.Struct({
  type: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Array(Schema.Unknown)),
  choices: Schema.optional(Schema.Unknown),
});
const decodeClaudeMessagesResponse = Schema.decodeUnknownOption(ClaudeMessagesResponse);

const CodexResponsesResponse = Schema.Struct({
  object: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Array(Schema.Unknown)),
  output_text: Schema.optional(Schema.String),
  choices: Schema.optional(Schema.Unknown),
});
const decodeCodexResponsesResponse = Schema.decodeUnknownOption(CodexResponsesResponse);

function truncateDetail(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_ERROR_DETAIL_LENGTH
    ? `${trimmed.slice(0, MAX_ERROR_DETAIL_LENGTH)}…`
    : trimmed;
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
  if (code === "model_not_found" || code === "invalid_model") return true;
  if (
    (status === 404 || status === 400) &&
    (type === "not_found_error" || type === "invalid_request_error") &&
    (msg.includes("model") || msg.includes(model.toLowerCase()))
  ) {
    return true;
  }
  if (
    status === 404 &&
    msg.includes("model") &&
    (msg.includes("not found") || msg.includes("does not exist") || msg.includes("unavailable"))
  ) {
    return true;
  }
  return false;
}

function parseModelsBody(body: unknown): ReadonlyArray<ProviderCustomApiModel> | null {
  const decoded = decodeModelListResponse(body);
  if (Option.isNone(decoded)) return null;
  const deduped = new Map<string, ProviderCustomApiModel>();
  for (const entry of decoded.value.data) {
    const id = entry.id.trim();
    if (!id) continue;
    const name = entry.display_name?.trim() || entry.name?.trim() || id;
    if (!deduped.has(id)) {
      deduped.set(id, { id, name });
    }
  }
  return [...deduped.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function isValidGenerationResponse(driver: ProviderCustomApiDriver, body: unknown): boolean {
  if (driver === "claudeAgent") {
    const parsed = decodeClaudeMessagesResponse(body);
    if (Option.isNone(parsed)) return false;
    if (parsed.value.choices !== undefined && parsed.value.type !== "message") return false;
    return parsed.value.type === "message" || Array.isArray(parsed.value.content);
  }
  const parsed = decodeCodexResponsesResponse(body);
  if (Option.isNone(parsed)) return false;
  if (parsed.value.choices !== undefined && parsed.value.object !== "response") return false;
  return (
    parsed.value.object === "response" ||
    Array.isArray(parsed.value.output) ||
    typeof parsed.value.output_text === "string"
  );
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

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;

  const resolveApiKey = Effect.fn("CustomApiService.resolveApiKey")(function* (input: {
    readonly driver: ProviderCustomApiDriver;
    readonly normalizedBaseUrl: string;
    readonly apiKey: SettingsSecretValue | undefined;
    readonly instanceId: ProviderCustomApiListModelsInput["instanceId"];
  }): Effect.fn.Return<string, ProviderCustomApiError> {
    const shouldReadStored =
      input.apiKey === undefined || input.apiKey === "" || input.apiKey === SECRET_REDACTED;
    let candidate: SettingsSecretValue = input.apiKey ?? "";
    if (shouldReadStored && input.instanceId !== undefined) {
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
        // Only send the stored key back to the same base URL it was saved for.
        if (savedBase === input.normalizedBaseUrl) {
          const savedKey = config.customApiKey;
          if (typeof savedKey === "string" || isSecretReference(savedKey)) {
            candidate = savedKey;
          }
        }
      }
    }
    if (candidate === SECRET_REDACTED) return "";
    if (isSecretReference(candidate)) {
      return yield* requireSettingsSecret(secretResolver, candidate).pipe(
        Effect.mapError(
          (error) =>
            new ProviderCustomApiError({
              category: "invalid_config",
              detail: error.message,
            }),
        ),
      );
    }
    return candidate.trim();
  });

  const executeRequest = Effect.fn("CustomApiService.executeRequest")(function* (
    request: HttpClientRequest.HttpClientRequest,
    timeout: Duration.Duration,
    baseUrl: string,
  ): Effect.fn.Return<
    | { readonly _tag: "ok"; readonly response: HttpClientResponse.HttpClientResponse }
    | {
        readonly _tag: "error";
        readonly category: ProviderCustomApiFailureCategory;
        readonly message: string;
      }
  > {
    const result = yield* http.execute(request).pipe(
      // Never follow redirects so credentials cannot be forwarded to another origin.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.timeoutOption(timeout),
      Effect.result,
    );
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
    return { _tag: "ok", response: result.success.value };
  });

  const fetchModelsFromEndpoint = Effect.fn("CustomApiService.fetchModelsFromEndpoint")(function* (
    driver: ProviderCustomApiDriver,
    normalizedBaseUrl: string,
    apiKey: string,
  ): Effect.fn.Return<ProviderCustomApiListModelsResult> {
    const modelsUrl = `${normalizedBaseUrl}/v1/models`;
    const request = withAuthHeaders(HttpClientRequest.get(modelsUrl), driver, apiKey);
    const outcome = yield* executeRequest(request, LIST_MODELS_TIMEOUT, normalizedBaseUrl);
    if (outcome._tag === "error") {
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category: outcome.category,
        message: outcome.message,
      };
    }
    const { response } = outcome;
    const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
    if (response.status === 401 || response.status === 403) {
      const detail = truncateDetail(extractApiError(body).message);
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category: "auth_rejected",
        message: detail
          ? `API key was rejected (HTTP ${response.status}): ${detail}`
          : `API key was rejected (HTTP ${response.status}).`,
      };
    }
    if (response.status < 200 || response.status >= 300) {
      const detail = truncateDetail(extractApiError(body).message);
      const category: ProviderCustomApiFailureCategory =
        response.status === 404 || response.status === 405 || response.status === 501
          ? "wrong_format"
          : "api_error";
      return {
        ok: false,
        normalizedBaseUrl,
        models: [],
        category,
        message:
          category === "wrong_format"
            ? `This endpoint does not expose GET ${modelsUrl} (HTTP ${response.status}). You can still add model IDs manually.`
            : `Endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : "."}`,
      };
    }
    const parsed = parseModelsBody(body);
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
    const apiKey = yield* resolveApiKey({
      driver: input.driver,
      normalizedBaseUrl,
      apiKey: input.apiKey,
      instanceId: input.instanceId,
    });
    return yield* fetchModelsFromEndpoint(input.driver, normalizedBaseUrl, apiKey);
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
    const apiKey = yield* resolveApiKey({
      driver: input.driver,
      normalizedBaseUrl,
      apiKey: input.apiKey,
      instanceId: input.instanceId,
    });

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
    const outcome = yield* executeRequest(request, TEST_GENERATE_TIMEOUT, normalizedBaseUrl);
    if (outcome._tag === "error") {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: outcome.category,
        message: outcome.message,
      };
    }

    const { response } = outcome;
    const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
    const apiError = extractApiError(body);
    const detail = truncateDetail(apiError.message);

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        normalizedBaseUrl,
        category: "auth_rejected",
        message: detail
          ? `API key was rejected (HTTP ${response.status}): ${detail}`
          : `API key was rejected (HTTP ${response.status}).`,
      };
    }

    if (isModelNotFoundError(response.status, apiError, input.model)) {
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

    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: "wrong_format",
        message: `Endpoint does not appear to speak the ${expectedFormatLabel(input.driver)} (expected POST ${generationUrl}, got HTTP ${response.status}).`,
      };
    }

    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: "api_error",
        message: `POST ${generationUrl} returned HTTP ${response.status}${detail ? `: ${detail}` : "."}`,
      };
    }

    if (!isValidGenerationResponse(input.driver, body)) {
      return {
        ok: false,
        normalizedBaseUrl,
        ...(modelsResult.ok ? { models: modelsResult.models } : {}),
        category: "wrong_format",
        message: `POST ${generationUrl} did not return a valid ${expectedFormatLabel(input.driver)} response.`,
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
