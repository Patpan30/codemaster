import { describe, expect, it } from "vite-plus/test";
import {
  REDACTED_SECRET_PLACEHOLDER,
  buildCustomApiConfigBlob,
  customApiConnectionSignature,
  needsCustomApiConnectionTest,
  readCustomApiFormDraft,
  validateCustomApiDraft,
} from "./CustomApiSettingsForm.logic";

describe("CustomApiSettingsForm.logic", () => {
  it("reads redacted keys as configured without exposing plaintext", () => {
    const draft = readCustomApiFormDraft({
      customApiEnabled: true,
      customApiBaseUrl: "https://openrouter.ai/api",
      customApiKey: REDACTED_SECRET_PLACEHOLDER,
      customModels: ["claude-sonnet-4-6", "claude-haiku-4-5"],
      customApiDefaultModel: "claude-sonnet-4-6",
      customApiBackgroundModel: "claude-haiku-4-5",
    });

    expect(draft.apiKeyConfigured).toBe(true);
    expect(draft.apiKey).toBe("");
    expect(draft.models).toEqual(["claude-sonnet-4-6", "claude-haiku-4-5"]);
    expect(draft.defaultModel).toBe("claude-sonnet-4-6");
    expect(draft.backgroundModel).toBe("claude-haiku-4-5");
    expect(validateCustomApiDraft(draft)).toBeNull();
  });

  it("skips re-testing when only non-connection fields change on edit", () => {
    const saved = readCustomApiFormDraft({
      customApiEnabled: true,
      customApiBaseUrl: "https://openrouter.ai/api",
      customApiKey: REDACTED_SECRET_PLACEHOLDER,
      customModels: ["model-a", "model-b"],
      customApiDefaultModel: "model-a",
      customApiBackgroundModel: "",
    });

    expect(
      needsCustomApiConnectionTest({
        draft: { ...saved, backgroundModel: "model-b" },
        savedDraft: saved,
        lastPassedSignature: null,
      }),
    ).toBe(false);

    expect(
      needsCustomApiConnectionTest({
        draft: { ...saved, baseUrl: "https://other.example.com/v1" },
        savedDraft: saved,
        lastPassedSignature: null,
      }),
    ).toBe(true);

    const edited = { ...saved, baseUrl: "https://other.example.com/v1" };
    expect(
      needsCustomApiConnectionTest({
        draft: edited,
        savedDraft: saved,
        lastPassedSignature: customApiConnectionSignature(edited),
      }),
    ).toBe(false);
  });

  it("normalizes trailing /v1 and preserves redacted keys when building config", () => {
    const draft = readCustomApiFormDraft({
      customApiEnabled: true,
      customApiBaseUrl: "https://gateway.example.com/v1/",
      customApiKey: REDACTED_SECRET_PLACEHOLDER,
      customModels: ["qwen3-coder"],
      customApiDefaultModel: "qwen3-coder",
    });
    const config = buildCustomApiConfigBlob({
      driver: "codex",
      draft,
      existingConfig: { isolationMode: "shared" },
    });

    expect(config).toEqual({
      isolationMode: "shared",
      customApiEnabled: true,
      customApiBaseUrl: "https://gateway.example.com",
      customApiKey: REDACTED_SECRET_PLACEHOLDER,
      customModels: ["qwen3-coder"],
      customApiDefaultModel: "qwen3-coder",
    });
  });

  it("flags base_url_changed when editing Base URL without entering a new key", () => {
    const saved = readCustomApiFormDraft({
      customApiEnabled: true,
      customApiBaseUrl: "https://old.example.com",
      customApiKey: REDACTED_SECRET_PLACEHOLDER,
      customModels: ["m1"],
      customApiDefaultModel: "m1",
    });
    expect(validateCustomApiDraft({ ...saved, baseUrl: "https://new.example.com/v1" }, saved)).toBe(
      "base_url_changed",
    );
    expect(
      validateCustomApiDraft(
        {
          ...saved,
          baseUrl: "https://new.example.com/v1",
          apiKey: "sk-fake-new",
          apiKeyConfigured: false,
        },
        saved,
      ),
    ).toBeNull();

    const savedRef = { provider: "personal", reference: "op://Vault/Old/key" };
    const otherRef = { provider: "personal", reference: "op://Vault/New/key" };
    const savedWithRef = readCustomApiFormDraft({
      customApiEnabled: true,
      customApiBaseUrl: "https://old.example.com",
      customApiKey: savedRef,
      customModels: ["m1"],
      customApiDefaultModel: "m1",
    });
    expect(
      validateCustomApiDraft({ ...savedWithRef, baseUrl: "https://new.example.com" }, savedWithRef),
    ).toBe("base_url_changed");
    expect(
      validateCustomApiDraft(
        { ...savedWithRef, baseUrl: "https://old.example.com/v1/" },
        savedWithRef,
      ),
    ).toBeNull();
    expect(
      validateCustomApiDraft(
        { ...savedWithRef, baseUrl: "https://new.example.com", apiKey: otherRef as never },
        savedWithRef,
      ),
    ).toBeNull();
  });
});
