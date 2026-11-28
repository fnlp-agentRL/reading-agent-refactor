import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { FileSystemSkillCatalog } from "../src/index.js";

describe("FileSystemSkillCatalog", () => {
  it("indexes SKILL.md frontmatter names, descriptions, aliases, and related MCP tools", () => {
    const tempRoot = mkdtempSync(resolve(tmpdir(), "reading-skill-catalog-"));
    try {
      const skillDir = resolve(tempRoot, "3.peak-calling");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        resolve(skillDir, "SKILL.md"),
        [
          "---",
          "name: peak-calling",
          "description: Perform peak calling for ChIP-seq or ATAC-seq data using MACS3.",
          "---",
          "",
          "# Peak Calling",
          "",
          "Call:",
          "",
          "- `mcp__project-init-tools__project_init`",
          "- `mcp__macs2-tools__run_macs2`"
        ].join("\n"),
        "utf8"
      );

      const catalog = new FileSystemSkillCatalog({
        roots: [tempRoot]
      });

      expect(catalog.listSkills()).toEqual([
        expect.objectContaining({
          name: "peak-calling",
          summary: "Perform peak calling for ChIP-seq or ATAC-seq data using MACS3.",
          aliases: ["3.peak-calling"],
          relativePath: "3.peak-calling/SKILL.md",
          relatedMcpTools: ["mcp__macs2-tools__run_macs2", "mcp__project-init-tools__project_init"]
        })
      ]);
      expect(catalog.getSkill("3.peak-calling")?.name).toBe("peak-calling");
      expect(catalog.loadSkill("peak-calling")?.markdownContent).toContain("# Peak Calling");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("uses loose frontmatter parsing for ChromSkills-style non-strict YAML", () => {
    const tempRoot = mkdtempSync(resolve(tmpdir(), "reading-skill-catalog-loose-"));
    try {
      const skillDir = resolve(tempRoot, "4.ATACseq-QC");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        resolve(skillDir, "SKILL.md"),
        [
          "---",
          "name: ATACseq-QC",
          "description:Performs ATAC-specific biological validation: TSS enrichment and fragment size checks.",
          "---",
          "",
          "# ATAC-seq Quality Control",
          "",
          "Call `mcp__qc-tools__run_ataqv_qc`."
        ].join("\n"),
        "utf8"
      );

      const catalog = new FileSystemSkillCatalog({
        roots: [tempRoot]
      });

      expect(catalog.listSkills()[0]).toEqual(
        expect.objectContaining({
          name: "ATACseq-QC",
          summary: "Performs ATAC-specific biological validation: TSS enrichment and fragment size checks.",
          aliases: ["4.ATACseq-QC"],
          relatedMcpTools: ["mcp__qc-tools__run_ataqv_qc"]
        })
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("extracts structured metadata plus MCP resources and prompts from frontmatter and sections", () => {
    const tempRoot = mkdtempSync(resolve(tmpdir(), "reading-skill-catalog-metadata-"));
    try {
      const skillDir = resolve(tempRoot, "bed-standardization");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        resolve(skillDir, "SKILL.md"),
        [
          "---",
          "name: bed-standardization",
          "description: Standardize BED chromosome names and capture the output summary.",
          "inputs:",
          "  - name: input_bed",
          "    description: Path to the input BED file.",
          "    required: true",
          "outputs:",
          "  - name: output_bed",
          "    description: Path for the normalized BED file.",
          "tags: [bed, normalization]",
          "scenarios:",
          "  - Normalize chromosome prefixes",
          "prerequisites:",
          "  - Input BED file is accessible",
          "relatedMcpResources:",
          "  - server: docs",
          "    uri: docs://bed-spec",
          "relatedMcpPrompts:",
          "  - server: workflow",
          "    name: summarize-bed-output",
          "---",
          "",
          "# BED Standardization",
          "",
          "Call `mcp__file-format-tools__standardize_bed_chrom_names`.",
          "",
          "## Inputs",
          "- output_dir: Directory for side outputs",
          "",
          "## Outputs",
          "- report_path: Text summary path",
          "",
          "## Tags",
          "- genomics",
          "",
          "## Scenarios",
          "- Prepare BED files for downstream browsers",
          "",
          "## Prerequisites",
          "- Chromosome names may be mixed",
          "",
          "## Related MCP Resources",
          "- docs::docs://browser-compatibility",
          "",
          "## Related MCP Prompts",
          "- workflow::explain-bed-normalization"
        ].join("\n"),
        "utf8"
      );

      const catalog = new FileSystemSkillCatalog({
        roots: [tempRoot]
      });

      expect(catalog.listSkills()).toEqual([
        expect.objectContaining({
          name: "bed-standardization",
          relatedMcpTools: ["mcp__file-format-tools__standardize_bed_chrom_names"],
          relatedMcpResources: [
            { server: "docs", uri: "docs://bed-spec" },
            { server: "docs", uri: "docs://browser-compatibility" }
          ],
          relatedMcpPrompts: [
            { server: "workflow", name: "explain-bed-normalization" },
            { server: "workflow", name: "summarize-bed-output" }
          ],
          metadata: {
            inputs: [
              { name: "input_bed", description: "Path to the input BED file.", required: true },
              { name: "output_dir", description: "Directory for side outputs" }
            ],
            outputs: [
              { name: "output_bed", description: "Path for the normalized BED file." },
              { name: "report_path", description: "Text summary path" }
            ],
            tags: ["bed", "genomics", "normalization"],
            scenarios: ["Normalize chromosome prefixes", "Prepare BED files for downstream browsers"],
            prerequisites: ["Chromosome names may be mixed", "Input BED file is accessible"]
          }
        })
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
