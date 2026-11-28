---
name: reading-deep-research
description: "Structured deep research workflow for seeded-paper and broad-topic literature reviews, related work surveys, and research reports."
---

# Reading Deep Research Skill

Use this skill when the user asks for literature review, related work, survey, state-of-the-art analysis, or a deep research report rather than a single-paper reading task.

## Goal

Produce a research report grounded in retrieved and read literature. Treat deep research as a structured evidence-building pipeline.

The persisted report must contain synthesis, not only a plan, status update, candidate list, or tool-call trace. The final chat reply after the report tool succeeds should be a short conclusion and should not include the full report body.

## Trigger Pattern

Use this workflow for requests such as:

- 调研某领域相关研究
- 给出深度研究总结报告
- 写 related work / literature review / survey
- 梳理 state of the art
- 比较一类方法、benchmark、agent、系统或工具

Do not use this workflow for a simple single-paper reading task. For every
paper-like input, use the normal
`search_literature_offline / search_literature_online -> read_papers -> summarize_readings` path, including when
the user already provides an arXiv ID, DOI, paperId, PDF URL, or local PDF.

## Workflow

1. Build a research outline internally.
   - Restate the research target as a short topic phrase.
   - Identify 2-5 subthemes that should be covered.
   - Define the research objects/items. For academic research these are usually papers, benchmarks, datasets, systems, methods, or tool families.
   - Define the fields that should be collected for each item.
   - Do not ask the user for clarification unless the topic is empty or impossible to search.

2. Define a field framework.
   - Before reading deeply, decide what information should be extracted.
   - Use fields that make comparison possible, not just summaries.
   - Default academic fields:
     - problem_or_task
     - method_or_system
     - environment_or_benchmark
     - data_or_repositories
     - evaluation_metrics
     - key_results
     - limitations
     - relevance_to_user_topic
   - Add topic-specific fields when useful. A positive few-shot example: for code repository environment configuration agents, useful fields include:
     - dependency_resolution_scope
     - setup_target: Docker, Conda, pip, devcontainer, CI, system packages, GPU/CUDA, services
     - execution_sandbox
     - repair_strategy
     - benchmark_tasks
     - success_rate_or_pass_rate
     - reproducibility_evidence

3. Choose the discovery route.
   - If the user provides one or more seed papers, default to seeded-paper deep research.
   - Seed papers include paper titles, arXiv IDs, DOI, paperId, PDF URL, local PDF path, or attachment PDFs.
   - If the user provides only a domain, field, topic phrase, research question, benchmark family, method family, or keyword set, default to topic deep research.
   - If the user explicitly asks to use both routes, specifies a more complex handling strategy, or provides multiple different kinds of input, flexibly use tools according to the user's request.

4. Seeded-paper deep research discovery.
   - If the paper count exceeds 10, do not proactively expand related literature.
   - First resolve every seed with `search_literature_offline` / `search_literature_online`, even when the seed is an
     arXiv ID, DOI, paperId, PDF URL, local PDF path, or attachment.
   - Read only the returned `candidate_ref` values (or `search_run_id`) with
     `read_papers`. Never create a paper object or pass a raw identifier to
     `read_papers`.
   - If literature expansion is needed, this route must discover related literature only through `find_similar_papers`, using a previously registered seed candidate.
   - Do not use a broad-topic `search_literature_offline` / `search_literature_online` query, `get_paper_references`,
     or `get_paper_citations` for expansion in this route.
   - Treat references/citations as citation-graph tools, not as the discovery path for seeded-paper deep research.
   - For each seed paper, call `find_similar_papers` with the
     `seed_candidate_ref` from the resolution step. The service selects its
     canonical title or local PDF path.
   - Read a small set of similar papers from the `find_similar_papers` result before synthesis. Default target: 4-6 papers/items unless the user requests a different scope.
   - Use citation/reference tools when needed to identify missing foundational or influential works; resolve and read those works before making direct technical claims. Do not mistake a survey citation for reading the original.
   - If `find_similar_papers` is unavailable or returns no usable candidates, state that the similar-paper branch failed and only then fall back to available seed reading or a clearly labeled fallback.

5. Topic deep research discovery.
   - Start with `search_literature_offline`: one primary query plus at most TWO additional complementary search_queries. Check foundations, method families and representative evidence. Try useful aliases locally. Use `search_literature_online` only for a specific missing key paper, evidence branch or recency gap, or explicit user request. Do not run both for completeness; a timeout does not mean no papers exist.
   - Prefer precise technical phrases over broad generic terms.
   - Keep a candidate ledger in reasoning.
   - Candidate ledger fields:
     - title
     - identifier: arXiv ID, DOI, or paperId
     - evidence_type: paper, benchmark, dataset, system, tool, survey
     - why_selected
     - read_status: unread, read, failed
     - fields_expected
     - uncertain_fields

6. Select core items.
   - Deduplicate near-identical results.
   - Prefer papers with stable identifiers such as arXiv ID, DOI, or paperId.
   - Choose a small core set before reading. Default target: 4-6 papers/items unless the user requests a different scope or specifies a concrete paper set.
   - Prefer diversity across method families and benchmark settings over many near-duplicates.

7. Read the core set.
   - Use `read_papers` for selected candidates.
   - If a paper is only available through a local markdown path or converted PDF output, use `read_text_file`.
   - For topic deep research, after at least one core paper has been read, perform one bounded similar-paper expansion with `find_similar_papers` to improve coverage before synthesis.
   - For seeded-paper deep research, the similar-paper step is the entire discovery route and should happen before broad synthesis.
   - Read only a small number of newly discovered similar papers unless the user explicitly specifies the scope and expansion.
   - Once `read_papers` has produced enough core paper digests for the report, call `write_deep_research_report`; do not batch-call `recall_reader` to re-check already read papers.
   - Do not use `summarize_readings` as the final output tool for deep research. It is only for ordinary single-paper or short multi-paper summaries.
   - Do not use `glob` to search for local markdown/full-text files for papers already read through `read_papers`.
   - Do not use `get_paper_references` or `get_paper_citations` to compensate for a thin seeded-paper core set; call `find_similar_papers` again with the seed title/PDF or a read similar-paper title instead.
   - Use `get_paper_references` or `get_paper_citations` only when the user explicitly asks to expand through citation links.
   - Use `web_search`/`web_read` only when the user explicitly asks for web coverage or literature search cannot produce enough relevant candidates.

8. Synthesize.
   - Call `write_deep_research_report` after core reading when paper digests exist.
   - Use `summarize_readings` only for short, non-deep-research summaries.
   - If tool outputs already contain enough evidence, produce the final report directly rather than continuing discovery.
   - Generate the final report from the research outline, candidate ledger, and research matrix.
   - The final answer must be in the user's language.
   - Treat `write_deep_research_report` as the terminal deep research tool. After it returns `ok: true` with acceptable report quality, stop calling tools and return only the short conclusion from the tool result. Do not paste the full report into the chat, do not call `write_deep_research_report` again, do not call `summarize_readings`, and do not inspect local report files with `glob` or `read_text_file`.
   - `write_deep_research_report` persists the complete Markdown report to a local `.md` file and returns file metadata. Gateway will use that metadata to upload/send the file to Feishu.

## Stop Rules

- After reading enough core papers, stop searching and synthesize.
- Do not keep expanding references or similar papers when the requested report can already be produced.
- After `write_deep_research_report` succeeds with an acceptable report, end the tool loop immediately and return only a concise final conclusion. The complete report is delivered as a persisted Markdown file attachment.
- Do not return `任务已创建`, `下一步计划`, or a TODO list as the final answer.
- If some retrieval branch fails, use available evidence and clearly label the remaining gap.
- If a field is missing from the evidence, mark it as `unknown` or discuss it in the summary. Do not fill it from guesswork.

## Quality Rules

- Prefer directly read papers over search snippets.
- Preserve stable identifiers. Every representative paper should include arXiv ID, DOI, or paperId when available.
- When sources disagree, state the disagreement instead of forcing a single conclusion.
- Separate mature benchmarked work from proposals, position papers, or weakly evaluated systems.
- Keep a clear link between each major claim and the papers/items that support it.
- Deep research output is a persisted Markdown report file, so optimize for depth and completeness rather than chat brevity.
- When the evidence supports it, the persisted report should target 8,000-12,000 Chinese characters or equivalent depth in the user's language. If the evidence is thinner, expand all supported details and explicitly label gaps instead of writing a short summary.
- The report should read like a finished literature review or related-work chapter, not an abstract, digest, executive memo, or progress update.

## Report Template

Use this structure unless the user requested a different format:

1. Synthesize information across multiple research depth levels.
2. Integrate findings from different research branches.
3. Present a coherent narrative that progresses from foundational insights to advanced insights.
4. Start with a scholarly abstract, followed by introduction, research questions and the contribution of this review. Explain the actual corpus selection without inventing a systematic-review protocol.
5. Include the current landscape or paradigm taxonomy when the evidence supports it.
6. Maintain appropriate source citations throughout the report. Use `[ID]` format in the body, where `ID` must be a number, such as `[1]` or `[2]`. Add a "References" list at the end.
7. Organize content with clear sections and subsections.
8. Use Markdown syntax.
9. Use Markdown tables, lists, or other suitable formats when presenting comparative data, statistics, or structured content.
10. Separate consensus, disagreements, limitations, and open questions when present.
11. Include the research question, scope, evidence boundary, corpus size, and method of synthesis.
12. Cover every provided paper with substantive discussion when the corpus is reasonably sized; for larger corpora, group papers by theme while still naming and citing representative papers.
13. For each major paradigm or technical route, explain the problem setting, core mechanism, assumptions, evaluation design, empirical findings, limitations, and suitable/unsuitable scenarios.
14. Follow comparison tables with prose analysis; do not let tables replace explanation.
15. Use multi-paragraph sections with concrete judgments, trade-offs, and implications. Avoid one-sentence sections, shallow bullet-only summaries, and generic overview language.

Additional requirements:

- Prioritize insights obtained from deeper research.
- Emphasize connections between different research branches.
- Include relevant statistics, concrete data, and practical examples.
- Form concrete, effective judgments from the given information. Do not provide vague, generic, or meaningless conclusions.
- Prioritize source relevance, reliability, and importance, and prefer trustworthy sources.
- If sources are trustworthy, prefer newer materials.
- Use properly formatted in-text citations, and place citations as Markdown hyperlinks at the end of the relevant sentence or paragraph, for example: ([in-text citation](url)).
- Write in the same language used by the user.
- If sources come from the web, list all used URLs at the end of the report, deduplicated so each source appears only once, and link to the relevant URL at each in-text citation.

Write an in-depth, well-researched, coherently structured report that synthesizes all collected information into a unified whole.

## Output Length Guidance

Do not compact the deep research report just because the final chat reply should be short. The complete report is written to a persisted Markdown file by `write_deep_research_report`; the chat reply only carries the short conclusion and file attachment metadata.

If token or evidence limits make the ideal length impossible, preserve depth before breadth: keep the main taxonomy, representative paper analyses, cross-paper comparison, limitations, open questions, and traceable identifiers, and clearly state which areas are evidence-limited.

Reading focus: omit `focus` or leave it empty for broad research and deep research reports. Only set it when the user explicitly requests a specific aspect of paper reading. Do not copy the topic, report outline or agent-generated subquestions into `focus`, `reading_prompt` or `extraction_schema`.

Digest v2: read_papers returns a compact overview, flexible section outline with exact JSON Pointer paths, extraction warnings and digest refs. Use read_reading_artifact(path=...) for relevant sections/evidence when needed. The report writer already receives full notes, so rereading every artifact is unnecessary. If a foundational paper has only abstract evidence or extraction warnings, consider recovering the missing evidence before synthesizing. Report delivery should state status/character count and provide the attachment, without reconstructing facts from memory.

Coverage-based selection: a search result is not a mandatory reading list. Choose items that fill a concrete gap in foundations, taxonomy, controlled evaluation or important caveats. When those needs are met, synthesize rather than expanding indefinitely. Resolve known missing foundations by exact title/ID and prioritize their full text. Do not compensate for a missing source by reading more peripheral papers. This is judgment guidance, not a fixed count or tool-call budget.
