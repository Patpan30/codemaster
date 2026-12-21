import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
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
) {
  const httpLayer = Layer.succeed(HttpClient.HttpClient, HttpClient.make(responder));
  const secretsLayer = Layer.succeed(
    SecretResolver.SecretResolver,
    SecretResolver.SecretResolver.of({
      label: (provider) => Effect.succeed(provider),
      read: (refs) => Effect.succeed(refs.map(() => undefined)),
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
      const notFoundService = yield* CustomApiService.CustomApiService.pipe(
        Effect.provide(
          makeTestLayer((request) =>
            Effect.succeed(jsonResponse(request, 404, { message: "Route not found" })),
          ),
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
                    error: {
                      type: "not_found_error",
                      code: "model_not_found",
                      message: "model: nonexistent-model not found",
                    },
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
});
