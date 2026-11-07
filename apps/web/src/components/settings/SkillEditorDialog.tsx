import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatSkillPath,
  isValidSkillName,
  skillBodyFromContent,
  skillLocationKey,
  skillLocationLabel,
  suggestSkillName,
} from "@t3tools/client-runtime/state/skills";
import {
  SKILL_DESCRIPTION_MAX_LENGTH,
  type EnvironmentId,
  type SkillInventoryInstallation,
  type SkillLocation,
} from "@t3tools/contracts";
import { useId, useMemo, useState } from "react";

import { skillAuthoringEnvironment } from "../../state/skillAuthoring";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

export type SkillEditorTarget =
  | { readonly mode: "create" }
  | { readonly mode: "edit"; readonly skill: SkillInventoryInstallation };

function joinSkillPath(directory: string, ...segments: string[]): string {
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";
  return [directory.replace(/[/\\]+$/, ""), ...segments].join(separator);
}

/**
 * Creates a skill in a chosen skills folder, or rewrites an existing skill's
 * description and body. Mounted only while open, so each opening starts from
 * the target's current content.
 */
export function SkillEditorDialog({
  target,
  environmentId,
  environmentLabel,
  locations,
  onClose,
  onSaved,
}: {
  readonly target: SkillEditorTarget;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly locations: ReadonlyArray<SkillLocation>;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const createSkill = useAtomCommand(skillAuthoringEnvironment.create, { reportFailure: false });
  const updateSkill = useAtomCommand(skillAuthoringEnvironment.update, { reportFailure: false });
  const editing = target.mode === "edit" ? target.skill : null;
  const fieldId = useId();
  const locationItems = useMemo(
    () =>
      locations.map((location) => ({
        value: skillLocationKey(location),
        label: skillLocationLabel(location),
        location,
      })),
    [locations],
  );
  const [locationKey, setLocationKey] = useState(() => locationItems[0]?.value ?? "");
  const [name, setName] = useState("");
  const [description, setDescription] = useState(() => editing?.description ?? "");
  const [body, setBody] = useState(() => (editing ? skillBodyFromContent(editing.content) : ""));
  const [saving, setSaving] = useState(false);

  const location = locationItems.find((item) => item.value === locationKey)?.location ?? null;
  const nameError =
    editing || name.length === 0 || isValidSkillName(name)
      ? null
      : "Use lowercase letters, digits and single hyphens.";
  const trimmedDescription = description.trim();
  const canSave =
    !saving &&
    trimmedDescription.length > 0 &&
    (editing !== null || (location !== null && name.length > 0 && nameError === null));
  const targetPath = editing
    ? editing.skillFilePath
    : location
      ? joinSkillPath(location.directory, name || "<name>", "SKILL.md")
      : null;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const result = editing
        ? await updateSkill({
            environmentId,
            input: {
              skillFilePath: editing.skillFilePath,
              description: trimmedDescription,
              body,
            },
          })
        : location
          ? await createSkill({
              environmentId,
              input: {
                providerInstanceId: location.providerInstanceId,
                ...(location.projectId ? { projectId: location.projectId } : {}),
                name,
                description: trimmedDescription,
                body,
              },
            })
          : null;
      if (result === null) return;
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: editing ? "Could not save the skill" : "Could not create the skill",
          description: error instanceof Error ? error.message : "The skill was not written.",
        });
        return;
      }
      toastManager.add({
        type: "success",
        title: editing ? `Saved ${editing.name}` : `Created ${name}`,
      });
      onSaved();
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit ${editing.name}` : "New skill"}</DialogTitle>
          <DialogDescription>
            {editing
              ? `Rewrites this SKILL.md on ${environmentLabel}. Other frontmatter fields are kept.`
              : `Writes a SKILL.md on ${environmentLabel}. Agents pick it up the next time they list skills.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {editing ? null : (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${fieldId}-location`}>Location</Label>
                  <Select
                    items={locationItems}
                    value={locationKey}
                    onValueChange={(value) => {
                      if (value !== null) setLocationKey(value);
                    }}
                  >
                    <SelectTrigger id={`${fieldId}-location`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {locationItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${fieldId}-name`}>Name</Label>
                  <Input
                    id={`${fieldId}-name`}
                    nativeInput
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    onBlur={() => setName((value) => suggestSkillName(value))}
                    placeholder="review-pr"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={nameError !== null || undefined}
                    autoFocus
                  />
                  <p
                    className={
                      nameError ? "text-xs text-destructive" : "text-xs text-muted-foreground"
                    }
                  >
                    {nameError ?? "Also the folder name and how you invoke the skill."}
                  </p>
                </div>
              </>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor={`${fieldId}-description`}>Description</Label>
              <Input
                id={`${fieldId}-description`}
                nativeInput
                value={description}
                maxLength={SKILL_DESCRIPTION_MAX_LENGTH}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="When the agent should use this skill"
                autoFocus={editing !== null}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${fieldId}-body`}>Instructions</Label>
              <Textarea
                id={`${fieldId}-body`}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                placeholder={"# Steps\n\n1. …"}
                spellCheck={false}
                className="font-mono text-xs [&_textarea]:max-h-[45vh] [&_textarea]:min-h-48"
              />
            </div>
            {targetPath ? (
              <p className="break-all font-mono text-[11px] text-muted-foreground/70">
                {formatSkillPath(targetPath)}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={!canSave}>
            {editing ? "Save" : "Create skill"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
