import { Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";

import { parse as parseYaml } from "yaml";

export const TOOL_METADATA_FILENAMES = ["tool.yaml", "tool.yml", "tool.json"] as const;
export const TOOL_METADATA_FILE_SUFFIXES = [".tool.yaml", ".tool.yml", ".tool.json"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function readToolMetadataFile(pathValue: string): Record<string, unknown> | null {
  if (!existsSync(pathValue)) {
    return null;
  }

  const raw = readFileSync(pathValue, "utf8").replace(/^\uFEFF/u, "").trim();
  if (!raw) {
    return null;
  }

  const extension = extname(pathValue).toLowerCase();
  const parsed =
    extension === ".yaml" || extension === ".yml"
      ? (parseYaml(raw) as unknown)
      : (JSON.parse(raw) as unknown);

  return isRecord(parsed) ? parsed : null;
}

function isToolMetadataSuffixFile(entry: Dirent): boolean {
  if (!entry.isFile()) {
    return false;
  }
  const lowered = entry.name.toLowerCase();
  return TOOL_METADATA_FILE_SUFFIXES.some((suffix) => lowered.endsWith(suffix));
}

export function findToolMetadataFilePath(toolDir: string): string | null {
  for (const filename of TOOL_METADATA_FILENAMES) {
    const candidate = resolve(toolDir, filename);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  let entries: Dirent[] = [];
  try {
    entries = readdirSync(toolDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const matches = entries
    .filter((entry) => isToolMetadataSuffixFile(entry))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  if (matches.length === 0) {
    return null;
  }
  return resolve(toolDir, matches[0] ?? "");
}
