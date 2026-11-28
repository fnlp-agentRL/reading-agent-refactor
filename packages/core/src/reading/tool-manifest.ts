import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { ToolSummary } from "../capabilities/tool-catalog.js";
import type { LlmToolDefinition } from "../llm/openai-compatible-client.js";
import { TOOL_METADATA_FILENAMES, readToolMetadataFile } from "../tool-metadata-file.js";

interface ToolManifestPayload {
  type?: unknown;
  name?: unknown;
  description?: unknown;
  input_schema?: unknown;
}

interface ReadingToolManifest {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function loadManifestForTool(tool: ToolSummary): ReadingToolManifest | null {
  let payload: ToolManifestPayload | null = null;

  for (const filename of TOOL_METADATA_FILENAMES) {
    const metadataPath = resolve(tool.path, filename);
    if (!existsSync(metadataPath)) {
      continue;
    }
    try {
      payload = readToolMetadataFile(metadataPath) as ToolManifestPayload | null;
    } catch {
      continue;
    }
    break;
  }

  if (!payload) {
    return null;
  }

  const name = typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : tool.name;
  const description = typeof payload.description === "string" && payload.description.trim() ? payload.description.trim() : undefined;
  const inputSchema =
    payload.input_schema && typeof payload.input_schema === "object" && !Array.isArray(payload.input_schema)
      ? (payload.input_schema as Record<string, unknown>)
      : undefined;

  return {
    name,
    description,
    inputSchema
  };
}

export function loadReadingToolManifests(tools: ToolSummary[]): Map<string, ReadingToolManifest> {
  const output = new Map<string, ReadingToolManifest>();
  for (const tool of tools) {
    const manifest = loadManifestForTool(tool);
    if (!manifest) {
      continue;
    }
    output.set(normalizeName(manifest.name), manifest);
    if (normalizeName(manifest.name) !== normalizeName(tool.name)) {
      output.set(normalizeName(tool.name), manifest);
    }
  }
  return output;
}

export function resolveToolDefinition(input: {
  name: string;
  fallbackDescription: string;
  fallbackParameters: Record<string, unknown>;
  manifests: Map<string, ReadingToolManifest>;
}): LlmToolDefinition {
  const manifest = input.manifests.get(normalizeName(input.name));
  return {
    type: "function",
    function: {
      name: input.name,
      description: manifest?.description || input.fallbackDescription,
      parameters: manifest?.inputSchema ?? input.fallbackParameters
    }
  };
}
