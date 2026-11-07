import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

/** Skill writes on one environment. Callers re-read the inventory after each. */
export const skillAuthoringEnvironment = {
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:skills:create",
    tag: WS_METHODS.skillsCreate,
  }),
  update: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:skills:update",
    tag: WS_METHODS.skillsUpdate,
  }),
  delete: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:skills:delete",
    tag: WS_METHODS.skillsDelete,
  }),
};
