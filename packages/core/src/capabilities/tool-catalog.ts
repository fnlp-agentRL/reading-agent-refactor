import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";

import { TOOL_METADATA_FILENAMES, findToolMetadataFilePath, readToolMetadataFile } from "../tool-metadata-file.js";

export interface ToolSummary {
  name: string;
  path: string;
  summary: string;
}

export interface ToolCatalog {
  listTools(): ToolSummary[];
  getTool(name: string): ToolSummary | null;
}

export interface FileSystemToolCatalogOptions {
  roots?: string[];
  cwd?: string;
  discoveryMode?: "flat" | "recursive";
}

interface ToolEntry {
  summary: ToolSummary;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function resolveRootPath(pathValue: string, cwd: string): string {
  if (isAbsolute(pathValue)) {
    return pathValue;
  }
  return resolve(cwd, pathValue);
}

function resolveToolSummary(toolDir: string): string {
  const markdownPath = resolve(toolDir, "TOOL.md");
  if (existsSync(markdownPath)) {
    try {
      const content = readFileSync(markdownPath, "utf8");
      const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
      const lines = normalized
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));
      if (lines.length > 0) {
        const first = lines[0] ?? "Tool is configured.";
        return first.length > 220 ? `${first.slice(0, 217)}...` : first;
      }
    } catch {
      return "Tool is configured (TOOL.md read failed).";
    }
  }

  const metadataPath = findToolMetadataFilePath(toolDir);
  if (metadataPath) {
    try {
      const parsed = readToolMetadataFile(metadataPath) as { description?: unknown } | null;
      if (parsed) {
        const description = typeof parsed.description === "string" ? parsed.description.trim() : "";
        if (description.length > 0) {
          return description.length > 220 ? `${description.slice(0, 217)}...` : description;
        }
      }
    } catch {
      return `Tool is configured (${basename(metadataPath)} parse failed).`;
    }
  }
  return "Tool is configured.";
}

function hasToolDescriptor(dirPath: string): boolean {
  if (existsSync(resolve(dirPath, "TOOL.md"))) {
    return true;
  }
  if (findToolMetadataFilePath(dirPath)) {
    return true;
  }
  for (const filename of TOOL_METADATA_FILENAMES) {
    if (existsSync(resolve(dirPath, filename))) {
      return true;
    }
  }
  return false;
}

function discoverToolDirs(rootPath: string, mode: "flat" | "recursive"): string[] {
  if (!existsSync(rootPath)) {
    return [];
  }

  const rootStat = statSync(rootPath);
  if (!rootStat.isDirectory()) {
    return [];
  }

  if (mode === "flat") {
    const dirs: string[] = [];
    const entries = readdirSync(rootPath, {
      withFileTypes: true
    });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      dirs.push(resolve(rootPath, entry.name));
    }
    return dirs;
  }

  const stack: string[] = [rootPath];
  const discovered = new Set<string>();
  if (hasToolDescriptor(rootPath)) {
    discovered.add(rootPath);
  }
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }

    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dirPath = resolve(current, entry.name);
      stack.push(dirPath);
      if (hasToolDescriptor(dirPath)) {
        discovered.add(dirPath);
      }
    }
  }

  return [...discovered].sort((left, right) => left.localeCompare(right));
}

export class FileSystemToolCatalog implements ToolCatalog {
  private readonly entriesByName = new Map<string, ToolEntry>();

  constructor(options: FileSystemToolCatalogOptions = {}) {
    const cwd = options.cwd ?? process.cwd();
    const roots = options.roots ?? [];
    const discoveryMode = options.discoveryMode ?? "flat";

    for (const rawRoot of roots) {
      const rootPath = resolveRootPath(rawRoot, cwd);
      const toolDirs = discoverToolDirs(rootPath, discoveryMode);

      for (const toolDir of toolDirs) {
        const toolName = basename(toolDir);
        const normalized = normalizeName(toolName);
        if (!normalized || this.entriesByName.has(normalized)) {
          continue;
        }

        this.entriesByName.set(normalized, {
          summary: {
            name: toolName,
            path: toolDir,
            summary: resolveToolSummary(toolDir)
          }
        });
      }
    }
  }

  listTools(): ToolSummary[] {
    return [...this.entriesByName.values()]
      .map((entry) => ({ ...entry.summary }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  getTool(name: string): ToolSummary | null {
    const entry = this.entriesByName.get(normalizeName(name));
    return entry ? { ...entry.summary } : null;
  }
}
