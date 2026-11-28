/** Stable legacy names required by existing callers and caches. */
export const LEGACY_WORKSPACE_ENV = "SCIHARNESS_PROJECT_WORKDIR";
export const LEGACY_PDF_CACHE_NAME = "sciharness-pdf-text";
export const LEGACY_PARSER_OUTPUT_ROOT = "/tmp/sciharness-mineru";
export function configureLegacyWorkspace(directory: string) { process.env[LEGACY_WORKSPACE_ENV] = directory; }
export const LEGACY_AGENT_IDENTITY = "You are Reading Agent in SciHarness runtime.";
