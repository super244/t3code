/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=23m; seat=codex; date=2026-10-26 */
import { StackActions, useNavigation, usePreventRemove } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  MEMORY_TEXT_MAX_CHARS,
  type EnvironmentId,
  type MemoryEntry,
  type ProjectId,
} from "@t3tools/contracts";
import { selectMemory } from "@t3tools/shared/memory";
import { useMemo, useRef, useState } from "react";
import { Alert, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ControlPill, ControlPillMenu } from "../../components/ControlPill";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useEnvironmentServerConfig, useProjects, useThreadShells } from "../../state/entities";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { memoryEnvironment } from "../../state/memory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

type Draft = { text: string; scope: string; baseline: MemoryEntry | null };

function Choice({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <ControlPillMenu
      accessibilityLabel={label}
      actions={options.map((option) => ({
        id: option.value,
        title: option.label,
        state: option.value === value ? ("on" as const) : ("off" as const),
        attributes: { disabled },
      }))}
      onPressAction={({ nativeEvent }) => {
        if (!disabled) onChange(nativeEvent.event);
      }}
    >
      <ControlPill
        variant="pill"
        accessibilityLabel={label}
        disabled={disabled}
        label={options.find((option) => option.value === value)?.label ?? label}
      />
    </ControlPillMenu>
  );
}

export function SettingsMemoryRouteScreen() {
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const environment =
    environments.find((item) => item.environmentId === picked) ??
    environments.find((item) => item.connection.phase === "connected") ??
    environments[0];
  return (
    <View className="flex-1 bg-sheet">
      {Platform.OS === "android" ? (
        <>
          <NativeStackScreenOptions options={{ headerShown: false }} />
          <AndroidScreenHeader title="Memory" onBack={() => navigation.goBack()} />
        </>
      ) : null}
      {environment ? (
        <EnvironmentMemory
          key={environment.environmentId}
          environment={environment}
          environments={environments}
          onPick={setPicked}
        />
      ) : (
        <Text className="p-5 text-foreground-muted">Connect a computer to manage its memory.</Text>
      )}
    </View>
  );
}

function EnvironmentMemory({
  environment,
  environments,
  onPick,
}: {
  environment: EnvironmentPresentation;
  environments: ReadonlyArray<EnvironmentPresentation>;
  onPick: (id: EnvironmentId) => void;
}) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = environment.environmentId;
  const connected = environment.connection.phase === "connected";
  const canEdit = useEnvironmentServerConfig(environmentId)?.memoryRevisionProtection === true;
  const list = useEnvironmentQuery(
    connected ? memoryEnvironment.list({ environmentId, input: {} }) : null,
  );
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const threads = useThreadShells();
  const projectNames = new Map(projects.map((project) => [project.id, project.title]));
  const scopes = [
    { value: "global", label: "Everywhere" },
    ...projects
      .toSorted((a, b) => a.title.localeCompare(b.title))
      .map((project) => ({ value: project.id as string, label: project.title })),
  ];
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState("all");
  const [source, setSource] = useState("all");
  const [sort, setSort] = useState("newest");
  const [draft, setDraft] = useState<Draft>({ text: "", scope: "global", baseline: null });
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [page, setPage] = useState({ key: "", limit: 25 });
  const filterKey = JSON.stringify([search, scope, source, sort]);
  const limit = page.key === filterKey ? page.limit : 25;
  const matches = useMemo(
    () =>
      selectMemory(list.data?.entries ?? [], {
        query: search,
        ...(scope === "global"
          ? { scope: "global" as const }
          : scope !== "all"
            ? { projectId: scope as ProjectId }
            : {}),
        ...(source === "agent" || source === "user" ? { source } : {}),
        sort: sort === "oldest" ? "oldest" : "newest",
      }),
    [list.data, search, scope, source, sort],
  );
  const save = useAtomCommand(memoryEnvironment.save, { reportFailure: false });
  const remove = useAtomCommand(memoryEnvironment.remove, { reportFailure: false });
  const dirty = draft.baseline
    ? draft.text !== draft.baseline.text || draft.scope !== (draft.baseline.projectId ?? "global")
    : draft.text.trim().length > 0;
  usePreventRemove(dirty || busy, ({ data }) => {
    if (inFlight.current) return;
    Alert.alert("Discard unsaved memory?", "Your saved memories will stay as they are.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: () => navigation.dispatch(data.action) },
    ]);
  });
  const leave = (next: () => void) => {
    if (inFlight.current) return;
    if (!dirty) {
      next();
      return;
    }
    Alert.alert("Discard unsaved memory?", "Your saved memories will stay as they are.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: next },
    ]);
  };
  const reset = () => {
    setDraft({ text: "", scope: "global", baseline: null });
    setNotice(null);
  };

  async function persist() {
    if (inFlight.current || !connected || !draft.text.trim() || (draft.baseline && !canEdit))
      return;
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const result = await save({
        environmentId,
        input: {
          ...(draft.baseline
            ? { id: draft.baseline.id, expectedRevision: draft.baseline.revision ?? 0 }
            : {}),
          scope: draft.scope === "global" ? "global" : "project",
          projectId: draft.scope === "global" ? null : (draft.scope as ProjectId),
          text: draft.text.trim(),
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          setNotice(
            error instanceof Error
              ? error.message
              : "Memory could not be saved. Your draft is still here.",
          );
        }
      } else {
        reset();
        setNotice("Memory saved. New agent sessions will receive it.");
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function forget(entry: MemoryEntry) {
    if (!canEdit) return;
    leave(() =>
      Alert.alert("Forget this memory?", entry.text, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Forget",
          style: "destructive",
          onPress: () => {
            if (inFlight.current || !connected) return;
            inFlight.current = true;
            setBusy(true);
            setNotice(null);
            void remove({
              environmentId,
              input: { id: entry.id, expectedRevision: entry.revision ?? 0 },
            })
              .then((result) => {
                if (result._tag === "Failure") {
                  if (!isAtomCommandInterrupted(result)) {
                    const error = squashAtomCommandFailure(result);
                    setNotice(
                      error instanceof Error ? error.message : "Memory could not be forgotten.",
                    );
                  }
                } else {
                  reset();
                  setNotice("Memory forgotten.");
                }
              })
              .finally(() => {
                inFlight.current = false;
                setBusy(false);
              });
          },
        },
      ]),
    );
  }

  function openSource(entry: MemoryEntry) {
    if (!entry.threadId || !connected) return;
    const thread = threads.find(
      (item) => item.environmentId === environmentId && item.id === entry.threadId,
    );
    if (!thread) return;
    if (inFlight.current) return;
    const params = { environmentId, threadId: thread.id };
    const root = navigation.getParent()?.getParent();
    if (root) root.dispatch(StackActions.popTo("Thread", params));
    else navigation.navigate("Thread", params);
  }

  const draftScopes = scopes.some((option) => option.value === draft.scope)
    ? scopes
    : [...scopes, { value: draft.scope, label: "Removed project" }];
  return (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <Text className="text-sm text-foreground-muted">
        Facts agents receive when a new session starts. Everywhere applies to every project on this
        computer.
      </Text>
      <View className="flex-row flex-wrap gap-2">
        <Choice
          label="Computer"
          value={environmentId}
          disabled={busy}
          options={environments.map((item) => ({
            value: item.environmentId,
            label: `${item.label}${item.connection.phase === "connected" ? "" : " · Offline"}`,
          }))}
          onChange={(id) => leave(() => onPick(id as EnvironmentId))}
        />
        <ControlPill
          variant="pill"
          label="Refresh"
          disabled={!connected || busy || list.isPending}
          onPress={list.refresh}
        />
      </View>
      {!connected ? (
        <Text accessibilityRole="alert" className="text-foreground-muted">
          This computer is offline. Connect it to read or change memory.
        </Text>
      ) : (
        <>
          {!canEdit ? (
            <Text className="text-xs text-foreground-muted">
              Update this computer's server to edit or forget memories with conflict protection.
            </Text>
          ) : null}
          <View className="gap-3 rounded-2xl bg-card p-4">
            <Text className="font-t3-medium text-foreground">
              {draft.baseline ? "Edit memory" : "Remember something"}
            </Text>
            <TextInput
              accessibilityLabel={draft.baseline ? "Edit memory" : "New memory"}
              value={draft.text}
              onChangeText={(text) => setDraft({ ...draft, text })}
              multiline
              maxLength={MEMORY_TEXT_MAX_CHARS}
              editable={!busy}
              placeholder="A preference, decision, or useful convention"
              className="min-h-24 text-foreground"
              textAlignVertical="top"
            />
            <Text className="text-xs text-foreground-muted">
              {draft.text.length}/{MEMORY_TEXT_MAX_CHARS}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <Choice
                label="Memory scope"
                value={draft.scope}
                options={draftScopes}
                disabled={busy}
                onChange={(value) => setDraft({ ...draft, scope: value })}
              />
              <ControlPill
                variant="primary"
                label={busy ? "Saving…" : draft.baseline ? "Save" : "Remember"}
                disabled={busy || !draft.text.trim() || (!!draft.baseline && !canEdit)}
                onPress={() => void persist()}
              />
              {draft.baseline || dirty ? (
                <ControlPill
                  variant="pill"
                  label="Cancel"
                  disabled={busy}
                  onPress={() => leave(reset)}
                />
              ) : null}
            </View>
            {draft.baseline &&
            list.data?.entries.some(
              (entry) =>
                entry.id === draft.baseline?.id &&
                (entry.revision ?? 0) !== (draft.baseline.revision ?? 0),
            ) ? (
              <Text accessibilityRole="alert" className="text-danger">
                This memory changed elsewhere. Your draft is kept; cancel to review the latest
                version.
              </Text>
            ) : null}
          </View>
          {notice ? (
            <Text accessibilityRole="alert" className="text-sm text-foreground">
              {notice}
            </Text>
          ) : null}
          <TextInput
            accessibilityLabel="Search memory"
            placeholder="Search facts or authors"
            value={search}
            onChangeText={setSearch}
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
          />
          <View className="flex-row flex-wrap gap-2">
            <Choice
              label="Filter memory scope"
              value={scope}
              options={[{ value: "all", label: "All scopes" }, ...scopes]}
              onChange={setScope}
            />
            <Choice
              label="Filter memory author"
              value={source}
              options={[
                { value: "all", label: "All authors" },
                { value: "user", label: "You" },
                { value: "agent", label: "Agents" },
              ]}
              onChange={setSource}
            />
            <Choice
              label="Sort memory"
              value={sort}
              options={[
                { value: "newest", label: "Newest first" },
                { value: "oldest", label: "Oldest first" },
              ]}
              onChange={setSort}
            />
          </View>
          {list.error ? (
            <Text accessibilityRole="alert" className="text-danger">
              Memory could not be read: {list.error}
            </Text>
          ) : list.data === null ? (
            <Text className="text-foreground-muted">Reading memory…</Text>
          ) : (
            <>
              <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
                {matches.length} of {list.data.entries.length} memories match · Showing{" "}
                {Math.min(matches.length, limit)}
              </Text>
              {matches.length === 0 ? (
                <>
                  <Text className="text-foreground-muted">
                    {list.data.entries.length === 0
                      ? "Nothing remembered yet. Add your first memory above."
                      : "No memories match these filters."}
                  </Text>
                  <ControlPill
                    variant="pill"
                    label="Clear filters"
                    onPress={() => {
                      setSearch("");
                      setScope("all");
                      setSource("all");
                    }}
                  />
                </>
              ) : null}
              {matches.slice(0, limit).map((entry) => (
                <View key={entry.id} className="gap-2 rounded-2xl bg-card p-4">
                  <Text className="text-xs font-t3-medium text-foreground-muted">
                    {entry.scope === "global"
                      ? "Everywhere"
                      : (projectNames.get(entry.projectId!) ?? "Removed project")}
                  </Text>
                  <Text className="text-sm text-foreground" selectable>
                    {entry.text}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {entry.source === "user" ? "You" : (entry.author ?? "An agent")} ·{" "}
                    {new Date(entry.updatedAt).toLocaleString()}
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <ControlPill
                      variant="pill"
                      label="Edit"
                      disabled={busy || !canEdit}
                      onPress={() =>
                        leave(() => {
                          setDraft({
                            text: entry.text,
                            scope: entry.projectId ?? "global",
                            baseline: entry,
                          });
                          setNotice(null);
                        })
                      }
                    />
                    <ControlPill
                      variant="pill"
                      label="Forget"
                      disabled={busy || !canEdit}
                      onPress={() => forget(entry)}
                    />
                    {entry.threadId ? (
                      <ControlPill
                        variant="pill"
                        label="Source thread"
                        disabled={
                          busy ||
                          !threads.some(
                            (thread) =>
                              thread.environmentId === environmentId &&
                              thread.id === entry.threadId,
                          )
                        }
                        onPress={() => openSource(entry)}
                      />
                    ) : null}
                  </View>
                </View>
              ))}
              {matches.length > limit ? (
                <ControlPill
                  variant="pill"
                  label="Show more memories"
                  onPress={() => setPage({ key: filterKey, limit: limit + 25 })}
                />
              ) : null}
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}
