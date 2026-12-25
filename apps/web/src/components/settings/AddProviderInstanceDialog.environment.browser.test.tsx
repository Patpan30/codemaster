import { Atom } from "effect/reactivity";
import {
  EnvironmentId,
  ProviderDriverKind,
  type AcpRegistrySearchAgent,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const customApiMocks = vi.hoisted(() => ({
  listModels: vi.fn(),
  testConnection: vi.fn(),
}));
const actions = vi.hoisted(() => ({
  toast: vi.fn(),
  onOpenChange: vi.fn(),
  canManageProviders: true,
  supportsManagedIsolation: true,
  managedPolicy: undefined as ManagedPolicySummary | undefined,
}));
const settingsHooks = vi.hoisted(() => ({
  read: vi.fn<
    () => {
      providerInstances: Record<string, unknown>;
      retiredProviderInstances?: Record<string, unknown>;
    }
  >(),
  mutate: vi.fn(),
  useMutation: vi.fn(),
}));
const preparedAgent = vi.hoisted((): AcpRegistrySearchAgent => ({
  id: "kilo",
  name: "Kilo Code",
  version: "4.2.0",
  description: "Kilo ACP agent",
  authors: ["Kilo"],
  license: "Apache-2.0",
  website: null,
  repository: null,
  icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
  distribution: "binary",
  integrity: "sha256",
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  squashAtomCommandFailure: () => new Error("The settings update failed."),
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: settingsHooks.read as never,
  usePersistEnvironmentProviderInstanceMutation: settingsHooks.useMutation as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: unknown) => {
      if (command === "mock:listCustomApiModels") return customApiMocks.listModels;
      if (command === "mock:testCustomApiConnection") return customApiMocks.testConnection;
      return actual.useAtomCommand(command as never);
    }) as typeof actual.useAtomCommand,
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      listCustomApiModels: "mock:listCustomApiModels" as never,
      testCustomApiConnection: "mock:testCustomApiConnection" as never,
      configValueAtom: (() =>
        Atom.make({
          environment: {
            capabilities: {
              managedAccountIsolation: actions.supportsManagedIsolation,
            },
          },
        })) as never,
    },
  };
});
vi.mock(import("../../state/managedPolicy"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useManagedPolicy: () => actions.managedPolicy,
  };
});
vi.mock(import("../../state/session"), async (original) => {
  const hasScope = (environmentId: EnvironmentId, scope: string) =>
    environmentId === "remote-device" && scope === "providers:manage" && actions.canManageProviders;
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: actions.toast } };
});
vi.mock(import("./AcpRegistrySearchStep"), async (original) => ({
  ...(await original()),
  AcpRegistrySearchStep: ((props: {
    onPrepared: (agent: AcpRegistrySearchAgent) => void;
    onManualConfiguration: () => void;
    onLocalConfiguration: () => void;
  }) => (
    <div>
      <button type="button" onClick={() => props.onPrepared(preparedAgent)}>
        Use Kilo Code
      </button>
      <button type="button" onClick={props.onManualConfiguration}>
        Enter registry agent
      </button>
      <button type="button" onClick={props.onLocalConfiguration}>
        Use local command
      </button>
    </div>
  )) as never,
}));
vi.mock(import("./ProviderWizardAuthenticationStep"), async (original) => ({
  ...(await original()),
  ProviderWizardAuthenticationStep: (props: {
    environmentId: string;
    instanceId: string;
    onFinish: () => void;
  }) => (
    <section aria-label="Sign-in step">
      {props.environmentId}/{props.instanceId}
      <button type="button" onClick={props.onFinish}>
        Finish sign-in
      </button>
    </section>
  ),
}));

import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";

const remoteEnvironmentId = EnvironmentId.make("remote-device");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const dialog = () => (
  <AddProviderInstanceDialog
    open
    environmentId={remoteEnvironmentId}
    environmentLabel="Remote device"
    onOpenChange={actions.onOpenChange}
  />
);
function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
const click = (label: string) => act(async () => button(label).click());
const input = (selector: string) => {
  const found = document.querySelector<HTMLInputElement>(selector);
  expect(found, selector).not.toBeNull();
  return found!;
};
async function type(selector: string, value: string) {
  await userEvent.fill(input(selector), value);
  await act(async () => input(selector).blur());
}
const signInStep = () => document.querySelector('[aria-label="Sign-in step"]');

function setup() {
  actions.canManageProviders = true;
  actions.supportsManagedIsolation = true;
  actions.managedPolicy = undefined;
  actions.toast.mockReset();
  actions.onOpenChange.mockReset();
  settingsHooks.read.mockReset().mockReturnValue({ providerInstances: {} });
  settingsHooks.mutate.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  settingsHooks.useMutation.mockReset().mockReturnValue(settingsHooks.mutate);
  customApiMocks.listModels.mockReset();
  customApiMocks.testConnection.mockReset();
}

describe("AddProviderInstanceDialog environment routing", () => {
  it("chooses an unused identity for another account without replacing configured instances", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: { codex_2: { driver: "codex", enabled: false } },
      retiredProviderInstances: { codex_3: { driver: "codex", customApi: true } },
    });
    await using _screen = await render(dialog());
    await click("Configure manually");
    await click("Next");
    await click("Add instance");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "codex_4",
      instance: {
        driver: "codex",
        enabled: true,
        displayName: "Codex",
        config: { setupMode: "existing", isolationMode: "shared" },
      },
    });
  });

  it("opens directly on the account identity step for initialDriver and transitions to Claude sign-in", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", enabled: true, accentColor: "#2563eb" },
      },
    });
    await using _screen = await render(
      <AddProviderInstanceDialog
        open
        environmentId={remoteEnvironmentId}
        environmentLabel="Remote device"
        initialDriver={ProviderDriverKind.make("claudeAgent")}
        onOpenChange={actions.onOpenChange}
      />,
    );
    await type("#add-provider-label", "Personal");
    await click("Continue to sign-in");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "claudeAgent_personal",
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        displayName: "Personal",
        accentColor: "#7c3aed",
        config: { isolationMode: "shared" },
      },
    });
    expect(signInStep()?.textContent).toContain("remote-device/claudeAgent_personal");
  });

  it("omits isolationMode when managed policy locks it or when connected to an older server", async () => {
    setup();
    actions.supportsManagedIsolation = false;
    await using olderScreen = await render(
      <AddProviderInstanceDialog
        open
        environmentId={remoteEnvironmentId}
        environmentLabel="Older server"
        initialDriver={ProviderDriverKind.make("claudeAgent")}
        onOpenChange={actions.onOpenChange}
      />,
    );
    await type("#add-provider-label", "Legacy");
    // Older servers step through manual config instead of skipping directly to sign-in.
    await click("Next");
    await click("Add instance");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "claudeAgent_legacy",
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        displayName: "Legacy",
        accentColor: "#2563eb",
      },
    });
    await olderScreen.unmount();

    setup();
    actions.managedPolicy = {
      organization: "Acme",
      lockedSettings: [],
      limits: {
        providers: {
          lockedInstanceFields: {
            [ProviderDriverKind.make("claudeAgent")]: ["config.isolationMode"],
          },
        },
      },
    };
    await using lockedScreen = await render(
      <AddProviderInstanceDialog
        open
        environmentId={remoteEnvironmentId}
        environmentLabel="Locked server"
        initialDriver={ProviderDriverKind.make("claudeAgent")}
        onOpenChange={actions.onOpenChange}
      />,
    );
    await type("#add-provider-label", "Managed");
    await click("Next");
    await click("Add instance");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "claudeAgent_managed",
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        displayName: "Managed",
        accentColor: "#2563eb",
      },
    });
    await lockedScreen.unmount();
  });

  it("awaits an atomic create before closing and retains prepared ACP metadata", async () => {
    setup();
    const mutation = deferred<{ readonly _tag: "Success"; readonly value: unknown }>();
    settingsHooks.mutate.mockReturnValueOnce(mutation.promise);
    await using _screen = await render(dialog());
    await click("Show more");
    await click("Use Kilo Code");

    expect(document.body.textContent).toContain("v4.2.0 · binary");
    await click("Continue to sign-in");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_kilo_code",
      instance: {
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        displayName: "Kilo Code",
        config: {
          agentId: "kilo",
          distribution: "auto",
          registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
        },
      },
    });
    expect(signInStep()).toBeNull();

    await act(async () => mutation.resolve({ _tag: "Success", value: {} }));
    expect(actions.onOpenChange).not.toHaveBeenCalled();
    expect(signInStep()?.textContent).toContain("remote-device/acpRegistry_kilo_code");
    expect(settingsHooks.mutate).toHaveBeenCalledTimes(1);
    await click("Finish sign-in");
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("creates a local command in the selected environment without a sign-in step", async () => {
    setup();
    await using _screen = await render(dialog());
    await click("Show more");
    await click("Use local command");
    await click("Next");
    expect(document.body.textContent).toContain("Executable is required.");
    expect(settingsHooks.mutate).not.toHaveBeenCalled();

    await type("#add-provider-acpRegistry-manual-commandPath", "dsh");
    const commandArgs = ["--profile", "acp", " literal $(value) ; ", ""];
    for (const [index, argument] of commandArgs.entries()) {
      await click("Add argument");
      if (argument) await type(`input[aria-label="Argument ${index + 1}"]`, argument);
    }
    await click("Add variable");
    await type('input[aria-label="Environment variable name 1"]', "DSH_PROFILE");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Mark environment variable DSH_PROFILE as sensitive"]',
        )!
        .click(),
    );
    await type('input[aria-label="Environment variable value 1"]', "work");
    await click("Next");
    await type("#add-provider-label", "Deepseek Harness");
    await click("Add instance");

    expect(settingsHooks.useMutation).toHaveBeenCalledWith(remoteEnvironmentId);
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_deepseek_harness",
      instance: {
        driver: "acpRegistry",
        enabled: true,
        displayName: "Deepseek Harness",
        config: { source: "local", commandPath: "dsh", commandArgs },
        environment: [
          expect.objectContaining({ name: "DSH_PROFILE", value: "work", sensitive: false }),
        ],
      },
    });
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
    expect(signInStep()).toBeNull();
  });

  it("configures a Claude Custom API provider with Fetch models, Test connection states, and blocks Save on failure", async () => {
    setup();
    customApiMocks.listModels.mockResolvedValue({
      _tag: "Success",
      value: {
        ok: true,
        normalizedBaseUrl: "https://openrouter.ai/api",
        models: [{ id: "anthropic/claude-sonnet-4" }, { id: "anthropic/claude-haiku-4" }],
      },
    });
    customApiMocks.testConnection.mockResolvedValue({
      _tag: "Success",
      value: {
        ok: false,
        normalizedBaseUrl: "https://openrouter.ai/api",
        category: "auth_rejected",
        message: "API key rejected (HTTP 401).",
      },
    });

    await using _screen = await render(dialog());
    // Choose Claude Code on step 0, then enter Custom API mode.
    const claudeOption = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Claude"),
    );
    expect(claudeOption).toBeDefined();
    await act(async () => (claudeOption as HTMLElement).click());
    await click("Custom API");

    // Display name is required before advancing.
    await click("Next");
    expect(document.body.textContent).toContain("Display name is required.");

    await type("#add-provider-label", "OpenRouter");
    await click("Next");

    await type("#add-provider-claudeAgent-custom-api-base-url", "https://openrouter.ai/api/v1");
    await type("#add-provider-claudeAgent-custom-api-key", "sk-or-test");

    await click("Fetch models");
    expect(customApiMocks.listModels).toHaveBeenCalledWith({
      environmentId: remoteEnvironmentId,
      input: {
        driver: "claudeAgent",
        baseUrl: "https://openrouter.ai/api",
        apiKey: "sk-or-test",
      },
    });

    await click("anthropic/claude-sonnet-4");
    await type("#add-provider-claudeAgent-custom-api-add-model", "deepseek/r1");
    await click("Add model");

    // Failing test shows the error and blocks Save.
    await click("Test connection");
    expect(document.body.textContent).toContain("API key rejected (HTTP 401).");
    await click("Save");
    expect(settingsHooks.mutate).not.toHaveBeenCalled();

    // Passing test allows Save without re-testing and persists normalized config.
    customApiMocks.testConnection.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        ok: true,
        normalizedBaseUrl: "https://openrouter.ai/api",
        testedModel: "anthropic/claude-sonnet-4",
        message: "Connected to https://openrouter.ai/api using anthropic/claude-sonnet-4.",
      },
    });
    await click("Test connection");
    expect(document.body.textContent).toContain(
      "Connected to https://openrouter.ai/api using anthropic/claude-sonnet-4.",
    );

    const callsBeforeSave = customApiMocks.testConnection.mock.calls.length;
    await click("Save");
    expect(customApiMocks.testConnection.mock.calls.length).toBe(callsBeforeSave);
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "claudeAgent_openrouter",
      instance: {
        driver: "claudeAgent",
        enabled: true,
        usageAccess: "allowed",
        displayName: "OpenRouter",
        accentColor: expect.any(String),
        config: {
          isolationMode: "shared",
          customApiEnabled: true,
          customApiBaseUrl: "https://openrouter.ai/api",
          customApiKey: "sk-or-test",
          customModels: ["anthropic/claude-sonnet-4", "deepseek/r1"],
          customApiDefaultModel: "anthropic/claude-sonnet-4",
          customApiBackgroundModel: "",
        },
      },
    });
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("resets Custom API mode when returning Back to step 0 so Sign in runs the non-custom flow", async () => {
    setup();
    await using _screen = await render(dialog());
    const claudeOption = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Claude"),
    );
    expect(claudeOption).toBeDefined();
    await act(async () => (claudeOption as HTMLElement).click());
    await click("Custom API");

    // Return to step 0 and click Sign in to Claude.
    await click("Back");
    await click("Sign in to Claude");

    expect(customApiMocks.testConnection).not.toHaveBeenCalled();
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "claudeAgent_2",
      instance: {
        driver: "claudeAgent",
        enabled: true,
        accentColor: "#2563eb",
        config: {
          isolationMode: "shared",
        },
      },
    });
  });
});
