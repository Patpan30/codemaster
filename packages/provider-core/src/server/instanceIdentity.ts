import type { ProviderDriverKind, ServerProvider } from "@t3tools/contracts";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";

/** Threads never move between a custom API and an OAuth account, so a failed or missing check must not hide which one this is. */
export const withCustomApiAuth = <Snapshot extends Pick<ServerProvider, "auth">>(
  snapshot: Snapshot,
): Snapshot => ({ ...snapshot, auth: { ...snapshot.auth, type: "customApi" } });

export const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly driverKind: ProviderDriverKind;
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
    readonly isCustomApi?: boolean;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...(input.isCustomApi ? withCustomApiAuth(snapshot) : snapshot),
    instanceId: input.instanceId,
    driver: input.driverKind,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });
