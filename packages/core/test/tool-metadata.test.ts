import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FileSystemToolCatalog } from "../src/capabilities/tool-catalog.js";
import { loadReadingToolManifests, resolveToolDefinition } from "../src/reading/tool-manifest.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("tool metadata loading", () => {
  it("reads tool summaries from tool.json and tool.yaml files", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "tool-catalog-"));
    tempDirs.push(rootDir);

    const jsonToolDir = join(rootDir, "json-tool");
    const yamlToolDir = join(rootDir, "yaml-tool");
    await mkdir(jsonToolDir, { recursive: true });
    await mkdir(yamlToolDir, { recursive: true });

    await writeFile(
      join(jsonToolDir, "tool.json"),
      JSON.stringify({
        description: "JSON manifest summary"
      }),
      "utf8"
    );
    await writeFile(
      join(yamlToolDir, "tool.yaml"),
      "description: YAML manifest summary\n",
      "utf8"
    );

    const catalog = new FileSystemToolCatalog({
      roots: [rootDir]
    });

    expect(catalog.getTool("json-tool")?.summary).toBe("JSON manifest summary");
    expect(catalog.getTool("yaml-tool")?.summary).toBe("YAML manifest summary");
  });

  it("reads tool summaries from *.tool.yaml metadata files", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "tool-catalog-dottool-"));
    tempDirs.push(rootDir);

    const toolDir = join(rootDir, "probe-tool");
    await mkdir(toolDir, { recursive: true });
    await writeFile(
      join(toolDir, "probe-injection.tool.yaml"),
      "description: Dot tool manifest summary\n",
      "utf8"
    );

    const catalog = new FileSystemToolCatalog({
      roots: [rootDir]
    });
    expect(catalog.getTool("probe-tool")?.summary).toBe("Dot tool manifest summary");
  });

  it("supports recursive discovery mode for nested tool directories", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "tool-catalog-recursive-"));
    tempDirs.push(rootDir);

    const nestedToolDir = join(rootDir, "group-a", "tools", "deep-tool");
    await mkdir(nestedToolDir, { recursive: true });
    await writeFile(
      join(nestedToolDir, "deep.tool.yaml"),
      "description: Deep recursive tool\n",
      "utf8"
    );

    const flatCatalog = new FileSystemToolCatalog({
      roots: [rootDir]
    });
    const recursiveCatalog = new FileSystemToolCatalog({
      roots: [rootDir],
      discoveryMode: "recursive"
    });

    expect(flatCatalog.getTool("deep-tool")).toBeNull();
    expect(recursiveCatalog.getTool("deep-tool")?.summary).toBe("Deep recursive tool");
  });

  it("loads reading tool manifests from tool.yaml and tool.json", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "tool-manifest-"));
    tempDirs.push(rootDir);

    const jsonToolDir = join(rootDir, "json-tool");
    const yamlToolDir = join(rootDir, "yaml-tool");
    await mkdir(jsonToolDir, { recursive: true });
    await mkdir(yamlToolDir, { recursive: true });

    await writeFile(
      join(jsonToolDir, "tool.json"),
      JSON.stringify({
        name: "json-tool",
        description: "JSON tool manifest",
        input_schema: {
          type: "object",
          properties: {
            query: {
              type: "string"
            }
          }
        }
      }),
      "utf8"
    );
    await writeFile(
      join(yamlToolDir, "tool.yaml"),
      [
        "name: yaml-tool",
        "description: YAML tool manifest",
        "input_schema:",
        "  type: object",
        "  properties:",
        "    topic:",
        "      type: string",
        ""
      ].join("\n"),
      "utf8"
    );

    const catalog = new FileSystemToolCatalog({
      roots: [rootDir]
    });
    const manifests = loadReadingToolManifests(catalog.listTools());

    expect(manifests.get("json-tool")).toEqual({
      name: "json-tool",
      description: "JSON tool manifest",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string"
          }
        }
      }
    });
    expect(manifests.get("yaml-tool")).toEqual({
      name: "yaml-tool",
      description: "YAML tool manifest",
      inputSchema: {
        type: "object",
        properties: {
          topic: {
            type: "string"
          }
        }
      }
    });

    const definition = resolveToolDefinition({
      name: "yaml-tool",
      fallbackDescription: "fallback description",
      fallbackParameters: {
        type: "object",
        properties: {}
      },
      manifests
    });
    expect(definition.function.description).toBe("YAML tool manifest");
    expect(definition.function.parameters).toEqual({
      type: "object",
      properties: {
        topic: {
          type: "string"
        }
      }
    });
  });

  it("falls back to later metadata files when an earlier manifest is malformed", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "tool-manifest-fallback-"));
    tempDirs.push(rootDir);

    const toolDir = join(rootDir, "fallback-tool");
    await mkdir(toolDir, { recursive: true });
    await writeFile(join(toolDir, "tool.yaml"), "name: fallback-tool\ninput_schema: [\n", "utf8");
    await writeFile(
      join(toolDir, "tool.json"),
      JSON.stringify({
        name: "fallback-tool",
        description: "JSON fallback manifest",
        input_schema: {
          type: "object",
          properties: {
            query: {
              type: "string"
            }
          }
        }
      }),
      "utf8"
    );

    const catalog = new FileSystemToolCatalog({
      roots: [rootDir]
    });
    const manifests = loadReadingToolManifests(catalog.listTools());

    expect(manifests.get("fallback-tool")).toEqual({
      name: "fallback-tool",
      description: "JSON fallback manifest",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string"
          }
        }
      }
    });
  });
});
