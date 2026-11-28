import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";

import { parse as parseYaml } from "yaml";

export interface SkillMetadataField {
  name: string;
  description?: string;
  required?: boolean;
}

export interface SkillMcpResourceRef {
  server: string;
  uri: string;
}

export interface SkillMcpPromptRef {
  server: string;
  name: string;
}

export interface SkillMetadata {
  inputs: SkillMetadataField[];
  outputs: SkillMetadataField[];
  tags: string[];
  scenarios: string[];
  prerequisites: string[];
}

export interface SkillSummary {
  name: string;
  path: string;
  summary: string;
  aliases?: string[];
  relativePath?: string;
  root?: string;
  metadata?: SkillMetadata;
  relatedMcpTools?: string[];
  relatedMcpResources?: SkillMcpResourceRef[];
  relatedMcpPrompts?: SkillMcpPromptRef[];
}

export interface LoadedSkill extends SkillSummary {
  markdownContent: string;
}

export interface SkillCatalog {
  listSkills(): SkillSummary[];
  getSkill(name: string): SkillSummary | null;
  loadSkill(name: string): LoadedSkill | null;
}

export interface FileSystemSkillCatalogOptions {
  roots?: string[];
  cwd?: string;
}

interface SkillEntry {
  summary: SkillSummary;
}

interface LooseFrontmatterMetadata {
  name?: string;
  description?: string;
  summary?: string;
}

interface ParsedSkillMarkdown {
  frontmatter: Record<string, unknown>;
  looseFrontmatter: LooseFrontmatterMetadata;
  body: string;
}

interface SkillMarkdownSection {
  heading: string;
  lines: string[];
}

const INPUT_SECTION_KEYS = ["input", "inputs", "argument", "arguments", "parameter", "parameters", "requiredinputs"];
const OUTPUT_SECTION_KEYS = ["output", "outputs", "artifact", "artifacts", "result", "results", "return", "returns"];
const TAG_SECTION_KEYS = ["tag", "tags", "keyword", "keywords"];
const SCENARIO_SECTION_KEYS = ["scenario", "scenarios", "usecase", "usecases", "appliesto"];
const PREREQUISITE_SECTION_KEYS = ["prerequisite", "prerequisites", "requirement", "requirements", "setup"];
const MCP_RESOURCE_SECTION_KEYS = ["relatedmcpresources", "mcpresources"];
const MCP_PROMPT_SECTION_KEYS = ["relatedmcpprompts", "relatedmcptemplates", "mcpprompts", "mcptemplates"];

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function normalizeMetadataKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "");
}

function normalizeHeading(value: string): string {
  return normalizeMetadataKey(value.replace(/^[0-9]+[.)-]?\s*/u, ""));
}

function resolveRootPath(pathValue: string, cwd: string): string {
  if (isAbsolute(pathValue)) {
    return pathValue;
  }
  return resolve(cwd, pathValue);
}

function resolveSkillMarkdownPath(pathValue: string): string {
  if (!existsSync(pathValue)) {
    return resolve(pathValue, "SKILL.md");
  }

  const stat = statSync(pathValue);
  if (stat.isDirectory()) {
    return resolve(pathValue, "SKILL.md");
  }
  return pathValue;
}

function normalizeMarkdown(content: string): string {
  return content.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
}

function asMetadataString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asMetadataBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "yes" || normalized === "required") {
      return true;
    }
    if (normalized === "false" || normalized === "no" || normalized === "optional") {
      return false;
    }
  }
  return undefined;
}

function unquoteMetadataValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === `"` && last === `"`) || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function parseLooseFrontmatter(frontmatterText: string): LooseFrontmatterMetadata {
  const metadata: LooseFrontmatterMetadata = {};
  for (const line of frontmatterText.split("\n")) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (!match) {
      continue;
    }
    const key = normalizeMetadataKey(match[1] ?? "");
    const value = unquoteMetadataValue(match[2] ?? "");
    if (!value) {
      continue;
    }
    if (key === "name") {
      metadata.name = value;
    }
    if (key === "description") {
      metadata.description = value;
    }
    if (key === "summary") {
      metadata.summary = value;
    }
  }
  return metadata;
}

function normalizeFrontmatterRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function parseSkillMarkdown(content: string): ParsedSkillMarkdown {
  const normalized = normalizeMarkdown(content);
  const lines = normalized.split("\n");
  const firstLine = lines[0]?.trim();
  if (firstLine !== "---") {
    return {
      frontmatter: {},
      looseFrontmatter: {},
      body: normalized
    };
  }

  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex <= 0) {
    return {
      frontmatter: {},
      looseFrontmatter: {},
      body: normalized
    };
  }

  const frontmatterText = lines.slice(1, endIndex).join("\n");
  const body = lines.slice(endIndex + 1).join("\n");
  const looseFrontmatter = parseLooseFrontmatter(frontmatterText);
  try {
    return {
      frontmatter: normalizeFrontmatterRecord(parseYaml(frontmatterText)),
      looseFrontmatter,
      body
    };
  } catch {
    return {
      frontmatter: {},
      looseFrontmatter,
      body
    };
  }
}

function metadataValue(frontmatter: Record<string, unknown>, keys: readonly string[]): unknown {
  const normalizedKeys = new Set(keys.map((key) => normalizeMetadataKey(key)));
  for (const [key, value] of Object.entries(frontmatter)) {
    if (normalizedKeys.has(normalizeMetadataKey(key))) {
      return value;
    }
  }
  return undefined;
}

function uniqueSortedStrings(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const normalized = value.trim();
    if (normalized) {
      seen.add(normalized);
    }
  }
  return [...seen].sort((left, right) => left.localeCompare(right));
}

function parseStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return uniqueSortedStrings(value.flatMap((item) => parseStringList(item)));
  }
  if (typeof value === "string") {
    return uniqueSortedStrings(
      value
        .split(/[\n,]/u)
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    );
  }
  if (typeof value === "number") {
    return [String(value)];
  }
  return [];
}

function normalizeMetadataField(input: {
  name: string;
  description?: string;
  required?: boolean;
}): SkillMetadataField | null {
  const name = input.name.trim();
  const description = input.description?.trim();
  if (!name) {
    return null;
  }
  return {
    name,
    ...(description ? { description } : {}),
    ...(input.required !== undefined ? { required: input.required } : {})
  };
}

function parseMetadataFieldText(value: string): SkillMetadataField | null {
  let text = value.trim();
  if (!text) {
    return null;
  }

  let required: boolean | undefined;
  const bracketMatch = /^\[(required|optional)\]\s*(.+)$/iu.exec(text);
  if (bracketMatch) {
    required = bracketMatch[1]?.toLowerCase() === "required";
    text = bracketMatch[2]?.trim() ?? "";
  }
  const suffixMatch = /^(.+?)\s*\((required|optional)\)\s*$/iu.exec(text);
  if (suffixMatch) {
    required = suffixMatch[2]?.toLowerCase() === "required";
    text = suffixMatch[1]?.trim() ?? text;
  }

  const pairMatch = /^([^:]+?)\s*:\s*(.+)$/u.exec(text) ?? /^([^-]+?)\s+-\s+(.+)$/u.exec(text);
  if (pairMatch) {
    return normalizeMetadataField({
      name: pairMatch[1] ?? "",
      description: pairMatch[2] ?? "",
      required
    });
  }

  return normalizeMetadataField({
    name: text,
    required
  });
}

function parseMetadataFieldList(value: unknown): SkillMetadataField[] {
  if (Array.isArray(value)) {
    return dedupeMetadataFields(value.flatMap((item) => parseMetadataFieldList(item)));
  }
  if (typeof value === "string") {
    return dedupeMetadataFields(
      value
        .split("\n")
        .map((item) => parseMetadataFieldText(item))
        .filter((item): item is SkillMetadataField => item !== null)
    );
  }
  if (value && typeof value === "object") {
    if (!Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (typeof record.name === "string") {
        const field = normalizeMetadataField({
          name: record.name,
          description: asMetadataString(record.description),
          required: asMetadataBoolean(record.required)
        });
        return field ? [field] : [];
      }

      return dedupeMetadataFields(
        Object.entries(record)
          .map(([key, description]) =>
            normalizeMetadataField({
              name: key,
              description: typeof description === "string" ? description : undefined
            })
          )
          .filter((item): item is SkillMetadataField => item !== null)
      );
    }
  }
  return [];
}

function dedupeMetadataFields(values: readonly SkillMetadataField[]): SkillMetadataField[] {
  const seen = new Set<string>();
  const output: SkillMetadataField[] = [];
  for (const value of values) {
    const key = `${normalizeName(value.name)}|${value.description ?? ""}|${value.required === true ? "required" : value.required === false ? "optional" : ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push({
      name: value.name,
      ...(value.description ? { description: value.description } : {}),
      ...(value.required !== undefined ? { required: value.required } : {})
    });
  }
  return output.sort((left, right) => left.name.localeCompare(right.name));
}

function parseMcpResourceRefText(value: string): SkillMcpResourceRef | null {
  const trimmed = value.trim();
  const separatorIndex = trimmed.indexOf("::");
  if (separatorIndex <= 0 || separatorIndex >= trimmed.length - 2) {
    return null;
  }
  const server = trimmed.slice(0, separatorIndex).trim();
  const uri = trimmed.slice(separatorIndex + 2).trim();
  if (!server || !uri) {
    return null;
  }
  return {
    server,
    uri
  };
}

function parseMcpPromptRefText(value: string): SkillMcpPromptRef | null {
  const trimmed = value.trim();
  const separatorIndex = trimmed.indexOf("::");
  if (separatorIndex <= 0 || separatorIndex >= trimmed.length - 2) {
    return null;
  }
  const server = trimmed.slice(0, separatorIndex).trim();
  const name = trimmed.slice(separatorIndex + 2).trim();
  if (!server || !name) {
    return null;
  }
  return {
    server,
    name
  };
}

function dedupeResourceRefs(values: readonly SkillMcpResourceRef[]): SkillMcpResourceRef[] {
  const seen = new Set<string>();
  const output: SkillMcpResourceRef[] = [];
  for (const value of values) {
    const server = value.server.trim();
    const uri = value.uri.trim();
    if (!server || !uri) {
      continue;
    }
    const key = `${server}::${uri}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push({
      server,
      uri
    });
  }
  return output.sort((left, right) => `${left.server}::${left.uri}`.localeCompare(`${right.server}::${right.uri}`));
}

function dedupePromptRefs(values: readonly SkillMcpPromptRef[]): SkillMcpPromptRef[] {
  const seen = new Set<string>();
  const output: SkillMcpPromptRef[] = [];
  for (const value of values) {
    const server = value.server.trim();
    const name = value.name.trim();
    if (!server || !name) {
      continue;
    }
    const key = `${server}::${name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push({
      server,
      name
    });
  }
  return output.sort((left, right) => `${left.server}::${left.name}`.localeCompare(`${right.server}::${right.name}`));
}

function parseMcpResourceRefs(value: unknown): SkillMcpResourceRef[] {
  if (Array.isArray(value)) {
    return dedupeResourceRefs(value.flatMap((item) => parseMcpResourceRefs(item)));
  }
  if (typeof value === "string") {
    const parsed = value
      .split("\n")
      .map((item) => parseMcpResourceRefText(item))
      .filter((item): item is SkillMcpResourceRef => item !== null);
    return dedupeResourceRefs(parsed);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.server === "string" && typeof record.uri === "string") {
      return dedupeResourceRefs([
        {
          server: record.server,
          uri: record.uri
        }
      ]);
    }
  }
  return [];
}

function parseMcpPromptRefs(value: unknown): SkillMcpPromptRef[] {
  if (Array.isArray(value)) {
    return dedupePromptRefs(value.flatMap((item) => parseMcpPromptRefs(item)));
  }
  if (typeof value === "string") {
    const parsed = value
      .split("\n")
      .map((item) => parseMcpPromptRefText(item))
      .filter((item): item is SkillMcpPromptRef => item !== null);
    return dedupePromptRefs(parsed);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.server === "string" && typeof record.name === "string") {
      return dedupePromptRefs([
        {
          server: record.server,
          name: record.name
        }
      ]);
    }
  }
  return [];
}

function parseMarkdownSections(body: string): SkillMarkdownSection[] {
  const sections: SkillMarkdownSection[] = [];
  const lines = normalizeMarkdown(body).split("\n");
  let current: SkillMarkdownSection | null = null;

  for (const line of lines) {
    const headingMatch = /^(#{1,6})\s+(.+)$/u.exec(line.trim());
    if (headingMatch) {
      if (current) {
        sections.push(current);
      }
      current = {
        heading: normalizeHeading(headingMatch[2] ?? ""),
        lines: []
      };
      continue;
    }
    current?.lines.push(line);
  }

  if (current) {
    sections.push(current);
  }

  return sections;
}

function parseBulletEntries(lines: readonly string[]): string[] {
  const output: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    const bulletMatch = /^(?:[-*+]|[0-9]+[.)])\s+(.+)$/u.exec(trimmed);
    if (bulletMatch) {
      const value = bulletMatch[1]?.trim();
      if (value) {
        output.push(value);
      }
      continue;
    }
    output.push(trimmed);
  }
  return output;
}

function sectionEntries(body: string, sectionKeys: readonly string[]): string[] {
  const sections = parseMarkdownSections(body).filter((section) => sectionKeys.includes(section.heading));
  return uniqueSortedStrings(sections.flatMap((section) => parseBulletEntries(section.lines)));
}

function sectionMetadataFields(body: string, sectionKeys: readonly string[]): SkillMetadataField[] {
  return dedupeMetadataFields(sectionEntries(body, sectionKeys).flatMap((item) => parseMetadataFieldList(item)));
}

function sectionResourceRefs(body: string, sectionKeys: readonly string[]): SkillMcpResourceRef[] {
  return dedupeResourceRefs(sectionEntries(body, sectionKeys).flatMap((item) => parseMcpResourceRefs(item)));
}

function sectionPromptRefs(body: string, sectionKeys: readonly string[]): SkillMcpPromptRef[] {
  return dedupePromptRefs(sectionEntries(body, sectionKeys).flatMap((item) => parseMcpPromptRefs(item)));
}

function firstFrontmatterString(parsed: ParsedSkillMarkdown, keys: readonly string[]): string | undefined {
  const value = metadataValue(parsed.frontmatter, keys);
  const direct = asMetadataString(value);
  if (direct) {
    return direct;
  }
  for (const key of keys) {
    const normalized = normalizeMetadataKey(key);
    if (normalized === "description") {
      if (parsed.looseFrontmatter.description) {
        return parsed.looseFrontmatter.description;
      }
    }
    if (normalized === "summary") {
      if (parsed.looseFrontmatter.summary) {
        return parsed.looseFrontmatter.summary;
      }
    }
    if (normalized === "name" && parsed.looseFrontmatter.name) {
      return parsed.looseFrontmatter.name;
    }
  }
  return undefined;
}

function extractSummaryFromMarkdownContent(parsed: ParsedSkillMarkdown): string {
  const frontmatterSummary = firstFrontmatterString(parsed, ["description", "summary"]);
  if (frontmatterSummary) {
    return frontmatterSummary.length > 220 ? `${frontmatterSummary.slice(0, 217)}...` : frontmatterSummary;
  }

  try {
    const normalized = normalizeMarkdown(parsed.body);
    const lines = normalized
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && line !== "---");

    if (lines.length === 0) {
      return "Skill is configured.";
    }

    const first = lines[0] ?? "Skill is configured.";
    return first.length > 220 ? `${first.slice(0, 217)}...` : first;
  } catch {
    return "Skill is configured.";
  }
}

function extractRelatedMcpTools(parsed: ParsedSkillMarkdown, content: string): string[] {
  const frontmatterTools = parseStringList(
    metadataValue(parsed.frontmatter, ["relatedMcpTools", "related_mcp_tools", "mcpTools", "mcp_tools"])
  );
  const found = new Set(frontmatterTools);
  for (const match of content.matchAll(/\bmcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+\b/gu)) {
    const toolName = match[0]?.trim();
    if (toolName) {
      found.add(toolName);
    }
  }
  return [...found].sort((left, right) => left.localeCompare(right));
}

function buildSkillMetadata(parsed: ParsedSkillMarkdown): SkillMetadata | undefined {
  const body = parsed.body;
  const inputs = dedupeMetadataFields([
    ...parseMetadataFieldList(metadataValue(parsed.frontmatter, ["inputs", "arguments", "parameters"])),
    ...sectionMetadataFields(body, INPUT_SECTION_KEYS)
  ]);
  const outputs = dedupeMetadataFields([
    ...parseMetadataFieldList(metadataValue(parsed.frontmatter, ["outputs", "artifacts", "results"])),
    ...sectionMetadataFields(body, OUTPUT_SECTION_KEYS)
  ]);
  const tags = uniqueSortedStrings([
    ...parseStringList(metadataValue(parsed.frontmatter, ["tags", "keywords"])),
    ...sectionEntries(body, TAG_SECTION_KEYS)
  ]);
  const scenarios = uniqueSortedStrings([
    ...parseStringList(metadataValue(parsed.frontmatter, ["scenarios", "useCases", "use_cases", "use-cases", "appliesTo"])),
    ...sectionEntries(body, SCENARIO_SECTION_KEYS)
  ]);
  const prerequisites = uniqueSortedStrings([
    ...parseStringList(metadataValue(parsed.frontmatter, ["prerequisites", "requirements", "setup"])),
    ...sectionEntries(body, PREREQUISITE_SECTION_KEYS)
  ]);

  if (
    inputs.length === 0 &&
    outputs.length === 0 &&
    tags.length === 0 &&
    scenarios.length === 0 &&
    prerequisites.length === 0
  ) {
    return undefined;
  }

  return {
    inputs,
    outputs,
    tags,
    scenarios,
    prerequisites
  };
}

function extractSkillAliases(parsed: ParsedSkillMarkdown, directoryName: string, skillName: string): string[] {
  return uniqueSortedStrings([
    ...parseStringList(metadataValue(parsed.frontmatter, ["aliases", "alias"])),
    normalizeName(directoryName) !== normalizeName(skillName) ? directoryName : ""
  ]);
}

function extractRelatedMcpResources(parsed: ParsedSkillMarkdown): SkillMcpResourceRef[] {
  return dedupeResourceRefs([
    ...parseMcpResourceRefs(
      metadataValue(parsed.frontmatter, ["relatedMcpResources", "related_mcp_resources", "mcpResources", "mcp_resources"])
    ),
    ...sectionResourceRefs(parsed.body, MCP_RESOURCE_SECTION_KEYS)
  ]);
}

function extractRelatedMcpPrompts(parsed: ParsedSkillMarkdown): SkillMcpPromptRef[] {
  return dedupePromptRefs([
    ...parseMcpPromptRefs(
      metadataValue(parsed.frontmatter, [
        "relatedMcpPrompts",
        "related_mcp_prompts",
        "relatedMcpTemplates",
        "related_mcp_templates",
        "mcpPrompts",
        "mcp_prompts",
        "mcpTemplates",
        "mcp_templates"
      ])
    ),
    ...sectionPromptRefs(parsed.body, MCP_PROMPT_SECTION_KEYS)
  ]);
}

function buildSkillSummary(input: {
  rootPath: string;
  markdownPath: string;
  markdownContent: string;
}): SkillSummary {
  const parsed = parseSkillMarkdown(input.markdownContent);
  const directoryName = basename(resolve(input.markdownPath, ".."));
  const skillName = firstFrontmatterString(parsed, ["name"]) || directoryName;
  const aliases = extractSkillAliases(parsed, directoryName, skillName);
  const metadata = buildSkillMetadata(parsed);
  const relatedMcpTools = extractRelatedMcpTools(parsed, input.markdownContent);
  const relatedMcpResources = extractRelatedMcpResources(parsed);
  const relatedMcpPrompts = extractRelatedMcpPrompts(parsed);

  return {
    name: skillName,
    path: input.markdownPath,
    summary: extractSummaryFromMarkdownContent(parsed),
    ...(aliases.length > 0 ? { aliases } : {}),
    relativePath: relative(input.rootPath, input.markdownPath),
    root: input.rootPath,
    ...(metadata ? { metadata } : {}),
    ...(relatedMcpTools.length > 0 ? { relatedMcpTools } : {}),
    ...(relatedMcpResources.length > 0 ? { relatedMcpResources } : {}),
    ...(relatedMcpPrompts.length > 0 ? { relatedMcpPrompts } : {})
  };
}

function discoverSkillMarkdownFiles(rootPath: string): string[] {
  if (!existsSync(rootPath)) {
    return [];
  }

  const rootStat = statSync(rootPath);
  if (!rootStat.isDirectory()) {
    return basename(rootPath).toLowerCase() === "skill.md" ? [rootPath] : [];
  }

  const stack: string[] = [rootPath];
  const found: string[] = [];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }

    const entries = readdirSync(current, {
      withFileTypes: true
    });

    for (const entry of entries) {
      const fullPath = resolve(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }

      if (entry.isFile() && entry.name.toLowerCase() === "skill.md") {
        found.push(fullPath);
      }
    }
  }

  return found;
}

export class FileSystemSkillCatalog implements SkillCatalog {
  private readonly entriesByName = new Map<string, SkillEntry>();

  constructor(options: FileSystemSkillCatalogOptions = {}) {
    const cwd = options.cwd ?? process.cwd();
    const roots = options.roots ?? [];

    for (const rawRoot of roots) {
      const rootPath = resolveRootPath(rawRoot, cwd);
      const markdownFiles = discoverSkillMarkdownFiles(rootPath);

      for (const markdownPath of markdownFiles) {
        const resolvedMarkdown = resolveSkillMarkdownPath(markdownPath);
        let markdownContent = "";
        try {
          markdownContent = readFileSync(resolvedMarkdown, "utf8");
        } catch {
          markdownContent = "";
        }
        const summary = buildSkillSummary({
          rootPath,
          markdownPath: resolvedMarkdown,
          markdownContent
        });
        const normalized = normalizeName(summary.name);
        if (!normalized || this.entriesByName.has(normalized)) {
          continue;
        }

        const entry = {
          summary
        };
        this.entriesByName.set(normalized, entry);
        for (const alias of summary.aliases ?? []) {
          const normalizedAlias = normalizeName(alias);
          if (normalizedAlias && !this.entriesByName.has(normalizedAlias)) {
            this.entriesByName.set(normalizedAlias, entry);
          }
        }
      }
    }
  }

  listSkills(): SkillSummary[] {
    return [...new Set(this.entriesByName.values())]
      .map((entry) => ({ ...entry.summary }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  getSkill(name: string): SkillSummary | null {
    const entry = this.entriesByName.get(normalizeName(name));
    return entry ? { ...entry.summary } : null;
  }

  loadSkill(name: string): LoadedSkill | null {
    const entry = this.entriesByName.get(normalizeName(name));
    if (!entry) {
      return null;
    }

    try {
      const markdownContent = readFileSync(entry.summary.path, "utf8");
      return {
        ...entry.summary,
        markdownContent
      };
    } catch {
      return null;
    }
  }
}
