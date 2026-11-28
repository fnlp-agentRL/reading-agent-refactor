import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runPaperReaderSubAgent, runSummarySubAgent, type ReadingPaperReaderJobState } from "../src/reading/sub-agents.js";
import type { ReadingAgentBackend, ReadingPaperDigest } from "../src/reading/types.js";

describe("reading sub-agents", () => {
  afterEach(() => {
    delete process.env.READING_FILE_TOOL_ROOTS;
    delete process.env.READING_AGENT_SUMMARY_MODE;
  });

  it("splits deterministic limitation evidence into readable open questions", async () => {
    process.env.READING_AGENT_SUMMARY_MODE = "deterministic";
    const digest: ReadingPaperDigest = {
      candidateId: "arxiv:2501.00001",
      paperId: "2501.00001",
      title: "Evidence Paper",
      sourceMode: "arxiv",
      arxivId: "2501.00001",
      abstract: "abstract",
      contribution: "contribution",
      method: "method",
      experiments: "experiments",
      limitations: "样本规模有限；只评估了单一任务。\n2. 没有报告长期稳定性。",
      keyTerms: ["evidence"],
      updatedAt: new Date().toISOString()
    };
    const summary = await runSummarySubAgent({
      backend: { summarize: vi.fn(), searchLiterature: vi.fn(), readPaper: vi.fn(), recallPaper: vi.fn() } as unknown as ReadingAgentBackend,
      userQuery: "总结",
      sourceMode: "arxiv",
      papers: [digest],
      sessionKey: "test:summary"
    });
    expect(summary.openQuestions).toEqual([
      "样本规模有限；",
      "只评估了单一任务。",
      "没有报告长期稳定性。"
    ]);
  });

  it("bounds deterministic evidence snippets without dropping evidence categories", async () => {
    process.env.READING_AGENT_SUMMARY_MODE = "deterministic";
    const long = "x".repeat(1000);
    const digest: ReadingPaperDigest = {
      candidateId: "arxiv:2501.00002",
      paperId: "2501.00002",
      title: "Bounded Evidence Paper",
      sourceMode: "arxiv",
      arxivId: "2501.00002",
      abstract: long,
      contribution: long,
      method: long,
      experiments: long,
      limitations: long,
      keyTerms: ["bounded"],
      updatedAt: new Date().toISOString()
    };
    const summary = await runSummarySubAgent({
      backend: { summarize: vi.fn(), searchLiterature: vi.fn(), readPaper: vi.fn(), recallPaper: vi.fn() } as unknown as ReadingAgentBackend,
      userQuery: "总结",
      sourceMode: "arxiv",
      papers: [digest],
      sessionKey: "test:summary:bounded"
    });
    expect(summary.overview.length).toBeLessThan(900);
    expect(summary.paperSummaries[0]?.oneLine.length).toBeLessThan(600);
    expect(summary.overview).toContain("核心贡献");
    expect(summary.overview).toContain("方法");
    expect(summary.overview).toContain("实验");
  });

  it("falls back to readPaper when MinerU returns an error payload", async () => {
    const readPaper = vi.fn(async () => ({
      candidateId: "arxiv:1706.03762",
      paperId: "1706.03762",
      title: "Attention Is All You Need",
      sourceMode: "arxiv" as const,
      arxivId: "1706.03762",
      abstract: "Transformer",
      contribution: "reader contribution",
      method: "reader method",
      experiments: "reader experiments",
      limitations: "reader limitations",
      keyTerms: ["transformer"],
      updatedAt: new Date().toISOString()
    }));

    const digest = await runPaperReaderSubAgent({
      backend: {
        readPaper,
        summarize: vi.fn(),
        searchLiterature: vi.fn(),
        recallPaper: vi.fn(),
        mineruPdfToMarkdown: vi.fn(async () => ({
          status: "error",
          error: "mineru_service_not_configured",
          hint: "Set READING_MINERU_SERVICE_URL to enable PDF parsing."
        }))
      },
      candidate: {
        candidateId: "arxiv:1706.03762",
        paperId: "1706.03762",
        title: "Attention Is All You Need",
        sourceMode: "arxiv",
        arxivId: "1706.03762",
        abstract: "Transformer",
        pdfPath: "/tmp/1706.03762.pdf"
      },
      sessionKey: "feishu:reading:test"
    });

    expect(readPaper).toHaveBeenCalledOnce();
    expect(digest.contribution).toBe("reader contribution");
  });

  it("opens the MinerU circuit after the first backend failure within a Reading job", async () => {
    const jobState: ReadingPaperReaderJobState = {
      mineruAvailability: "unknown"
    };
    const readPaper = vi.fn(async (input: Parameters<ReadingAgentBackend["readPaper"]>[0]) => ({
      candidateId: input.candidate.candidateId,
      paperId: input.candidate.candidateId,
      title: input.candidate.title,
      sourceMode: input.candidate.sourceMode,
      arxivId: input.candidate.arxivId,
      abstract: "metadata fallback",
      contribution: "fallback contribution",
      method: "fallback method",
      experiments: "",
      limitations: "",
      keyTerms: [],
      updatedAt: new Date().toISOString()
    }));
    const mineruPdfToMarkdown = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("fetch failed");
    });
    const backend: ReadingAgentBackend = {
      readPaper,
      summarize: vi.fn(),
      searchLiterature: vi.fn(),
      recallPaper: vi.fn(),
      mineruPdfToMarkdown
    };

    const digests = await Promise.all(
      ["2401.00001", "2401.00002"].map((arxivId) =>
        runPaperReaderSubAgent({
          backend,
          candidate: {
            candidateId: `arxiv:${arxivId}`,
            paperId: arxivId,
            title: `Paper ${arxivId}`,
            sourceMode: "arxiv",
            arxivId,
            pdfPath: `/tmp/${arxivId}.pdf`
          },
          sessionKey: "feishu:reading:mineru-circuit",
          jobState
        })
      )
    );

    expect(mineruPdfToMarkdown).toHaveBeenCalledOnce();
    expect(jobState).toMatchObject({
      mineruAvailability: "unavailable",
      mineruUnavailableReason: "fetch failed",
      mineruFailureCount: 1
    });
    expect(digests.map((digest) => digest.contribution)).toEqual([
      "fallback contribution",
      "fallback contribution"
    ]);
  });

  it("does not call MinerU again after the job circuit is open", async () => {
    const jobState: ReadingPaperReaderJobState = {
      mineruAvailability: "unknown"
    };
    const mineruPdfToMarkdown = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    const backend: ReadingAgentBackend = {
      readPaper: vi.fn(async (input) => ({
        candidateId: input.candidate.candidateId,
        paperId: input.candidate.paperId,
        title: input.candidate.title,
        sourceMode: input.candidate.sourceMode,
        arxivId: input.candidate.arxivId,
        abstract: "fallback",
        contribution: "fallback",
        method: "",
        experiments: "",
        limitations: "",
        keyTerms: [],
        updatedAt: new Date().toISOString()
      })),
      summarize: vi.fn(),
      searchLiterature: vi.fn(),
      recallPaper: vi.fn(),
      mineruPdfToMarkdown
    };

    const candidate = {
      candidateId: "arxiv:2401.00003",
      paperId: "2401.00003",
      title: "Paper 2401.00003",
      sourceMode: "arxiv" as const,
      arxivId: "2401.00003",
      pdfPath: "/tmp/2401.00003.pdf"
    };

    await runPaperReaderSubAgent({
      backend,
      candidate,
      sessionKey: "feishu:reading:mineru-circuit-sequential",
      jobState
    });
    await runPaperReaderSubAgent({
      backend,
      candidate: { ...candidate, candidateId: "arxiv:2401.00004", arxivId: "2401.00004" },
      sessionKey: "feishu:reading:mineru-circuit-sequential",
      jobState
    });

    expect(mineruPdfToMarkdown).toHaveBeenCalledOnce();
    expect(jobState.mineruFailureCount).toBe(1);
  });

  it("uses pdf_path returned by readPaper to continue with MinerU", async () => {
    const readPaper = vi.fn(async () => ({
      candidateId: "doi:10.1234/example",
      paperId: "doi:10.1234/example",
      title: "Recovered DOI Paper",
      sourceMode: "arxiv" as const,
      doi: "10.1234/example",
      abstract: "metadata-only read",
      contribution: "metadata-only contribution",
      method: "",
      experiments: "",
      limitations: "",
      keyTerms: [],
      artifacts: {
        pdf_path: "/tmp/recovered-doi.pdf"
      },
      updatedAt: new Date().toISOString()
    }));
    const mineruPdfToMarkdown = vi.fn(async () => ({
      status: "success",
      title: "Recovered DOI Paper",
      abstract: "mineru abstract",
      contribution: "mineru contribution",
      method: "mineru method",
      experiments: "mineru experiments",
      limitations: "mineru limitations",
      key_terms: ["doi", "mineru"]
    }));

    const digest = await runPaperReaderSubAgent({
      backend: {
        readPaper,
        summarize: vi.fn(),
        searchLiterature: vi.fn(),
        recallPaper: vi.fn(),
        mineruPdfToMarkdown
      },
      candidate: {
        candidateId: "doi:10.1234/example",
        paperId: "doi:10.1234/example",
        title: "Recovered DOI Paper",
        sourceMode: "arxiv",
        doi: "10.1234/example",
        abstract: "metadata-only candidate",
        metadata: {
          authors: ["Alice Zhang", "Bob Chen"],
          year: 2024,
          venue: "Physical Review B"
        }
      },
      sessionKey: "feishu:reading:test"
    });

    expect(readPaper).toHaveBeenCalledOnce();
    expect(mineruPdfToMarkdown).toHaveBeenCalledOnce();
    expect(mineruPdfToMarkdown).toHaveBeenCalledWith({
      pdfPath: "/tmp/recovered-doi.pdf",
      arxivId: undefined
    });
    expect(digest.contribution).toBe("mineru contribution");
    expect(digest.authors).toEqual(["Alice Zhang", "Bob Chen"]);
    expect(digest.year).toBe(2024);
    expect(digest.venue).toBe("Physical Review B");
    expect(digest.doi).toBe("10.1234/example");
  });

  it("fetches arXiv assets and retries MinerU when the provided pdfPath fails", async () => {
    const readPaper = vi.fn(async () => ({
      candidateId: "arxiv:2312.03985",
      paperId: "2312.03985",
      title: "Integration of graphene-based superconducting quantum circuits in 3D cavity",
      sourceMode: "arxiv" as const,
      arxivId: "2312.03985",
      abstract: "identifier-only digest",
      contribution: "identifier-only contribution",
      method: "identifier-only method",
      experiments: "identifier-only experiments",
      limitations: "identifier-only limitations",
      keyTerms: [],
      updatedAt: new Date().toISOString()
    }));
    const fetchArxivAssets = vi.fn(async () => ({
      status: "ok",
      arxiv_id: "2312.03985",
      pdf_path: "/tmp/fetched/2312.03985.pdf"
    }));
    const mineruPdfToMarkdown = vi
      .fn()
      .mockResolvedValueOnce({
        status: "error",
        error: "local_pdf_not_readable"
      })
      .mockResolvedValueOnce({
        status: "success",
        title: "Integration of graphene-based superconducting quantum circuits in 3D cavity",
        abstract: "retried fetched pdf abstract",
        contribution: "retried fetched pdf contribution",
        method: "retried fetched pdf method",
        experiments: "retried fetched pdf experiments",
        limitations: "retried fetched pdf limitations",
        key_terms: ["graphene", "3d cavity"]
      });

    const digest = await runPaperReaderSubAgent({
      backend: {
        readPaper,
        summarize: vi.fn(),
        searchLiterature: vi.fn(),
        recallPaper: vi.fn(),
        fetchArxivAssets,
        mineruPdfToMarkdown
      },
      candidate: {
        candidateId: "arxiv:2312.03985",
        paperId: "2312.03985",
        title: "Integration of graphene-based superconducting quantum circuits in 3D cavity",
        sourceMode: "arxiv",
        arxivId: "2312.03985",
        abstract: "",
        pdfPath: "/workspace/arxiv/pdfs/2312.03985.pdf"
      },
      sessionKey: "feishu:reading:test"
    });

    expect(readPaper).toHaveBeenCalledOnce();
    expect(fetchArxivAssets).toHaveBeenCalledOnce();
    expect(fetchArxivAssets).toHaveBeenCalledWith({
      arxivId: "2312.03985"
    });
    expect(mineruPdfToMarkdown).toHaveBeenCalledTimes(2);
    expect(mineruPdfToMarkdown).toHaveBeenNthCalledWith(1, {
      pdfPath: "/workspace/arxiv/pdfs/2312.03985.pdf",
      arxivId: "2312.03985"
    });
    expect(mineruPdfToMarkdown).toHaveBeenNthCalledWith(2, {
      pdfPath: "/tmp/fetched/2312.03985.pdf",
      arxivId: "2312.03985"
    });
    expect(digest.contribution).toBe("retried fetched pdf contribution");
  });

  it("skips MinerU when candidate metadata already has markdown_path artifacts", async () => {
    const readPaper = vi.fn(async (input: { candidate: { title: string } }) => ({
      candidateId: "arxiv:2408.06174",
      paperId: "2408.06174",
      title: input.candidate.title,
      sourceMode: "arxiv" as const,
      arxivId: "2408.06174",
      abstract: "read api abstract",
      contribution: "read api contribution",
      method: "read api method",
      experiments: "read api experiments",
      limitations: "read api limitations",
      keyTerms: ["read", "api"],
      updatedAt: new Date().toISOString()
    }));
    const mineruPdfToMarkdown = vi.fn(async () => ({
      status: "success",
      title: "should not run"
    }));

    const digest = await runPaperReaderSubAgent({
      backend: {
        readPaper,
        summarize: vi.fn(),
        searchLiterature: vi.fn(),
        recallPaper: vi.fn(),
        mineruPdfToMarkdown
      },
      candidate: {
        candidateId: "arxiv:2408.06174",
        paperId: "2408.06174",
        title: "Carrier Injection and Manipulation of Charge-Density Wave",
        sourceMode: "arxiv",
        arxivId: "2408.06174",
        abstract: "",
        pdfPath: "/workspace/papers/2408.06174.pdf",
        metadata: {
          markdown_path: "/workspace/papers/2408.06174/2408.06174.md",
          structured_path: "/workspace/papers/2408.06174/2408.06174.structured.json",
          references_path: "/workspace/papers/2408.06174/2408.06174.references.json",
          has_full_text: true
        }
      },
      sessionKey: "feishu:reading:test"
    });

    expect(mineruPdfToMarkdown).not.toHaveBeenCalled();
    expect(readPaper).toHaveBeenCalledOnce();
    expect(digest.contribution).toBe("read api contribution");
  });

  it("reads artifact payload when output_dir is under static trusted root", async () => {
    process.env.READING_FILE_TOOL_ROOTS = "/tmp";
    const outputDir = await mkdtemp("/tmp/reading-artifacts-");
    const markdownPath = join(outputDir, "paper.md");
    const structuredPath = join(outputDir, "paper.structured.json");
    const metaPath = join(outputDir, "paper.meta.json");
    await writeFile(markdownPath, "# Trusted Artifact Title\n\nBody", "utf8");
    await writeFile(
      structuredPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["trusted abstract marker"]
          }
        }
      }),
      "utf8"
    );
    await writeFile(metaPath, JSON.stringify({ title: "meta title" }), "utf8");

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper: vi.fn(async () => {
            throw new Error("should_not_fallback");
          }),
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          mineruPdfToMarkdown: vi.fn(async () => ({
            status: "ok",
            markdown_path: markdownPath,
            structured_path: structuredPath,
            meta_path: metaPath,
            output_dir: outputDir
          }))
        },
        candidate: {
          candidateId: "arxiv:1234.5678",
          paperId: "1234.5678",
          title: "Candidate Title",
          sourceMode: "arxiv",
          arxivId: "1234.5678",
          abstract: "",
          pdfPath: "/tmp/1234.5678.pdf"
        },
        sessionKey: "feishu:reading:test"
      });

      expect(digest.abstract).toContain("trusted abstract marker");
      expect(digest.title).toBe("Trusted Artifact Title");
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  it("does not read artifact payload from untrusted absolute paths", async () => {
    const unsafeDir = await mkdtemp(join(process.cwd(), ".tmp-reading-untrusted-"));
    const structuredPath = join(unsafeDir, "leak.structured.json");
    await writeFile(
      structuredPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["LEAK_MARKER_SHOULD_NOT_APPEAR"]
          }
        }
      }),
      "utf8"
    );

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper: vi.fn(async () => {
            throw new Error("should_not_fallback");
          }),
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          mineruPdfToMarkdown: vi.fn(async () => ({
            status: "ok",
            structured_path: structuredPath
          }))
        },
        candidate: {
          candidateId: "arxiv:9999.0001",
          paperId: "9999.0001",
          title: "Safe Title",
          sourceMode: "arxiv",
          arxivId: "9999.0001",
          abstract: "",
          pdfPath: "/tmp/9999.0001.pdf"
        },
        sessionKey: "feishu:reading:test"
      });

      expect(digest.abstract).not.toContain("LEAK_MARKER_SHOULD_NOT_APPEAR");
      expect(digest.title).toBe("Safe Title");
    } finally {
      await rm(unsafeDir, { recursive: true, force: true });
    }
  });

  it("does not trust mineru output_dir when it escapes static trusted roots", async () => {
    const unsafeDir = await mkdtemp(join(process.cwd(), ".tmp-reading-escape-"));
    const structuredPath = join(unsafeDir, "escape.structured.json");
    await writeFile(
      structuredPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["ESCAPE_MARKER_SHOULD_NOT_APPEAR"]
          }
        }
      }),
      "utf8"
    );

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper: vi.fn(async () => {
            throw new Error("should_not_fallback");
          }),
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          mineruPdfToMarkdown: vi.fn(async () => ({
            status: "ok",
            structured_path: structuredPath,
            output_dir: "/"
          }))
        },
        candidate: {
          candidateId: "arxiv:9999.0002",
          paperId: "9999.0002",
          title: "Safe Title",
          sourceMode: "arxiv",
          arxivId: "9999.0002",
          abstract: "",
          pdfPath: "/tmp/9999.0002.pdf"
        },
        sessionKey: "feishu:reading:test"
      });

      expect(digest.abstract).not.toContain("ESCAPE_MARKER_SHOULD_NOT_APPEAR");
      expect(digest.title).toBe("Safe Title");
    } finally {
      await rm(unsafeDir, { recursive: true, force: true });
    }
  });

  it("resolves relative artifact paths from trusted output_dir before global roots", async () => {
    process.env.READING_FILE_TOOL_ROOTS = "/tmp";
    const outputDir = await mkdtemp("/tmp/reading-artifacts-priority-");
    const relativeStructured = "paper.structured.json";
    const globalConflictPath = join("/tmp", relativeStructured);
    const outputDirPath = join(outputDir, relativeStructured);
    await writeFile(
      globalConflictPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["GLOBAL_CONFLICT_MARKER"]
          }
        }
      }),
      "utf8"
    );
    await writeFile(
      outputDirPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["OUTPUT_DIR_MARKER"]
          }
        }
      }),
      "utf8"
    );

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper: vi.fn(async () => {
            throw new Error("should_not_fallback");
          }),
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          mineruPdfToMarkdown: vi.fn(async () => ({
            status: "ok",
            structured_path: relativeStructured,
            output_dir: outputDir
          }))
        },
        candidate: {
          candidateId: "arxiv:9999.0003",
          paperId: "9999.0003",
          title: "Safe Title",
          sourceMode: "arxiv",
          arxivId: "9999.0003",
          abstract: "",
          pdfPath: "/tmp/9999.0003.pdf"
        },
        sessionKey: "feishu:reading:test"
      });

      expect(digest.abstract).toContain("OUTPUT_DIR_MARKER");
      expect(digest.abstract).not.toContain("GLOBAL_CONFLICT_MARKER");
    } finally {
      await rm(outputDir, { recursive: true, force: true });
      await rm(globalConflictPath, { force: true });
    }
  });

  it("does not resolve relative artifact paths without trusted output_dir", async () => {
    const relativeStructured = "paper.relative-leak.json";
    const globalConflictPath = join("/tmp", relativeStructured);
    await writeFile(
      globalConflictPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["RELATIVE_LEAK_MARKER_SHOULD_NOT_APPEAR"]
          }
        }
      }),
      "utf8"
    );

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper: vi.fn(async () => {
            throw new Error("should_not_fallback");
          }),
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          mineruPdfToMarkdown: vi.fn(async () => ({
            status: "ok",
            structured_path: relativeStructured,
            output_dir: "/"
          }))
        },
        candidate: {
          candidateId: "arxiv:9999.0004",
          paperId: "9999.0004",
          title: "Safe Title",
          sourceMode: "arxiv",
          arxivId: "9999.0004",
          abstract: "",
          pdfPath: "/tmp/9999.0004.pdf"
        },
        sessionKey: "feishu:reading:test"
      });

      expect(digest.abstract).not.toContain("RELATIVE_LEAK_MARKER_SHOULD_NOT_APPEAR");
    } finally {
      await rm(globalConflictPath, { force: true });
    }
  });

  it("does not allow symlink escape outside trusted roots", async () => {
    const fixture = await mkdtemp("/tmp/reading-symlink-policy-");
    const trustedDir = join(fixture, "trusted");
    const outsideDir = join(fixture, "outside");
    await mkdir(trustedDir); await mkdir(outsideDir);
    process.env.READING_FILE_TOOL_ROOTS = trustedDir;
    const targetPath = join(outsideDir, "escape-target.json");
    const symlinkPath = join(trustedDir, "escape.json");
    await writeFile(
      targetPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["SYMLINK_ESCAPE_MARKER_SHOULD_NOT_APPEAR"]
          }
        }
      }),
      "utf8"
    );
    await symlink(targetPath, symlinkPath);

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper: vi.fn(async () => {
            throw new Error("should_not_fallback");
          }),
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          mineruPdfToMarkdown: vi.fn(async () => ({
            status: "ok",
            structured_path: symlinkPath,
            output_dir: trustedDir
          }))
        },
        candidate: {
          candidateId: "arxiv:9999.0005",
          paperId: "9999.0005",
          title: "Safe Title",
          sourceMode: "arxiv",
          arxivId: "9999.0005",
          abstract: "",
          pdfPath: "/tmp/9999.0005.pdf"
        },
        sessionKey: "feishu:reading:test"
      });

      expect(digest.abstract).not.toContain("SYMLINK_ESCAPE_MARKER_SHOULD_NOT_APPEAR");
    } finally {
      await rm(symlinkPath, { force: true });
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it("reuses fetch_assets digest and skips readPaper when structured artifacts are available", async () => {
    process.env.READING_FILE_TOOL_ROOTS = "/tmp";
    const outputDir = await mkdtemp("/tmp/reading-artifacts-fetch-assets-");
    const structuredPath = join(outputDir, "paper.structured.json");
    await writeFile(
      structuredPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["FETCH_ASSETS_ARTIFACT_MARKER"]
          }
        }
      }),
      "utf8"
    );

    const readPaper = vi.fn(async () => ({
      candidateId: "arxiv:2501.01234",
      paperId: "2501.01234",
      title: "Reader Final Title",
      sourceMode: "arxiv" as const,
      arxivId: "2501.01234",
      abstract: "reader abstract",
      contribution: "reader final contribution",
      method: "reader method",
      experiments: "reader experiments",
      limitations: "reader limitations",
      keyTerms: ["reader", "final"],
      updatedAt: new Date().toISOString()
    }));

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper,
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          fetchArxivAssets: vi.fn(async () => ({
            status: "ok",
            arxiv_id: "2501.01234",
            structured_path: structuredPath,
            output_dir: outputDir
          }))
        },
        candidate: {
          candidateId: "arxiv:2501.01234",
          paperId: "2501.01234",
          title: "Safe Title",
          sourceMode: "arxiv",
          arxivId: "2501.01234",
          abstract: "",
          pdfPath: ""
        },
        sessionKey: "feishu:reading:test"
      });

      expect(readPaper).not.toHaveBeenCalled();
      expect(digest.abstract).toContain("FETCH_ASSETS_ARTIFACT_MARKER");
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  it("falls back to readPaper when fetch_assets artifacts are present but unreadable", async () => {
    const readPaper = vi.fn(async (input: { candidate: { title: string } }) => ({
      candidateId: "arxiv:2501.09999",
      paperId: "2501.09999",
      title: input.candidate.title,
      sourceMode: "arxiv" as const,
      arxivId: "2501.09999",
      abstract: "reader abstract fallback",
      contribution: "reader contribution fallback",
      method: "reader method fallback",
      experiments: "reader experiments fallback",
      limitations: "reader limitations fallback",
      keyTerms: ["reader", "fallback"],
      updatedAt: new Date().toISOString()
    }));

    const digest = await runPaperReaderSubAgent({
      backend: {
        readPaper,
        summarize: vi.fn(),
        searchLiterature: vi.fn(),
        recallPaper: vi.fn(),
        fetchArxivAssets: vi.fn(async () => ({
          status: "ok",
          arxiv_id: "2501.09999",
          structured_path: "/tmp/untrusted-artifacts/2501.09999.structured.json",
          output_dir: "/tmp/untrusted-artifacts"
        }))
      },
      candidate: {
        candidateId: "arxiv:2501.09999",
        paperId: "2501.09999",
        title: "Potentially stale artifacts title",
        sourceMode: "arxiv",
        arxivId: "2501.09999",
        abstract: "",
        pdfPath: ""
      },
      sessionKey: "feishu:reading:test"
    });

    expect(readPaper).toHaveBeenCalledOnce();
    expect(digest.contribution).toBe("reader contribution fallback");
  });

  it("does not read absolute /tmp artifact paths without configured trusted roots", async () => {
    const structuredPath = `/tmp/reading-absolute-leak-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    await writeFile(
      structuredPath,
      JSON.stringify({
        section: {
          abstract: {
            paragraphs: ["ABSOLUTE_TMP_LEAK_MARKER_SHOULD_NOT_APPEAR"]
          }
        }
      }),
      "utf8"
    );

    try {
      const digest = await runPaperReaderSubAgent({
        backend: {
          readPaper: vi.fn(async () => {
            throw new Error("should_not_fallback");
          }),
          summarize: vi.fn(),
          searchLiterature: vi.fn(),
          recallPaper: vi.fn(),
          mineruPdfToMarkdown: vi.fn(async () => ({
            status: "ok",
            structured_path: structuredPath,
            output_dir: "/tmp"
          }))
        },
        candidate: {
          candidateId: "arxiv:9999.0006",
          paperId: "9999.0006",
          title: "Safe Title",
          sourceMode: "arxiv",
          arxivId: "9999.0006",
          abstract: "",
          pdfPath: "/tmp/9999.0006.pdf"
        },
        sessionKey: "feishu:reading:test"
      });

      expect(digest.abstract).not.toContain("ABSOLUTE_TMP_LEAK_MARKER_SHOULD_NOT_APPEAR");
    } finally {
      await rm(structuredPath, { force: true });
    }
  });
});
