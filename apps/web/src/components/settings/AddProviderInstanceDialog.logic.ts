import { msg } from "gt-react";
import { normalizeProviderAccentColor } from "../../providerInstances";

const ACCOUNT_ACCENT_SWATCHES = [
  "#2563eb",
  "#7c3aed",
  "#059669",
  "#d97706",
  "#e11d48",
  "#0891b2",
  "#4f46e5",
  "#c026d3",
] as const;

export function pickUnusedProviderAccentColor(
  instances: Readonly<
    Record<
      string,
      { readonly driver?: string | undefined; readonly accentColor?: string | undefined }
    >
  >,
  driver: string,
): string {
  const used = new Set<string>();
  for (const instance of Object.values(instances)) {
    if (instance.driver !== driver) continue;
    const normalized = normalizeProviderAccentColor(instance.accentColor);
    if (normalized) used.add(normalized);
  }
  for (const swatch of ACCOUNT_ACCENT_SWATCHES) {
    if (!used.has(swatch)) return swatch;
  }
  return ACCOUNT_ACCENT_SWATCHES[used.size % ACCOUNT_ACCENT_SWATCHES.length]!;
}

export function supportsDirectWizardSignIn(driver: string): boolean {
  return (
    driver === "codex" ||
    driver === "claudeAgent" ||
    driver === "antigravity" ||
    driver === "cursor"
  );
}

export function supportsManagedAccountIsolation(driver: string): boolean {
  return driver === "codex" || driver === "claudeAgent";
}

export function supportsCustomApiSetup(driver: string): driver is "codex" | "claudeAgent" {
  return driver === "codex" || driver === "claudeAgent";
}

export function buildInitialProviderInstanceConfig(
  driver: string,
  configDraft: Readonly<Record<string, unknown>> | undefined,
  options?: {
    readonly supportsManagedIsolation?: boolean | undefined;
    readonly isolationLocked?: boolean | undefined;
  },
): Record<string, unknown> {
  const draft = { ...configDraft };
  if (driver === "codex") {
    draft.setupMode = "existing";
  }
  if (supportsManagedAccountIsolation(driver)) {
    if (options?.isolationLocked === true || options?.supportsManagedIsolation === false) {
      delete draft.isolationMode;
      return draft;
    }
    const homePath = typeof draft.homePath === "string" ? draft.homePath.trim() : "";
    const shadowHomePath =
      typeof draft.shadowHomePath === "string" ? draft.shadowHomePath.trim() : "";
    if (homePath.length === 0 && shadowHomePath.length === 0 && draft.isolationMode === undefined) {
      draft.isolationMode = "shared";
    }
  }
  return draft;
}

export type WizardNavigation =
  | { readonly kind: "navigate"; readonly step: number }
  | { readonly kind: "blocked"; readonly step: number; readonly error: string };

const IDENTITY_STEP = 1;
const ACP_REGISTRY_IDENTITY_STEP = 1;

const PROVIDER_STEP = msg({ context: "wizard step" })`Provider`;
const IDENTITY_STEP_LABEL = msg({ context: "wizard step" })`Identity`;

export const ADD_PROVIDER_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Config`,
] as const;
export const ACP_REGISTRY_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Sign in`,
] as const;
export const LOCAL_ACP_WIZARD_STEPS = [PROVIDER_STEP, IDENTITY_STEP_LABEL] as const;
export const CUSTOM_API_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Custom API`,
] as const;

export interface ProviderIdentityDraft {
  readonly label: string;
  readonly accentColor: string;
  readonly instanceIdOverride: string | null;
}

const EMPTY_PROVIDER_IDENTITY_DRAFT: ProviderIdentityDraft = {
  label: "",
  accentColor: "",
  instanceIdOverride: null,
};

function getProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
): ProviderIdentityDraft {
  return drafts[driver] ?? EMPTY_PROVIDER_IDENTITY_DRAFT;
}

export function updateProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
  update: Partial<ProviderIdentityDraft>,
): Record<string, ProviderIdentityDraft> {
  return {
    ...drafts,
    [driver]: { ...getProviderIdentityDraft(drafts, driver), ...update },
  };
}

export function isConfiguredAcpRegistryAgent(
  instances: Readonly<Record<string, { readonly driver: string; readonly config?: unknown }>>,
  agentId: string,
): boolean {
  return Object.values(instances).some((instance) => {
    if (
      instance.driver !== "acpRegistry" ||
      !instance.config ||
      typeof instance.config !== "object"
    ) {
      return false;
    }
    const config = instance.config as Record<string, unknown>;
    return config.source !== "local" && config.agentId === agentId;
  });
}

export function resolveWizardNavigation(
  currentStep: number,
  requestedStep: number,
  stepCount: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly identityStep?: number;
    readonly prerequisite?: {
      readonly step: number;
      readonly error: string | null;
    };
  },
): WizardNavigation {
  const lastStep = Math.max(0, stepCount - 1);
  const targetStep = Math.max(0, Math.min(lastStep, requestedStep));
  const identityStep = validation.identityStep ?? IDENTITY_STEP;
  const prerequisite = validation.prerequisite;

  if (prerequisite?.error && currentStep <= prerequisite.step && targetStep > prerequisite.step) {
    return {
      kind: "blocked",
      step: Math.min(prerequisite.step, lastStep),
      error: prerequisite.error,
    };
  }

  const movesForwardPastIdentity = currentStep <= identityStep && targetStep > identityStep;

  if (movesForwardPastIdentity && validation.instanceIdError !== null) {
    return {
      kind: "blocked",
      step: Math.min(identityStep, lastStep),
      error: validation.instanceIdError,
    };
  }

  return { kind: "navigate", step: targetStep };
}

export function resolveAcpRegistryWizardNavigation(
  currentStep: number,
  requestedStep: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly selectionError: string | null;
  },
): WizardNavigation {
  return resolveWizardNavigation(currentStep, requestedStep, ACP_REGISTRY_WIZARD_STEPS.length, {
    instanceIdError: validation.instanceIdError,
    identityStep: ACP_REGISTRY_IDENTITY_STEP,
    prerequisite: { step: 0, error: validation.selectionError },
  });
}
