export interface PromptTool {
  name: string;
  description: string;
}

export interface PromptSkill {
  name: string;
  description: string;
  location?: string;
  relatedMcpTools?: string[];
  relatedMcpResources?: Array<{
    server: string;
    uri: string;
  }>;
  relatedMcpPrompts?: Array<{
    server: string;
    name: string;
  }>;
  metadata?: {
    tags?: string[];
    scenarios?: string[];
    inputs?: Array<{
      name: string;
      description?: string;
    }>;
    outputs?: Array<{
      name: string;
      description?: string;
    }>;
    prerequisites?: string[];
  };
}

export interface PromptSection {
  title: string;
  lines: string[];
}

export interface AgentPromptInput {
  identity: string;
  tools?: PromptTool[];
  skills?: PromptSkill[];
  sections?: PromptSection[];
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function normalizeText(value: string | undefined): string {
  return (value ?? "").trim();
}

function renderToolingBlock(tools: PromptTool[]): string[] {
  const lines = [
    "## Tooling",
    "Tool availability (filtered by policy):",
    "Tool names are case-sensitive. Call tools exactly as listed."
  ];

  if (tools.length === 0) {
    lines.push("- (none): No tools are currently available.");
    return lines;
  }

  const sorted = [...tools].sort((left, right) => left.name.localeCompare(right.name));
  for (const tool of sorted) {
    const description = normalizeText(tool.description) || "No description available.";
    lines.push(`- ${tool.name}: ${description}`);
  }
  return lines;
}

function renderSkillsBlock(skills: PromptSkill[]): string[] {
  const lines = [
    "## Skills (mandatory)",
    "Before replying: scan <available_skills>",
    "<available_skills>"
  ];

  if (skills.length === 0) {
    lines.push("  <!-- none -->");
    lines.push("</available_skills>");
    return lines;
  }

  const sorted = [...skills].sort((left, right) => left.name.localeCompare(right.name));
  for (const skill of sorted) {
    const name = escapeXml(skill.name);
    const description = escapeXml(normalizeText(skill.description) || "No description available.");
    const location = escapeXml(normalizeText(skill.location));
    const relatedMcpTools = (skill.relatedMcpTools ?? [])
      .map((tool) => normalizeText(tool))
      .filter((tool) => tool.length > 0)
      .slice(0, 12);
    const relatedMcpResources = (skill.relatedMcpResources ?? [])
      .map((resource) => normalizeText(`${resource.server}::${resource.uri}`))
      .filter((resource) => resource.length > 0)
      .slice(0, 8);
    const relatedMcpPrompts = (skill.relatedMcpPrompts ?? [])
      .map((prompt) => normalizeText(`${prompt.server}::${prompt.name}`))
      .filter((prompt) => prompt.length > 0)
      .slice(0, 8);
    const tags = (skill.metadata?.tags ?? []).map((tag) => normalizeText(tag)).filter((tag) => tag.length > 0).slice(0, 8);
    const scenarios = (skill.metadata?.scenarios ?? [])
      .map((scenario) => normalizeText(scenario))
      .filter((scenario) => scenario.length > 0)
      .slice(0, 6);
    lines.push("  <skill>");
    lines.push(`    <name>${name}</name>`);
    lines.push(`    <description>${description}</description>`);
    if (relatedMcpTools.length > 0) {
      lines.push("    <related_mcp_tools>");
      for (const tool of relatedMcpTools) {
        lines.push(`      <tool>${escapeXml(tool)}</tool>`);
      }
      lines.push("    </related_mcp_tools>");
    }
    if (relatedMcpResources.length > 0) {
      lines.push("    <related_mcp_resources>");
      for (const resource of relatedMcpResources) {
        lines.push(`      <resource>${escapeXml(resource)}</resource>`);
      }
      lines.push("    </related_mcp_resources>");
    }
    if (relatedMcpPrompts.length > 0) {
      lines.push("    <related_mcp_prompts>");
      for (const prompt of relatedMcpPrompts) {
        lines.push(`      <prompt>${escapeXml(prompt)}</prompt>`);
      }
      lines.push("    </related_mcp_prompts>");
    }
    if (tags.length > 0) {
      lines.push("    <tags>");
      for (const tag of tags) {
        lines.push(`      <tag>${escapeXml(tag)}</tag>`);
      }
      lines.push("    </tags>");
    }
    if (scenarios.length > 0) {
      lines.push("    <scenarios>");
      for (const scenario of scenarios) {
        lines.push(`      <scenario>${escapeXml(scenario)}</scenario>`);
      }
      lines.push("    </scenarios>");
    }
    if (location) {
      lines.push(`    <location>${location}</location>`);
    }
    lines.push("  </skill>");
  }

  lines.push("</available_skills>");
  return lines;
}

function renderSections(sections: PromptSection[]): string[] {
  const lines: string[] = [];
  for (const section of sections) {
    const title = normalizeText(section.title);
    if (!title) {
      continue;
    }
    lines.push(`## ${title}`);
    const sectionLines = section.lines.map((line) => normalizeText(line)).filter((line) => line.length > 0);
    if (sectionLines.length === 0) {
      lines.push("(none)");
      continue;
    }
    lines.push(...sectionLines);
  }
  return lines;
}

export function buildAgentSystemPrompt(input: AgentPromptInput): string {
  const identity = normalizeText(input.identity) || "You are a runtime assistant.";
  const tools = input.tools ?? [];
  const skills = input.skills ?? [];
  const sections = input.sections ?? [];

  return [
    identity,
    ...renderToolingBlock(tools),
    ...renderSkillsBlock(skills),
    ...renderSections(sections)
  ].join("\n");
}
