/* agent-watermark: model=grok-4.7; effort=default; duration=18m; seat=cursor; date=2026-09-30 */
/* agent-watermark: model=gemini-3.8-flash; effort=high; duration=5m; seat=antigravity; date=2026-09-30 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
  type ProviderDriverKind,
  type SkillInventory,
  type SkillInventoryInstallation,
  type SkillLocation,
} from "@t3tools/contracts";

import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { makeEnvironmentHttpApiUrlBuilder } from "../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

const DEFAULT_SKILL_INVENTORY_TIMEOUT_MS = 10_000;
const HOME_DIRECTORY_PREFIX = /^(?:\/(?:home|Users)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[/\\]|$)/;

/** Shortens a skill directory for display while preserving its useful tail. */
export function formatSkillPath(path: string): string {
  const homeRelative = path.replace(HOME_DIRECTORY_PREFIX, "~");
  const segments = homeRelative.split(/[/\\]/).filter(Boolean);
  if (segments.length <= 4) return homeRelative;
  return `…/${segments.slice(-3).join("/")}`;
}

export function filterSkillInventory(inventory: SkillInventory, query: string): SkillInventory {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return inventory;
  return {
    ...inventory,
    installations: inventory.installations.filter((skill) =>
      [
        skill.name,
        skill.description ?? "",
        skill.directoryPath,
        skill.harnessDisplayName,
        skill.projectTitle ?? "",
      ].some(
        (value) => value.toLowerCase().includes(normalizedQuery),
      ),
    ),
  };
}

export function displayedSkillCount(
  inventory: SkillInventory | null,
  isConnected: boolean,
): number | null {
  if (!isConnected || !inventory) return null;
  return inventory.installations.length;
}

export function formatSkillCount(total: number, visible?: number): string {
  if (visible !== undefined && visible !== total) return `${visible} of ${total} skills`;
  return `${total} ${total === 1 ? "skill" : "skills"}`;
}

export function setKeyCollapsed(
  keys: ReadonlySet<string>,
  key: string,
  collapsed: boolean,
): ReadonlySet<string> {
  const next = new Set(keys);
  if (collapsed) next.add(key);
  else next.delete(key);
  return next;
}

export interface SkillHarnessGroup {
  readonly key: string;
  readonly harness: ProviderDriverKind;
  readonly harnessDisplayName: string;
  /** Set for a project's skills; global groups have none. */
  readonly projectTitle: string | null;
  readonly rootPath: string | null;
  readonly skills: ReadonlyArray<SkillInventoryInstallation>;
}

/** Stable identity for a single installation, unique within an inventory. */
export function skillKey(skill: SkillInventoryInstallation): string {
  return `${skill.providerInstanceId}:${skill.directoryPath}`;
}

function parentDirectory(path: string): string {
  const parent = path.replace(/[/\\]+[^/\\]+[/\\]*$/, "");
  return parent || path;
}

export interface QuietSkillHarness {
  readonly key: string;
  readonly harness: SkillInventoryInstallation["harness"];
  readonly harnessDisplayName: string;
}

/**
 * Enabled subscriptions that scanned cleanly and still have no global skill.
 * They stay visible so an empty harness is not mistaken for one we skipped.
 */
export function quietSkillHarnesses(
  providers: readonly {
    readonly instanceId: string;
    readonly driver: SkillInventoryInstallation["harness"];
    readonly displayName?: string | null | undefined;
    readonly enabled: boolean;
  }[],
  installations: readonly Pick<SkillInventoryInstallation, "providerInstanceId" | "scope">[],
): readonly QuietSkillHarness[] {
  const covered = new Set<string>(
    installations
      .filter((skill) => skill.scope !== "project")
      .map((skill) => skill.providerInstanceId),
  );
  return providers
    .filter((provider) => provider.enabled && !covered.has(provider.instanceId))
    .map((provider) => {
      const displayName = provider.displayName?.trim() ?? "";
      return {
        key: provider.instanceId,
        harness: provider.driver,
        harnessDisplayName: displayName.length > 0 ? displayName : provider.instanceId,
      };
    })
    .sort(
      (left, right) =>
        left.harnessDisplayName.localeCompare(right.harnessDisplayName) ||
        left.key.localeCompare(right.key),
    );
}

export function groupSkillsByHarness(
  installations: ReadonlyArray<SkillInventoryInstallation>,
): ReadonlyArray<SkillHarnessGroup> {
  const groups = new Map<string, SkillInventoryInstallation[]>();
  for (const skill of installations) {
    const key = `${skill.providerInstanceId}\0${skill.harnessDisplayName}\0${skill.projectId ?? ""}`;
    const existing = groups.get(key);
    if (existing) existing.push(skill);
    else groups.set(key, [skill]);
  }
  return [...groups.entries()].map(([key, skills]) => {
    const roots = new Set(skills.map((skill) => parentDirectory(skill.directoryPath)));
    return {
      key,
      harness: skills[0]!.harness,
      harnessDisplayName: skills[0]?.harnessDisplayName ?? key,
      projectTitle: skills[0]?.projectTitle ?? null,
      rootPath: roots.size === 1 ? ([...roots][0] ?? null) : null,
      skills,
    };
  });
}

const SKILL_FRONTMATTER_PATTERN = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

/** The Markdown after a `SKILL.md`'s frontmatter, which is what the editor shows as the body. */
export function skillBodyFromContent(content: string): string {
  return content.replace(SKILL_FRONTMATTER_PATTERN, "").replace(/^\r?\n/, "");
}

export function isValidSkillName(name: string): boolean {
  return name.length <= SKILL_NAME_MAX_LENGTH && SKILL_NAME_PATTERN.test(name);
}

/** Folds free text into a skill folder name: `Ship It!` becomes `ship-it`. */
export function suggestSkillName(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SKILL_NAME_MAX_LENGTH)
    .replace(/-+$/, "");
}

/** Stable identity for a create location, unique within an inventory. */
export function skillLocationKey(location: SkillLocation): string {
  return `${location.scope}:${location.providerInstanceId}:${location.projectId ?? ""}`;
}

export function skillLocationLabel(location: SkillLocation): string {
  return location.scope === "project"
    ? `${location.projectTitle ?? "Project"} · ${location.harnessDisplayName}`
    : `${location.harnessDisplayName} · global`;
}

export function skillContentForDisplay(content: string): string | null {
  const trimmed = content.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export const fetchEnvironmentSkillInventory = Effect.fn(
  "clientRuntime.state.fetchEnvironmentSkillInventory",
)(function* (input: { readonly prepared: PreparedConnection; readonly timeoutMs?: number }) {
  const signer = yield* Effect.serviceOption(ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared: input.prepared,
    signer: Option.isSome(signer) ? signer : Option.none(),
    remoteAuthorization,
    method: "GET",
    url: (httpBaseUrl) => makeEnvironmentHttpApiUrlBuilder(httpBaseUrl).skills.inventory(),
    timeoutMs: input.timeoutMs ?? DEFAULT_SKILL_INVENTORY_TIMEOUT_MS,
    request: ({ client, headers }) => client.skills.inventory({ headers }),
  });
});
