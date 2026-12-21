// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ClaudeSettings,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { expandHomePath, expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_DRIVER_KIND);

export interface ClaudeHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly credentialHomePath: string;
  readonly continuationKey: string;
  readonly credentialKey: string;
  readonly isManagedDirectory: boolean;
}

const PRIVATE_ROOT_ENTRIES = new Set([
  ".claude.json",
  ".claude.json.backup",
  ".claude.json.lock",
  ".credentials.json",
  ".credentials.json.lock",
]);

const SHARED_OPTIONAL_ROOT_ENTRIES = [
  "CLAUDE.md",
  "settings.json",
  "keybindings.json",
  "agents",
  "commands",
  "hooks",
  "output-styles",
] as const;

const SHARED_PLUGIN_ENTRIES = new Set([
  "installed_plugins.json",
  "known_marketplaces.json",
  "repos",
  "cache",
  "marketplaces",
]);

/**
 * Case-insensitive filesystems (macOS, Windows) conflate `Work` and `work`; include a
 * deterministic case-sensitive suffix so two valid ProviderInstanceIds never share a folder.
 */
export function managedProviderInstanceDirName(instanceId: ProviderInstanceId): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < instanceId.length; index++) {
    const code = instanceId.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code * 31 + index), 0x85ebca6b) >>> 0;
  }
  const suffix = `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`.slice(
    0,
    12,
  );
  return `${instanceId.toLowerCase()}-${suffix}`;
}

export function readNormalizedInstanceEnvironmentVariable(
  environment: ReadonlyArray<{ readonly name: string; readonly value: unknown }> | undefined,
  name: string,
  home: string,
  windows: boolean,
): string | undefined {
  const target = windows ? name.toUpperCase() : name;
  const entry = environment?.findLast((candidate) =>
    windows ? candidate.name.toUpperCase() === target : candidate.name === target,
  );
  if (entry === undefined || typeof entry.value !== "string" || entry.value.trim().length === 0) {
    return undefined;
  }
  return expandHomeVariable(name, entry.value, home);
}

export function readNormalizedHostEnvironmentVariable(
  hostEnvironment: NodeJS.ProcessEnv | undefined,
  name: string,
  windows: boolean,
): string | undefined {
  if (!hostEnvironment) return undefined;
  const target = windows ? name.toUpperCase() : name;
  const key = windows
    ? Object.keys(hostEnvironment).findLast((candidate) => candidate.toUpperCase() === target)
    : Object.hasOwn(hostEnvironment, target)
      ? target
      : undefined;
  const value = key === undefined ? undefined : hostEnvironment[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

const ClaudeShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class ClaudeShadowHomeFileSystemError extends Schema.TaggedError<ClaudeShadowHomeFileSystemError>()(
  "ClaudeShadowHomeFileSystemError",
  {
    ...ClaudeShadowHomeContext,
    operation: Schema.Literals(["readLink", "makeDirectory", "readDirectory", "remove", "symlink"]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Claude shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class ClaudeShadowHomePathConflictError extends Schema.TaggedError<ClaudeShadowHomePathConflictError>()(
  "ClaudeShadowHomePathConflictError",
  ClaudeShadowHomeContext,
) {
  override get message(): string {
    return `Claude shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class ClaudeShadowHomeEntryConflictError extends Schema.TaggedError<ClaudeShadowHomeEntryConflictError>()(
  "ClaudeShadowHomeEntryConflictError",
  {
    ...ClaudeShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Claude shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class ClaudeShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<ClaudeShadowHomePrivateEntrySymlinkError>()(
  "ClaudeShadowHomePrivateEntrySymlinkError",
  {
    ...ClaudeShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Claude shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const ClaudeShadowHomeError = Schema.Union([
  ClaudeShadowHomeFileSystemError,
  ClaudeShadowHomePathConflictError,
  ClaudeShadowHomeEntryConflictError,
  ClaudeShadowHomePrivateEntrySymlinkError,
]);
export type ClaudeShadowHomeError = typeof ClaudeShadowHomeError.Type;

type LinkState =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "NotSymlink" }
  | { readonly _tag: "Symlink"; readonly target: string };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const canonicalPath = (fileSystem: FileSystem.FileSystem, candidate: string) =>
  fileSystem.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate));

export const resolveInstanceClaudeHomeLayout = Effect.fn(
  "ClaudeHomeLayout.resolveInstanceClaudeHomeLayout",
)(function* (input: {
  readonly config: Pick<ClaudeSettings, "homePath"> & {
    readonly isolationMode?: ClaudeSettings["isolationMode"] | undefined;
  };
  readonly stateDir?: string | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly instanceEnvironment?:
    | ReadonlyArray<{ readonly name: string; readonly value: unknown }>
    | undefined;
  readonly hostEnvironment?: NodeJS.ProcessEnv | undefined;
}): Effect.fn.Return<ClaudeHomeLayout, never, Path.Path | FileSystem.FileSystem> {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const windows = yield* HostProcess.isWindows;

  const configuredHome = input.config.homePath.trim();
  if (configuredHome.length > 0) {
    const resolved = path.resolve(expandHomePath(configuredHome, home));
    const canonical = yield* canonicalPath(fileSystem, resolved);
    return {
      mode: "direct",
      sharedHomePath: resolved,
      effectiveHomePath: resolved,
      credentialHomePath: resolved,
      continuationKey: `claude:home:${canonical}`,
      credentialKey: `claude:auth:${resolved}`,
      isManagedDirectory: false,
    };
  }

  const instanceConfigDir = readNormalizedInstanceEnvironmentVariable(
    input.instanceEnvironment,
    "CLAUDE_CONFIG_DIR",
    home,
    windows,
  );
  if (instanceConfigDir !== undefined) {
    const resolved = path.resolve(instanceConfigDir);
    const canonical = yield* canonicalPath(fileSystem, resolved);
    return {
      mode: "direct",
      sharedHomePath: resolved,
      effectiveHomePath: undefined,
      credentialHomePath: resolved,
      continuationKey: `claude:home:${canonical}`,
      credentialKey: `claude:auth:${resolved}`,
      isManagedDirectory: false,
    };
  }

  const rawHostConfigDir = readNormalizedHostEnvironmentVariable(
    input.hostEnvironment,
    "CLAUDE_CONFIG_DIR",
    windows,
  );
  const defaultSharedHome =
    rawHostConfigDir !== undefined
      ? path.resolve(rawHostConfigDir)
      : path.resolve(path.join(home, ".claude"));

  const isolationMode = input.config.isolationMode ?? "none";
  if (
    input.stateDir !== undefined &&
    input.instanceId !== undefined &&
    input.instanceId !== DEFAULT_CLAUDE_INSTANCE_ID &&
    isolationMode !== "none"
  ) {
    const instanceFolder = managedProviderInstanceDirName(input.instanceId);
    if (isolationMode === "isolated") {
      const isolatedHome = path.resolve(
        path.join(input.stateDir, "providers", "claude", "accounts", instanceFolder, "home"),
      );
      const canonical = yield* canonicalPath(fileSystem, isolatedHome);
      return {
        mode: "direct",
        sharedHomePath: isolatedHome,
        effectiveHomePath: isolatedHome,
        credentialHomePath: isolatedHome,
        continuationKey: `claude:home:${canonical}`,
        credentialKey: `claude:auth:${isolatedHome}`,
        isManagedDirectory: true,
      };
    }

    const shadowHome = path.resolve(
      path.join(input.stateDir, "providers", "claude", "accounts", instanceFolder, "shadow"),
    );
    const canonicalShared = yield* canonicalPath(fileSystem, defaultSharedHome);
    return {
      mode: "authOverlay",
      sharedHomePath: defaultSharedHome,
      effectiveHomePath: shadowHome,
      credentialHomePath: shadowHome,
      continuationKey: `claude:home:${canonicalShared}`,
      credentialKey: `claude:auth:${shadowHome}`,
      isManagedDirectory: true,
    };
  }

  const canonical = yield* canonicalPath(fileSystem, defaultSharedHome);
  return {
    mode: "direct",
    sharedHomePath: defaultSharedHome,
    effectiveHomePath: undefined,
    credentialHomePath: defaultSharedHome,
    continuationKey: `claude:home:${canonical}`,
    credentialKey: `claude:auth:${defaultSharedHome}`,
    isManagedDirectory: false,
  };
});

export const claudeCustomApiUsesPrimaryHome = Effect.fn(
  "ClaudeHomeLayout.claudeCustomApiUsesPrimaryHome",
)(function* (input: {
  readonly config: Pick<ClaudeSettings, "homePath"> & {
    readonly isolationMode?: ClaudeSettings["isolationMode"] | undefined;
  };
  readonly stateDir?: string | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly instanceEnvironment?:
    | ReadonlyArray<{ readonly name: string; readonly value: unknown }>
    | undefined;
  readonly hostEnvironment?: NodeJS.ProcessEnv | undefined;
}) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const windows = yield* HostProcess.isWindows;
  const rawHostConfigDir = readNormalizedHostEnvironmentVariable(
    input.hostEnvironment,
    "CLAUDE_CONFIG_DIR",
    windows,
  );
  const primaryHome =
    rawHostConfigDir !== undefined
      ? path.resolve(rawHostConfigDir)
      : path.resolve(path.join(home, ".claude"));
  const layout = yield* resolveInstanceClaudeHomeLayout(input);
  return {
    layout,
    sharesPrimaryHome:
      layout.mode === "authOverlay" || path.resolve(layout.sharedHomePath) === primaryHome,
  };
});

// Untraced: called per entry within materializeClaudeHomeLayout's span.
const readLinkState = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, ClaudeShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new ClaudeShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

// Untraced: called per link within materializeClaudeHomeLayout's span.
const ensureSymlink = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly targetPath: string;
  readonly linkPath: string;
  readonly allowWindowsFileSkip: boolean;
}): Effect.fn.Return<void, ClaudeShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const state = yield* readLinkState({
    fileSystem: input.fileSystem,
    sharedHomePath: input.sharedHomePath,
    effectiveHomePath: input.effectiveHomePath,
    entryName: input.entryName,
    linkPath: input.linkPath,
  });

  const createLink = input.fileSystem.symlink(input.targetPath, input.linkPath).pipe(
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "AlreadyExists") {
          return readLinkState({
            fileSystem: input.fileSystem,
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            entryName: input.entryName,
            linkPath: input.linkPath,
          }).pipe(
            Effect.flatMap((concurrent) => {
              if (
                concurrent._tag === "Symlink" &&
                path.resolve(path.dirname(input.linkPath), concurrent.target) === input.targetPath
              ) {
                return Effect.void;
              }
              return Effect.fail(
                new ClaudeShadowHomeFileSystemError({
                  sharedHomePath: input.sharedHomePath,
                  effectiveHomePath: input.effectiveHomePath,
                  operation: "symlink",
                  path: input.linkPath,
                  targetPath: input.targetPath,
                  entryName: input.entryName,
                  cause,
                }),
              );
            }),
          );
        }
        return Effect.fail(
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "symlink",
            path: input.linkPath,
            targetPath: input.targetPath,
            entryName: input.entryName,
            cause,
          }),
        );
      },
    }),
    // Windows refuses symlinks without Developer Mode, while directory junctions need no privilege.
    Effect.catch((error) =>
      Effect.gen(function* () {
        const isWindows = yield* HostProcess.isWindows;
        if (!isWindows) return yield* error;
        const isDirectory = yield* input.fileSystem.stat(input.targetPath).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
        );
        if (isDirectory) {
          return yield* Effect.tryPromise({
            try: () => NodeFSP.symlink(input.targetPath, input.linkPath, "junction"),
            catch: () => error,
          });
        }
        return input.allowWindowsFileSkip ? undefined : yield* error;
      }),
    ),
  );

  if (state._tag === "NotSymlink") {
    if (input.allowWindowsFileSkip && (yield* HostProcess.isWindows)) {
      return;
    }
    return yield* new ClaudeShadowHomeEntryConflictError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      entryName: input.entryName,
      linkPath: input.linkPath,
      targetPath: input.targetPath,
    });
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(input.linkPath), state.target);
  if (resolvedExisting !== input.targetPath) {
    yield* input.fileSystem.remove(input.linkPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: input.linkPath,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    yield* createLink;
  }
});

// Untraced: called for skills/ and plugins/ subdirectories within materializeClaudeHomeLayout's span.
const syncSubdirectoryLinks = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly subdirectory: string;
  readonly shouldShareEntry: (entryName: string) => boolean;
}): Effect.fn.Return<void, ClaudeShadowHomeError, Path.Path> {
  const sharedSubdir = input.path.join(input.sharedHomePath, input.subdirectory);
  const effectiveSubdir = input.path.join(input.effectiveHomePath, input.subdirectory);

  const existingLinkState = yield* readLinkState({
    fileSystem: input.fileSystem,
    sharedHomePath: input.sharedHomePath,
    effectiveHomePath: input.effectiveHomePath,
    entryName: input.subdirectory,
    linkPath: effectiveSubdir,
  });
  // Never symlink the whole skills/ or plugins/ root: claude.ai org-synced buckets live under synced/.
  if (existingLinkState._tag === "Symlink") {
    yield* input.fileSystem.remove(effectiveSubdir).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: effectiveSubdir,
            entryName: input.subdirectory,
            cause,
          }),
      }),
    );
  }

  yield* input.fileSystem.makeDirectory(effectiveSubdir, { recursive: true }).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new ClaudeShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "makeDirectory",
          path: effectiveSubdir,
          entryName: input.subdirectory,
          cause,
        }),
    }),
  );

  const sharedEntries = yield* input.fileSystem.readDirectory(sharedSubdir).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed<Array<string>>([])
          : new ClaudeShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: sharedSubdir,
              entryName: input.subdirectory,
              cause,
            }),
    }),
  );
  const sharedAllowed = new Set(sharedEntries.filter(input.shouldShareEntry));

  const currentEffectiveEntries = yield* input.fileSystem.readDirectory(effectiveSubdir).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new ClaudeShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readDirectory",
          path: effectiveSubdir,
          entryName: input.subdirectory,
          cause,
        }),
    }),
  );

  for (const existingEntry of currentEffectiveEntries) {
    if (sharedAllowed.has(existingEntry)) continue;
    const candidateLink = input.path.join(effectiveSubdir, existingEntry);
    const linkState = yield* readLinkState({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      entryName: `${input.subdirectory}/${existingEntry}`,
      linkPath: candidateLink,
    });
    if (linkState._tag === "Symlink") {
      const resolvedTarget = input.path.resolve(effectiveSubdir, linkState.target);
      if (resolvedTarget === input.path.join(sharedSubdir, existingEntry)) {
        yield* input.fileSystem.remove(candidateLink).pipe(Effect.ignore);
      }
    }
  }

  yield* Effect.forEach(
    sharedAllowed,
    (entryName) =>
      ensureSymlink({
        fileSystem: input.fileSystem,
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: `${input.subdirectory}/${entryName}`,
        targetPath: input.path.join(sharedSubdir, entryName),
        linkPath: input.path.join(effectiveSubdir, entryName),
        allowWindowsFileSkip: true,
      }),
    { discard: true },
  );
});

const validateManagedPrivateEntries = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
}): Effect.fn.Return<void, ClaudeShadowHomeError> {
  for (const privateEntry of PRIVATE_ROOT_ENTRIES) {
    const privatePath = input.path.join(input.effectiveHomePath, privateEntry);
    const state = yield* readLinkState({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      entryName: privateEntry,
      linkPath: privatePath,
    });
    if (state._tag === "Symlink") {
      if (privateEntry === ".claude.json" || privateEntry === ".credentials.json") {
        return yield* new ClaudeShadowHomePrivateEntrySymlinkError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          entryName: privateEntry,
          path: privatePath,
        });
      }
      yield* input.fileSystem.remove(privatePath).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new ClaudeShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "remove",
              path: privatePath,
              entryName: privateEntry,
              cause,
            }),
        }),
      );
    }
  }
});

export const materializeClaudeHomeLayout = Effect.fn(
  "ClaudeHomeLayout.materializeClaudeHomeLayout",
)(function* (
  layout: ClaudeHomeLayout,
): Effect.fn.Return<void, ClaudeShadowHomeError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (layout.mode === "direct") {
    if (layout.isManagedDirectory && layout.effectiveHomePath !== undefined) {
      yield* fileSystem.makeDirectory(layout.effectiveHomePath, { recursive: true }).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new ClaudeShadowHomeFileSystemError({
              sharedHomePath: layout.sharedHomePath,
              effectiveHomePath: layout.effectiveHomePath!,
              operation: "makeDirectory",
              path: layout.effectiveHomePath!,
              cause,
            }),
        }),
      );
      yield* validateManagedPrivateEntries({
        fileSystem,
        path,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath: layout.effectiveHomePath,
      });
    }
    return;
  }

  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  if (layout.sharedHomePath === effectiveHomePath) {
    return yield* new ClaudeShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all(
    [
      makeDirectory(layout.sharedHomePath),
      makeDirectory(effectiveHomePath),
      makeDirectory(path.join(layout.sharedHomePath, "projects")),
    ],
    { concurrency: "unbounded" },
  );

  yield* validateManagedPrivateEntries({
    fileSystem,
    path,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });

  yield* ensureSymlink({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
    entryName: "projects",
    targetPath: path.join(layout.sharedHomePath, "projects"),
    linkPath: path.join(effectiveHomePath, "projects"),
    allowWindowsFileSkip: false,
  });

  const sharedEntries = new Set(
    yield* fileSystem.readDirectory(layout.sharedHomePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: layout.sharedHomePath,
            cause,
          }),
      }),
    ),
  );

  for (const optionalEntry of SHARED_OPTIONAL_ROOT_ENTRIES) {
    const linkPath = path.join(effectiveHomePath, optionalEntry);
    if (!sharedEntries.has(optionalEntry)) {
      const state = yield* readLinkState({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName: optionalEntry,
        linkPath,
      });
      if (
        state._tag === "Symlink" &&
        path.resolve(effectiveHomePath, state.target) ===
          path.join(layout.sharedHomePath, optionalEntry)
      ) {
        yield* fileSystem.remove(linkPath).pipe(Effect.ignore);
      }
      continue;
    }
    yield* ensureSymlink({
      fileSystem,
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
      entryName: optionalEntry,
      targetPath: path.join(layout.sharedHomePath, optionalEntry),
      linkPath,
      allowWindowsFileSkip: true,
    });
  }

  yield* syncSubdirectoryLinks({
    fileSystem,
    path,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
    subdirectory: "skills",
    shouldShareEntry: (name) => name !== "synced" && name !== ".DS_Store",
  });

  yield* syncSubdirectoryLinks({
    fileSystem,
    path,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
    subdirectory: "plugins",
    shouldShareEntry: (name) => SHARED_PLUGIN_ENTRIES.has(name),
  });
});
