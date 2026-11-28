/** Source-import compatibility only; the maintained package is @reading-agent/core. */
export { createCapabilityService as createRuntimeCapabilityService } from "../capabilities/capability-service.js";
export type { CapabilityService as RuntimeCapabilityService, CapabilityServiceOptions as RuntimeCapabilityServiceOptions } from "../capabilities/capability-service.js";
export type { ReadingServices as RuntimeAgentServices, RunView as RuntimeJobRecord } from "../types.js";
export { configureLegacyWorkspace } from "./legacy-environment.js";
export { LEGACY_WORKSPACE_ENV } from "./legacy-environment.js";
