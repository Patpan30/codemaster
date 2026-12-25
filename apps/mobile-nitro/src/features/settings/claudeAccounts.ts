import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import {
  customApiEndpointHost,
  defaultInstanceIdForDriver,
  isCustomApiConfig,
  isManagedSettingPath,
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_DRIVER);

export interface ClaudeAccountDraft {
  readonly name: string;
  readonly configDir: string;
}

function configRecord(instance: ProviderInstanceConfig | undefined): Record<string, unknown> {
  const config = instance?.config;
  return config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
}

export function claudeConfigDir(instance: ProviderInstanceConfig | undefined): string {
  const homePath = configRecord(instance).homePath;
  return typeof homePath === "string" ? homePath : "";
}

export function isCustomApiAccount(
  instance: ProviderInstanceConfig | undefined,
  provider?: Pick<ServerProvider, "auth">,
): boolean {
  return isCustomApiConfig(instance?.config) || provider?.auth.type === "customApi";
}

export function customApiAccountHost(
  instance: ProviderInstanceConfig | undefined,
  provider?: Pick<ServerProvider, "auth">,
): string | null {
  const baseUrl = configRecord(instance).customApiBaseUrl;
  if (typeof baseUrl === "string") {
    const host = customApiEndpointHost(baseUrl);
    if (host) return host;
  }
  return provider?.auth.endpoint ? customApiEndpointHost(provider.auth.endpoint) : null;
}

/** Adds a Claude instance (`instanceId` null) or edits one, keeping every field the form doesn't show. */
export function planClaudeAccountSave(
  input: {
    readonly providerInstances: ServerSettings["providerInstances"];
    readonly retiredProviderInstances?: ServerSettings["retiredProviderInstances"];
    readonly policy: ManagedPolicySummary | undefined;
    readonly instanceId: ProviderInstanceId | null;
    readonly draft: ClaudeAccountDraft;
  },
  resolve: MessageResolver,
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } {
  const name = input.draft.name.trim();
  const configDir = input.draft.configDir.trim();
  const adding = input.instanceId === null;
  if (adding && name.length === 0) return { error: resolve(msg("Enter a name for this account.")) };
  if (adding && configDir.length === 0) {
    return {
      error: resolve(
        msg`Enter the ${{ provider: "Claude" }} config folder this account is signed in with.`,
      ),
    };
  }
  const instanceId =
    input.instanceId ??
    ProviderInstanceId.make(
      deriveAvailableInstanceId(
        (label) => deriveInstanceId(CLAUDE_DRIVER, label) || CLAUDE_DRIVER,
        name,
        new Set([
          DEFAULT_CLAUDE_INSTANCE_ID,
          ...Object.keys(input.providerInstances),
          ...Object.keys(input.retiredProviderInstances ?? {}),
        ]),
      ),
    );
  if (input.policy && isManagedSettingPath(input.policy, `providerInstances.${instanceId}`)) {
    return {
      error: resolve(msg`Managed by ${{ organization: input.policy.organization }}.`),
    };
  }
  const current: ProviderInstanceConfig = Object.hasOwn(input.providerInstances, instanceId)
    ? input.providerInstances[instanceId]!
    : { driver: CLAUDE_DRIVER };
  if (isCustomApiConfig(current.config)) {
    return { error: resolve(msg("Custom API providers can only be edited on desktop or web.")) };
  }
  const { displayName: _displayName, config: _config, ...rest } = current;
  const { homePath: _homePath, ...config } = configRecord(current);
  const nextConfig = configDir ? { ...config, homePath: configDir } : config;
  const instance: ProviderInstanceConfig = {
    ...rest,
    ...(adding ? { enabled: true } : {}),
    ...(name ? { displayName: name } : {}),
    ...(Object.keys(nextConfig).length > 0 ? { config: nextConfig } : {}),
  };
  return {
    mutation: { operation: adding ? "create" : "upsert", instanceId, instance },
  };
}
