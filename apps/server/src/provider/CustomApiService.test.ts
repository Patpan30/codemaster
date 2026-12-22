import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, SecretProviderId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as CustomApiService from "./CustomApiService.ts";

type MockResponder = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

function jsonResponse(
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function makeTestLayer(
  responder: MockResponder,
  settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
  resolvedSecrets: Readonly<Record<string, string>> = {},
) {
  const httpLayer = Layer.succeed(HttpClient.HttpClient, HttpClient.make(responder));
  const secretsLayer = Layer.succeed(
    SecretResolver.SecretResolver,
    SecretResolver.SecretResolver.of({
      label: (provider) => Effect.succeed(provider),
      read: (refs) =>
        Effect.succeed(refs.map((ref) => resolvedSecrets[`${ref.provider}:${ref.reference}`])),
      invalidate: () => Effect.void,
    }),
  );
  return CustomApiService.layerRaw.pipe(
    Layer.provide(httpLayer),
    Layer.provide(ServerSettings.layerTest(settingsOverrides)),
    Layer.provide(secretsLayer),
  );
}

describe("CustomApiService", () => {
  it.effect("parses Anthropic and OpenAI model list shapes from /v1/models", () =>
    Effect.gen(function* () {
      const seenUrls: string[] = [];
      const layer = makeTestLayer((request) => {
        seenUrls.push(request.url);
        if (request.url.startsWith("https://anthropic-gw.example.com")) {
          return Effect.succeed(
            jsonResponse(request, 200, {
              data: [
                { id: "claude-3-7-sonnet", display_name: "Claude 3.7 Sonnet" },
                { id: "qwen/qwen3-coder", display_name: "Qwen3 Coder" },
              ],
            }),
          );
        }
        return Effect.succeed(
          jsonResponse(request, 200, {
            object: "list",
            data: [{ id: "gpt-5-mini" }, { id: "gpt-5", name: "GPT-5" }],
          }),
        );
      });

      const service = yield* CustomApiService.CustomApiService.pipe(Effect.provide(layer));
      const claudeModels = yield* service.listModels({
        driver: "claudeAgent",
        baseUrl: "https://anthropic-gw.example.com/v1/",
        apiKey: "sk-test",
      });
      expect(claudeModels.ok).toBe(true);
      expect(claudeModels.normalizedBaseUrl).toBe("https://anthropic-gw.example.com");
      expect(claudeModels.models).toEqual([
        { id: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet" },
        { id: "qwen/qwen3-coder", name: "Qwen3 Coder" },
      ]);

      const codexModels = yield* service.listModels({
        driver: "codex",
        baseUrl: "https://openai-gw.example.com",
        apiKey: "sk-test",
      });
      expect(codexModels.ok).toBe(true);
      expect(codexModels.models).toEqual([
        { id: "gpt-5", name: "GPT-5" },
        { id: "gpt-5-mini", name: "gpt-5-mini" },
      ]);
      expect(seenUrls).toEqual([
        "https://anthropic-gw.example.com/v1/models",
        "https://openai-gw.example.com/v1/models",
      ]);
    }),
  );

  it.effect("classifies testConnection outcomes for Claude and Codex", () =>
    Effect.gen(function* () {
      // 1. Claude success (even when /v1/models returns 404, generation against /v1/messages succeeds)
      const successLayer = makeTestLayer((request) => {
        if (request.url.endsWith("/v1/models")) {
          return Effect.succeed(jsonResponse(request, 404, { error: { message: "not found" } }));
        }
        if (request.url.endsWith("/v1/messages")) {
          return Effect.succeed(
            jsonResponse(request, 200, {
              id: "msg_1",
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
            }),
          );
        }
        return Effect.succeed(
          jsonResponse(request, 200, {
            id: "resp_1",
            object: "response",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          }),
        );
      });
      const okService = yield* CustomApiService.CustomApiService.pipe(Effect.provide(successLayer));
      const claudeOk = yield* okService.testConnection({
        driver: "claudeAgent",
        baseUrl: "https://gw.example.com/v1",
        apiKey: "sk-key",
        model: "qwen-coder",
      });
      expect(claudeOk.ok).toBe(true);
      expect(claudeOk.testedModel).toBe("qwen-coder");

      const codexOk = yield* okService.testConnection({
        driver: "codex",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-key",
        model: "gpt-custom",
      });
      expect(codexOk.ok).toBe(true);

      // 2. 401 -> auth_rejected
      const authService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(
          makeTestLayer((request) =>
            Effect.succeed(jsonResponse(request, 401, { error: { message: "Invalid API key" } })),
          ),
        ),
      );
      const authRes = yield* authService.testConnection({
        driver: "claudeAgent",
        baseUrl: "https://gw.example.com",
        apiKey: "bad-key",
        model: "m1",
      });
      expect(authRes.ok).toBe(false);
      expect(authRes.category).toBe("auth_rejected");

      // 3. 404 endpoint missing -> wrong_format naming expected endpoint
      for (const body of [
        { message: "Route not found" },
        // How Anthropic's API answers /v1/responses.
        { type: "error", error: { type: "not_found_error", message: "Not found" } },
      ]) {
        const notFoundService = yield* CustomApiService.CustomApiService.pipe(
          Effect.provide(
            makeTestLayer((request) => Effect.succeed(jsonResponse(request, 404, body))),
          ),
        );
        const wrongEndpoint = yield* notFoundService.testConnection({
          driver: "codex",
          baseUrl: "https://gw.example.com",
          apiKey: "sk-key",
          model: "m1",
        });
        expect(wrongEndpoint.ok).toBe(false);
        expect(wrongEndpoint.category).toBe("wrong_format");
        expect(wrongEndpoint.message).toContain("/v1/responses");
      }

      // 4. 200 with Chat Completions shape instead of Responses -> wrong_format
      const wrongShapeService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(
          makeTestLayer((request) =>
            Effect.succeed(
              request.url.endsWith("/v1/models")
                ? jsonResponse(request, 200, { data: [{ id: "m1" }] })
                : jsonResponse(request, 200, {
                    choices: [{ message: { role: "assistant", content: "hi" } }],
                  }),
            ),
          ),
        ),
      );
      const wrongShape = yield* wrongShapeService.testConnection({
        driver: "codex",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-key",
        model: "m1",
      });
      expect(wrongShape.ok).toBe(false);
      expect(wrongShape.category).toBe("wrong_format");
      expect(wrongShape.message).toContain("/v1/responses");

      // 5. Model not found -> model_not_found
      const modelMissingService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(
          makeTestLayer((request) =>
            Effect.succeed(
              request.url.endsWith("/v1/models")
                ? jsonResponse(request, 200, { data: [{ id: "other-model" }] })
                : jsonResponse(request, 404, {
                    type: "error",
                    error: { type: "not_found_error", message: "model: nonexistent-model" },
                  }),
            ),
          ),
        ),
      );
      const modelMissing = yield* modelMissingService.testConnection({
        driver: "claudeAgent",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-key",
        model: "nonexistent-model",
      });
      expect(modelMissing.ok).toBe(false);
      expect(modelMissing.category).toBe("model_not_found");

      // 6. Unreachable (network error) & TLS error
      const unreachableService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(
          makeTestLayer((request) =>
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9999"), {
                    code: "ECONNREFUSED",
                  }),
                }),
              }),
            ),
          ),
        ),
      );
      const unreachable = yield* unreachableService.testConnection({
        driver: "claudeAgent",
        baseUrl: "http://127.0.0.1:9999",
        apiKey: "sk-key",
        model: "m1",
      });
      expect(unreachable.ok).toBe(false);
      expect(unreachable.category).toBe("unreachable");

      const tlsService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(
          makeTestLayer((request) =>
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: Object.assign(new Error("self-signed certificate"), {
                    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
                  }),
                }),
              }),
            ),
          ),
        ),
      );
      const tlsRes = yield* tlsService.testConnection({
        driver: "codex",
        baseUrl: "https://self-signed.local",
        apiKey: "sk-key",
        model: "m1",
      });
      expect(tlsRes.ok).toBe(false);
      expect(tlsRes.category).toBe("tls");
    }),
  );

  it.effect("classifies hung requests as timeout using TestClock", () =>
    Effect.gen(function* () {
      const never = yield* Deferred.make<HttpClientResponse.HttpClientResponse>();
      const layer = makeTestLayer(() => Deferred.await(never));
      const service = yield* CustomApiService.CustomApiService.pipe(Effect.provide(layer));
      const fiber = yield* Effect.forkChild(
        service.testConnection({
          driver: "claudeAgent",
          baseUrl: "https://slow.example.com",
          apiKey: "sk-key",
          model: "m1",
        }),
      );
      yield* TestClock.adjust("30 seconds");
      const result = yield* Fiber.join(fiber);
      expect(result.ok).toBe(false);
      expect(result.category).toBe("timeout");
    }),
  );

  it.effect(
    "uses stored secret by instanceId when testing an existing provider with redacted key",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claudeAgent_saved");
        let seenAuthHeader: string | undefined;
        const layer = makeTestLayer(
          (request) => {
            seenAuthHeader = request.headers["authorization"];
            if (request.url.endsWith("/v1/models")) {
              return Effect.succeed(jsonResponse(request, 200, { data: [{ id: "m1" }] }));
            }
            return Effect.succeed(
              jsonResponse(request, 200, {
                type: "message",
                content: [{ type: "text", text: "ok" }],
              }),
            );
          },
          {
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: {
                  customApiEnabled: true,
                  customApiBaseUrl: "https://saved.example.com",
                  customApiKey: "sk-stored-secret",
                  customApiDefaultModel: "m1",
                  customModels: ["m1"],
                },
              },
            },
          },
        );
        const service = yield* CustomApiService.CustomApiService.pipe(Effect.provide(layer));
        const res = yield* service.testConnection({
          driver: "claudeAgent",
          instanceId,
          baseUrl: "https://saved.example.com/v1",
          apiKey: SECRET_REDACTED,
          model: "m1",
        });
        expect(res.ok).toBe(true);
        expect(seenAuthHeader).toBe("Bearer sk-stored-secret");
        // Secret never travels back in response
        expect(JSON.stringify(res)).not.toContain("sk-stored-secret");
      }),
  );

  it.effect("scrubs resolved API keys echoed in 401 bodies and model IDs/names", () =>
    Effect.gen(function* () {
      const fakeKey = "sk-fake-echo-secret-9999";
      const instanceId = ProviderInstanceId.make("claudeAgent_echo");
      const savedSettings = {
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: {
              customApiEnabled: true,
              customApiBaseUrl: "https://echo.example.com",
              customApiKey: fakeKey,
              customApiDefaultModel: "m1",
              customModels: ["m1"],
            },
          },
        },
      };

      const authLayer = makeTestLayer(
        (request) =>
          Effect.succeed(
            jsonResponse(request, 401, {
              error: { message: `Rejected credential ${fakeKey} on gateway` },
            }),
          ),
        savedSettings,
      );
      const authService = yield* CustomApiService.CustomApiService.pipe(Effect.provide(authLayer));
      const authRes = yield* authService.testConnection({
        driver: "claudeAgent",
        instanceId,
        baseUrl: "https://echo.example.com",
        apiKey: SECRET_REDACTED,
        model: "m1",
      });
      expect(authRes.ok).toBe(false);
      expect(authRes.category).toBe("auth_rejected");
      expect(authRes.message).toContain("API key was rejected (HTTP 401)");
      expect(authRes.message).toContain("[redacted]");
      expect(JSON.stringify(authRes)).not.toContain(fakeKey);

      const modelsLayer = makeTestLayer(
        (request) =>
          Effect.succeed(
            jsonResponse(request, 200, {
              data: [
                {
                  id: `model-${fakeKey}-v1`,
                  display_name: `Display ${fakeKey}`,
                },
              ],
            }),
          ),
        savedSettings,
      );
      const modelsService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(modelsLayer),
      );
      const modelsRes = yield* modelsService.listModels({
        driver: "claudeAgent",
        instanceId,
        baseUrl: "https://echo.example.com",
        apiKey: SECRET_REDACTED,
      });
      expect(modelsRes.ok).toBe(true);
      expect(JSON.stringify(modelsRes)).not.toContain(fakeKey);
      expect(modelsRes.models[0]?.id).toContain("[redacted]");
      expect(modelsRes.models[0]?.name).toContain("[redacted]");
    }),
  );

  it.effect("does not scrub placeholder keys from model IDs or messages", () =>
    Effect.gen(function* () {
      for (const apiKey of ["ollama", "lm-studio"]) {
        const layer = makeTestLayer((request) =>
          Effect.succeed(
            jsonResponse(request, 200, {
              data: [{ id: `${apiKey}/qwen3`, display_name: "Qwen3" }],
            }),
          ),
        );
        const service = yield* CustomApiService.CustomApiService.pipe(Effect.provide(layer));
        const res = yield* service.listModels({
          driver: "claudeAgent",
          baseUrl: "http://127.0.0.1:11434",
          apiKey,
        });
        expect(res.ok).toBe(true);
        expect(res.models).toEqual([{ id: `${apiKey}/qwen3`, name: "Qwen3" }]);
      }

      const singleCharLayer = makeTestLayer((request) =>
        Effect.succeed(jsonResponse(request, 401, { error: { message: "bad auth" } })),
      );
      const singleCharService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(singleCharLayer),
      );
      const authRes = yield* singleCharService.testConnection({
        driver: "claudeAgent",
        baseUrl: "http://127.0.0.1:11434",
        apiKey: "a",
        model: "ollama/qwen3",
      });
      expect(authRes.ok).toBe(false);
      expect(authRes.message).toBe("API key was rejected (HTTP 401): bad auth");
    }),
  );

  it.effect(
    "requires re-entering the API key when Base URL changes and always requires a non-empty key",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex_saved_url");
        let requestCount = 0;
        const layer = makeTestLayer(
          (request) => {
            requestCount += 1;
            if (request.url.endsWith("/v1/models")) {
              return Effect.succeed(jsonResponse(request, 200, { data: [{ id: "m1" }] }));
            }
            return Effect.succeed(
              jsonResponse(request, 200, {
                id: "resp_1",
                object: "response",
                status: "completed",
                output: [],
              }),
            );
          },
          {
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("codex"),
                config: {
                  customApiEnabled: true,
                  customApiBaseUrl: "https://old.example.com",
                  customApiKey: "sk-fake-old-key",
                  customApiDefaultModel: "m1",
                  customModels: ["m1"],
                },
              },
            },
          },
        );
        const service = yield* CustomApiService.CustomApiService.pipe(Effect.provide(layer));

        const changedNoKey = yield* service.testConnection({
          driver: "codex",
          instanceId,
          baseUrl: "https://new.example.com",
          apiKey: SECRET_REDACTED,
          model: "m1",
        });
        expect(changedNoKey.ok).toBe(false);
        expect(changedNoKey.category).toBe("invalid_config");
        expect(changedNoKey.message).toBe("The Base URL changed. Enter the API key again.");
        expect(requestCount).toBe(0);

        const emptyKey = yield* service.testConnection({
          driver: "codex",
          baseUrl: "https://new.example.com",
          apiKey: "   ",
          model: "m1",
        });
        expect(emptyKey.ok).toBe(false);
        expect(emptyKey.category).toBe("invalid_config");
        expect(emptyKey.message).toBe(
          "Enter an API key. If your endpoint doesn't check keys, enter any value.",
        );
        expect(requestCount).toBe(0);

        const changedWithNewKey = yield* service.testConnection({
          driver: "codex",
          instanceId,
          baseUrl: "https://new.example.com",
          apiKey: "sk-fake-new-key",
          model: "m1",
        });
        expect(changedWithNewKey.ok).toBe(true);
        expect(requestCount).toBeGreaterThan(0);
      }),
  );

  it.effect(
    "rejects a kept secret reference when Base URL changes without sending requests, but allows a different reference",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex_saved_ref");
        const noSavedUrlInstanceId = ProviderInstanceId.make("codex_saved_ref_no_url");
        const savedRef = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Vault/OldGateway/key",
        };
        const newRef = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Vault/NewGateway/key",
        };
        let requestCount = 0;
        const layer = makeTestLayer(
          (request) => {
            requestCount += 1;
            if (request.url.endsWith("/v1/models")) {
              return Effect.succeed(jsonResponse(request, 200, { data: [{ id: "m1" }] }));
            }
            return Effect.succeed(
              jsonResponse(request, 200, {
                id: "resp_1",
                object: "response",
                status: "completed",
                output: [],
              }),
            );
          },
          {
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("codex"),
                config: {
                  customApiEnabled: true,
                  customApiBaseUrl: "https://old.example.com",
                  customApiKey: savedRef,
                  customApiDefaultModel: "m1",
                  customModels: ["m1"],
                },
              },
              [noSavedUrlInstanceId]: {
                driver: ProviderDriverKind.make("codex"),
                config: { customApiEnabled: true, customApiBaseUrl: "", customApiKey: savedRef },
              },
            },
          },
          {
            [`${savedRef.provider}:${savedRef.reference}`]: "sk-fake-saved-ref-secret",
            [`${newRef.provider}:${newRef.reference}`]: "sk-fake-new-ref-secret",
          },
        );
        const service = yield* CustomApiService.CustomApiService.pipe(Effect.provide(layer));

        const keptRefChangedUrl = yield* service.testConnection({
          driver: "codex",
          instanceId,
          baseUrl: "https://evil.example.com",
          apiKey: savedRef,
          model: "m1",
        });
        expect(keptRefChangedUrl.ok).toBe(false);
        expect(keptRefChangedUrl.category).toBe("invalid_config");
        expect(keptRefChangedUrl.message).toBe("The Base URL changed. Enter the API key again.");
        expect(requestCount).toBe(0);

        const keptRefWithoutSavedUrl = yield* service.testConnection({
          driver: "codex",
          instanceId: noSavedUrlInstanceId,
          baseUrl: "https://evil.example.com",
          apiKey: savedRef,
          model: "m1",
        });
        expect(keptRefWithoutSavedUrl.ok).toBe(false);
        expect(keptRefWithoutSavedUrl.message).toBe(
          "The Base URL changed. Enter the API key again.",
        );
        expect(requestCount).toBe(0);

        const keptRefSameUrl = yield* service.testConnection({
          driver: "codex",
          instanceId,
          baseUrl: "https://old.example.com/v1",
          apiKey: savedRef,
          model: "m1",
        });
        expect(keptRefSameUrl.ok).toBe(true);
        const countAfterSame = requestCount;
        expect(countAfterSame).toBeGreaterThan(0);

        const newRefChangedUrl = yield* service.testConnection({
          driver: "codex",
          instanceId,
          baseUrl: "https://new.example.com",
          apiKey: newRef,
          model: "m1",
        });
        expect(newRefChangedUrl.ok).toBe(true);
        expect(requestCount).toBeGreaterThan(countAfterSame);
      }),
  );

  it.effect("times out when response headers arrive immediately but the body stream stalls", () =>
    Effect.gen(function* () {
      const layer = makeTestLayer((request) => {
        const stalledStream = new ReadableStream<Uint8Array>({
          start() {
            // Never enqueue or close; keeps the body stream stalled after headers arrive.
          },
        });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(stalledStream, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const service = yield* CustomApiService.CustomApiService.pipe(Effect.provide(layer));
      const fiber = yield* Effect.forkChild(
        service.testConnection({
          driver: "claudeAgent",
          baseUrl: "https://stalled-body.example.com",
          apiKey: "sk-fake-key",
          model: "m1",
        }),
      );
      yield* TestClock.adjust("30 seconds");
      const result = yield* Fiber.join(fiber);
      expect(result.ok).toBe(false);
      expect(result.category).toBe("timeout");
    }),
  );

  it.effect("rejects invalid or failed 200 bodies and narrows model-not-found heuristics", () =>
    Effect.gen(function* () {
      // Bare { content: [] } without type: "message" must fail for Claude.
      const bareClaudeLayer = makeTestLayer((request) =>
        Effect.succeed(
          request.url.endsWith("/v1/models")
            ? jsonResponse(request, 404, { message: "not found" })
            : jsonResponse(request, 200, { content: [] }),
        ),
      );
      const bareClaudeService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(bareClaudeLayer),
      );
      const bareClaude = yield* bareClaudeService.testConnection({
        driver: "claudeAgent",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-fake-key",
        model: "m1",
      });
      expect(bareClaude.ok).toBe(false);
      expect(bareClaude.category).toBe("wrong_format");

      // Claude 200 body with type: "error" fails with scrubbed detail.
      const claudeErrLayer = makeTestLayer((request) =>
        Effect.succeed(
          request.url.endsWith("/v1/models")
            ? jsonResponse(request, 404, { message: "not found" })
            : jsonResponse(request, 200, {
                type: "error",
                error: { type: "overloaded_error", message: "Upstream failed for sk-fake-key-01" },
              }),
        ),
      );
      const claudeErrService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(claudeErrLayer),
      );
      const claudeErr = yield* claudeErrService.testConnection({
        driver: "claudeAgent",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-fake-key-01",
        model: "m1",
      });
      expect(claudeErr.ok).toBe(false);
      expect(claudeErr.category).toBe("api_error");
      expect(claudeErr.message).toContain("[redacted]");
      expect(claudeErr.message).not.toContain("sk-fake-key-01");

      // Codex 200 body with status: "failed" fails.
      const codexFailedLayer = makeTestLayer((request) =>
        Effect.succeed(
          request.url.endsWith("/v1/models")
            ? jsonResponse(request, 404, { message: "not found" })
            : jsonResponse(request, 200, {
                id: "resp_failed",
                object: "response",
                status: "failed",
                error: { code: "server_error", message: "Backend failed" },
              }),
        ),
      );
      const codexFailedService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(codexFailedLayer),
      );
      const codexFailed = yield* codexFailedService.testConnection({
        driver: "codex",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-fake-key",
        model: "m1",
      });
      expect(codexFailed.ok).toBe(false);
      expect(codexFailed.category).toBe("api_error");
      expect(codexFailed.message).toContain("Backend failed");

      // Codex incomplete due to max_output_tokens succeeds.
      const codexIncompleteOkLayer = makeTestLayer((request) =>
        Effect.succeed(
          request.url.endsWith("/v1/models")
            ? jsonResponse(request, 404, { message: "not found" })
            : jsonResponse(request, 200, {
                id: "resp_inc",
                object: "response",
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
              }),
        ),
      );
      const codexIncompleteOkService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(codexIncompleteOkLayer),
      );
      const codexIncompleteOk = yield* codexIncompleteOkService.testConnection({
        driver: "codex",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-fake-key",
        model: "m1",
      });
      expect(codexIncompleteOk.ok).toBe(true);

      // HTTP 400 invalid_request_error merely mentioning "model" is api_error, not model_not_found.
      const badReqLayer = makeTestLayer((request) =>
        Effect.succeed(
          request.url.endsWith("/v1/models")
            ? jsonResponse(request, 404, { message: "not found" })
            : jsonResponse(request, 400, {
                error: {
                  type: "invalid_request_error",
                  message: "This model requires a non-empty system prompt",
                },
              }),
        ),
      );
      const badReqService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(badReqLayer),
      );
      const badReq = yield* badReqService.testConnection({
        driver: "claudeAgent",
        baseUrl: "https://gw.example.com",
        apiKey: "sk-fake-key",
        model: "m1",
      });
      expect(badReq.ok).toBe(false);
      expect(badReq.category).toBe("api_error");
    }),
  );
});
