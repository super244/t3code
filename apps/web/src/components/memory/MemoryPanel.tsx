/* agent-watermark: model=opus-5.5; effort=high; duration=25m; seat=claude-code; date=2026-10-22 */
/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=23m; seat=codex; date=2026-10-26 */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  MEMORY_TEXT_MAX_CHARS,
  type EnvironmentId,
  type MemoryEntry,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { selectMemory } from "@t3tools/shared/memory";
import { useNavigate } from "@tanstack/react-router";
import { BotIcon, BrainIcon, PencilIcon, RefreshCwIcon, Trash2Icon, UserIcon } from "lucide-react";
import { type KeyboardEvent, useMemo, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useServerConfigs } from "../../state/entities";
import { memoryEnvironment } from "../../state/memory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { RaceSelect } from "../race/RaceComposer";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const GLOBAL = "global";

export interface MemoryPanelProject {
  readonly id: ProjectId;
  readonly title: string;
}

function failureMessage(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : "The memory server did not answer.";
}

/**
 * Persistent memory on one environment: what every new agent session starts
 * with, who saved it, and the way to add, correct or delete it. With
 * `projectId` it shows that project's memory and global memory (the project
 * home page); without, every project's (Settings → Memory).
 */
export function MemoryPanel({
  environmentId,
  projects,
  projectId = null,
}: {
  environmentId: EnvironmentId;
  projects: ReadonlyArray<MemoryPanelProject>;
  projectId?: ProjectId | null;
}) {
  const canEdit = useServerConfigs().get(environmentId)?.memoryRevisionProtection === true;
  const list = useEnvironmentQuery(
    memoryEnvironment.list({
      environmentId,
      input: projectId ? { projectId } : {},
    }),
  );
  const [query, setQuery] = useState("");
  // Keep the editing snapshot outside the result list so filtering, refreshes
  // and deletions on another device cannot destroy an unsaved draft.
  const [editing, setEditing] = useState<MemoryEntry | null>(null);
  const [scopeFilter, setScopeFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [sort, setSort] = useState("newest");
  const [page, setPage] = useState({ key: "", limit: 25 });
  const filterKey = JSON.stringify([query, scopeFilter, sourceFilter, sort]);
  const limit = page.key === filterKey ? page.limit : 25;
  const matches = useMemo(
    () =>
      selectMemory(list.data?.entries ?? [], {
        query,
        ...(scopeFilter === GLOBAL
          ? { scope: "global" as const }
          : scopeFilter !== "all"
            ? { projectId: scopeFilter as ProjectId }
            : {}),
        ...(sourceFilter === "agent" || sourceFilter === "user" ? { source: sourceFilter } : {}),
        sort: sort === "oldest" ? "oldest" : "newest",
      }),
    [list.data, query, scopeFilter, sourceFilter, sort],
  );
  const entries = useMemo(() => matches.slice(0, limit), [matches, limit]);
  const projectTitle = useMemo(
    () => new Map(projects.map((project) => [project.id as string, project.title])),
    [projects],
  );

  const groups = useMemo(() => {
    const byKey = new Map<string, MemoryEntry[]>();
    for (const entry of entries) {
      const key = entry.scope === "global" ? GLOBAL : (entry.projectId ?? GLOBAL);
      byKey.set(key, [...(byKey.get(key) ?? []), entry]);
    }
    const keys = [...byKey.keys()].toSorted((left, right) => {
      // The project in focus first, then global, then the others by name.
      const rank = (key: string) => (key === projectId ? 0 : key === GLOBAL ? 1 : 2);
      return (
        rank(left) - rank(right) ||
        (projectTitle.get(left) ?? left).localeCompare(projectTitle.get(right) ?? right)
      );
    });
    return keys.map((key) => ({
      key,
      title:
        key === GLOBAL
          ? "Everywhere"
          : key === projectId
            ? "This project"
            : (projectTitle.get(key) ?? "A removed project"),
      entries: byKey.get(key) ?? [],
    }));
  }, [entries, projectId, projectTitle]);

  const scopeOptions = useMemo(
    () => [
      ...(projectId ? [{ value: projectId as string, label: "This project" }] : []),
      { value: GLOBAL, label: "Everywhere (every project)" },
      ...(projectId
        ? []
        : projects.map((project) => ({ value: project.id as string, label: project.title }))),
    ],
    [projectId, projects],
  );

  const total = list.data?.entries.length ?? 0;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <MemoryComposer
        environmentId={environmentId}
        scopeOptions={scopeOptions}
        defaultScope={projectId ?? GLOBAL}
      />
      {editing ? (
        <section className="space-y-2" aria-label="Editing memory">
          <h3 className="text-sm font-medium">Editing memory</h3>
          <ul className="rounded-xl border border-border">
            <MemoryRow
              key={editing.id}
              environmentId={environmentId}
              entry={editing}
              scopeOptions={scopeOptions}
              canEdit={canEdit}
              startEditing
              onClose={() => setEditing(null)}
            />
          </ul>
        </section>
      ) : null}
      {!canEdit ? (
        <p className="text-xs text-muted-foreground">
          Update this computer's server to edit or forget memories with conflict protection.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search facts or authors"
          aria-label="Search memory"
          className="max-w-sm"
        />
        <div className="w-48">
          <RaceSelect
            ariaLabel="Filter memory scope"
            value={scopeFilter}
            onChange={setScopeFilter}
            options={[{ value: "all", label: "All scopes" }, ...scopeOptions]}
          />
        </div>
        <div className="w-36">
          <RaceSelect
            ariaLabel="Filter memory author"
            value={sourceFilter}
            onChange={setSourceFilter}
            options={[
              { value: "all", label: "All authors" },
              { value: "user", label: "You" },
              { value: "agent", label: "Agents" },
            ]}
          />
        </div>
        <div className="w-36">
          <RaceSelect
            ariaLabel="Sort memory"
            value={sort}
            onChange={setSort}
            options={[
              { value: "newest", label: "Newest first" },
              { value: "oldest", label: "Oldest first" },
            ]}
          />
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh memory"
          onClick={list.refresh}
          disabled={list.isPending}
        >
          <RefreshCwIcon />
        </Button>
      </div>
      {list.data !== null ? (
        <p className="text-xs text-muted-foreground" role="status">
          {matches.length} of {total} memories match · Showing {entries.length}
        </p>
      ) : null}
      {list.error ? (
        <p className="text-sm text-destructive">Memory could not be read: {list.error}</p>
      ) : list.data === null ? (
        <p className="text-sm text-muted-foreground">Reading memory…</p>
      ) : total === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nothing remembered yet. Agents save facts here with their <code>remember</code> tool, and
          you can add your own above. Every new agent session in{" "}
          {projectId ? "this project" : "a project"} starts with it.
        </p>
      ) : entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No memory matches these filters.{" "}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setQuery("");
              setScopeFilter("all");
              setSourceFilter("all");
            }}
          >
            Clear filters
          </Button>
        </p>
      ) : (
        groups.map((group) => (
          <section
            key={group.key}
            aria-label={group.title}
            className="flex min-w-0 flex-col gap-1.5"
          >
            <h3 className="text-xs font-medium text-muted-foreground">
              {group.title} <span className="tabular-nums">· {group.entries.length}</span>
            </h3>
            <ul className="flex min-w-0 flex-col divide-y divide-border/60 rounded-xl border border-border/70 bg-card/40">
              {group.entries.map((entry) => (
                <MemoryRow
                  key={entry.id}
                  environmentId={environmentId}
                  entry={entry}
                  scopeOptions={scopeOptions}
                  canEdit={canEdit && editing === null}
                  onEdit={() => setEditing(entry)}
                />
              ))}
            </ul>
          </section>
        ))
      )}
      {matches.length > entries.length ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => setPage({ key: filterKey, limit: limit + 25 })}
        >
          Show more memories
        </Button>
      ) : null}
    </div>
  );
}

function MemoryComposer({
  environmentId,
  scopeOptions,
  defaultScope,
}: {
  environmentId: EnvironmentId;
  scopeOptions: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  defaultScope: string;
}) {
  const save = useAtomCommand(memoryEnvironment.save, { reportFailure: false });
  const [text, setText] = useState("");
  const [scope, setScope] = useState(defaultScope);
  const [saving, setSaving] = useState(false);
  const trimmed = text.trim();
  const scopeValue = scopeOptions.some((option) => option.value === scope) ? scope : defaultScope;

  async function submit() {
    if (!trimmed || saving) return;
    setSaving(true);
    const result = await save({
      environmentId,
      input:
        scopeValue === GLOBAL
          ? { scope: "global", text: trimmed }
          : { scope: "project", projectId: scopeValue as ProjectId, text: trimmed },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      const message = failureMessage(result);
      if (message)
        toastManager.add({ type: "error", title: "Not remembered", description: message });
      return;
    }
    setText("");
  }

  return (
    <form
      className="flex min-w-0 flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Textarea
        disabled={saving}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          }
        }}
        maxLength={MEMORY_TEXT_MAX_CHARS}
        rows={2}
        placeholder="Something every agent should know, e.g. “Run tests with npm test; never push to main.”"
        aria-label="New memory"
      />
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
        <div className="w-56 min-w-0">
          <RaceSelect
            disabled={saving}
            ariaLabel="Memory scope"
            value={scopeValue}
            options={scopeOptions}
            onChange={setScope}
          />
        </div>
        <Button type="submit" size="sm" disabled={!trimmed || saving}>
          <BrainIcon /> {saving ? "Saving…" : "Remember"}
        </Button>
      </div>
    </form>
  );
}

function MemoryRow({
  environmentId,
  entry,
  scopeOptions,
  canEdit,
  startEditing = false,
  onEdit,
  onClose,
}: {
  environmentId: EnvironmentId;
  entry: MemoryEntry;
  scopeOptions: ReadonlyArray<{ value: string; label: string }>;
  canEdit: boolean;
  startEditing?: boolean;
  onEdit?: () => void;
  onClose?: () => void;
}) {
  const navigate = useNavigate();
  const save = useAtomCommand(memoryEnvironment.save, { reportFailure: false });
  const remove = useAtomCommand(memoryEnvironment.remove, { reportFailure: false });
  const [draft, setDraft] = useState<{ text: string; scope: string; revision: number } | null>(
    startEditing
      ? { text: entry.text, scope: entry.projectId ?? GLOBAL, revision: entry.revision ?? 0 }
      : null,
  );
  const [busy, setBusy] = useState(false);
  function close() {
    setDraft(null);
    onClose?.();
  }

  async function commitEdit() {
    const text = draft?.text.trim();
    if (!text || !draft || busy || !canEdit) return;
    if (
      text === entry.text &&
      draft.scope === (entry.projectId ?? GLOBAL) &&
      draft.revision === (entry.revision ?? 0)
    ) {
      close();
      return;
    }
    setBusy(true);
    const result = await save({
      environmentId,
      input: {
        id: entry.id,
        expectedRevision: draft.revision,
        scope: draft.scope === GLOBAL ? "global" : "project",
        projectId: draft.scope === GLOBAL ? null : (draft.scope as ProjectId),
        text,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const message = failureMessage(result);
      if (message) toastManager.add({ type: "error", title: "Not saved", description: message });
      return;
    }
    close();
  }

  async function forget() {
    if (busy || !canEdit) return;
    const confirmed =
      (await requestConfirmDialog(`Forget this memory?\n\n${entry.text}`, {
        variant: "destructive",
      })) ?? window.confirm(`Forget this memory?\n\n${entry.text}`);
    if (!confirmed) return;
    setBusy(true);
    const result = await remove({
      environmentId,
      input: { id: entry.id, expectedRevision: entry.revision ?? 0 },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const message = failureMessage(result);
      if (message)
        toastManager.add({ type: "error", title: "Not forgotten", description: message });
    }
  }

  const SourceIcon = entry.source === "agent" ? BotIcon : UserIcon;
  return (
    <li className="group flex min-w-0 items-start gap-2.5 px-3 py-2.5">
      <SourceIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70" />
      <div className="min-w-0 flex-1">
        {draft === null ? (
          <p className="text-sm whitespace-pre-wrap break-words">{entry.text}</p>
        ) : (
          <div className="flex min-w-0 flex-col gap-2">
            <Textarea
              disabled={busy}
              value={draft.text}
              autoFocus
              rows={2}
              maxLength={MEMORY_TEXT_MAX_CHARS}
              aria-label="Edit memory"
              onChange={(event) => setDraft({ ...draft, text: event.target.value })}
              onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                if (event.key === "Escape" && !busy) close();
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void commitEdit();
                }
              }}
            />
            <RaceSelect
              ariaLabel="Edit memory scope"
              disabled={busy}
              value={draft.scope}
              options={
                scopeOptions.some((option) => option.value === draft.scope)
                  ? scopeOptions
                  : [...scopeOptions, { value: draft.scope, label: "Removed project" }]
              }
              onChange={(scope) => setDraft({ ...draft, scope })}
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={busy} onClick={close}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={busy || !canEdit || !draft.text.trim()}
                onClick={() => void commitEdit()}
              >
                Save
              </Button>
            </div>
          </div>
        )}
        <p className="mt-1 text-[11px] text-muted-foreground">
          {entry.source === "agent" ? (entry.author ?? "An agent") : "You"}
          {entry.threadId ? (
            <>
              {" · "}
              <button
                type="button"
                className="underline-offset-2 hover:text-foreground hover:underline"
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      scopeThreadRef(environmentId, ThreadId.make(entry.threadId!)),
                    ),
                  })
                }
              >
                from its thread
              </button>
            </>
          ) : null}
          {" · "}
          {formatRelativeTimeLabel(entry.updatedAt)}
        </p>
      </div>
      {draft === null ? (
        <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100 focus-within:opacity-100">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Edit memory"
            disabled={busy || !canEdit}
            onClick={() =>
              onEdit
                ? onEdit()
                : setDraft({
                    text: entry.text,
                    scope: entry.projectId ?? GLOBAL,
                    revision: entry.revision ?? 0,
                  })
            }
          >
            <PencilIcon />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Forget memory"
            disabled={busy || !canEdit}
            onClick={() => void forget()}
          >
            <Trash2Icon />
          </Button>
        </div>
      ) : null}
    </li>
  );
}
