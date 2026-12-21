import { describe, expect, it } from "vite-plus/test";

import {
  buildInitialProviderInstanceConfig,
  pickUnusedProviderAccentColor,
  resolveWizardNavigation,
} from "./AddProviderInstanceDialog.logic";

describe("resolveWizardNavigation", () => {
  const invalidId = { instanceIdError: "Instance ID is required." };

  // regression: #2813 the wizard advanced past an invalid instance id
  it("blocks Next from Identity to Config while the instance id is invalid", () => {
    expect(resolveWizardNavigation(1, 2, 3, invalidId)).toEqual({
      kind: "blocked",
      step: 1,
      error: "Instance ID is required.",
    });
  });
});

describe("multi-account defaults", () => {
  it("picks an unused accent color among sibling instances of the same driver", () => {
    const color = pickUnusedProviderAccentColor(
      {
        claudeAgent: { driver: "claudeAgent", accentColor: "#2563eb" },
        codex: { driver: "codex", accentColor: "#7c3aed" },
      },
      "claudeAgent",
    );
    expect(color).toBe("#7c3aed");
  });

  it("defaults Claude and Codex accounts without custom home paths to shared shadow isolation unless locked or unsupported", () => {
    expect(buildInitialProviderInstanceConfig("claudeAgent", undefined)).toEqual({
      isolationMode: "shared",
    });
    expect(buildInitialProviderInstanceConfig("codex", undefined)).toEqual({
      setupMode: "existing",
      isolationMode: "shared",
    });
    expect(
      buildInitialProviderInstanceConfig("claudeAgent", { homePath: "~/.claude-custom" }),
    ).toEqual({
      homePath: "~/.claude-custom",
    });
    expect(
      buildInitialProviderInstanceConfig(
        "claudeAgent",
        { isolationMode: "shared" },
        { isolationLocked: true },
      ),
    ).toEqual({});
    expect(
      buildInitialProviderInstanceConfig(
        "codex",
        { isolationMode: "shared" },
        { supportsManagedIsolation: false },
      ),
    ).toEqual({
      setupMode: "existing",
    });
  });
});
