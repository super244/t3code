/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=23m; seat=codex; date=2026-10-26 */
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/unstable/reactivity";
import { connectionAtomRuntime } from "../connection/runtime";

const revision = Atom.family((_environmentId: EnvironmentId) => Atom.make(0).pipe(Atom.keepAlive));
const refresh = (target: { environmentId: EnvironmentId }, registry: AtomRegistry.AtomRegistry) =>
  Effect.sync(() => {
    const atom = revision(target.environmentId);
    registry.set(atom, registry.get(atom) + 1);
  });

export const memoryEnvironment = {
  list: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "mobile:memory:list",
    tag: WS_METHODS.memoryList,
    staleTimeMs: 15_000,
    refreshIntervalMs: 30_000,
    refreshTrigger: ({ environmentId }) => revision(environmentId),
  }),
  save: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "mobile:memory:save",
    tag: WS_METHODS.memorySave,
    onSettled: refresh,
  }),
  remove: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "mobile:memory:delete",
    tag: WS_METHODS.memoryDelete,
    onSettled: refresh,
  }),
};
