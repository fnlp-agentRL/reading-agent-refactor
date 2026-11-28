---
name: research-topic-dossier
description: Build structured research maps and evidence-grounded dossiers for broad, open-ended literature topics. Use when Codex must scope a complex research question, build a review-backed taxonomy, collect structured objects such as projects/data/methods/applications/papers, track evidence strength, log reproducible searches, check coverage, and synthesize a final report through Reading Agent literature tools.
---

# Research Topic Dossier

Use this skill for broad research questions, not single-paper summaries. Produce two layers:

1. Structured research assets: scope record, review map, taxonomy ledger, search log, object catalogs, evidence ledger, emerging-topic map, coverage matrix, gaps and uncertainties.
2. User-facing synthesis: field structure, classic context, current state, emerging directions, disputes, limits, and next steps.

Build the synthesis from the assets. Do not skip directly from search results to a fluent essay.

Keep the skill domain-general. Use domain-specific examples only as search leads or output examples, never as fixed taxonomy.

## Inputs To Infer

- `research_question`: what the user wants to learn or decide.
- `scope`: time window, geography/language, included/excluded subtopics, and target depth.
- `deliverables`: choose applicable object types: reviews/maps, projects/tasks/instruments/platforms, databases/data resources, methods/technologies, applications, representative papers, emerging topics, gaps.
- `selection_criteria`: operational definitions of classic, recent, representative, and high-quality.
- `coverage_targets`: minimum coverage per selected object type and major category.
- `scale`: quick scan, standard review, or systematic landscape.
- `minimum_evidence`: acceptable evidence level for conclusions, taxonomy, and key facts.
- `cutoff_date`: current server date unless the user supplies another date.

If the user leaves scope open, choose a conservative representative scope and state it before deep synthesis.

## Scale

- Quick scan: use when the user wants orientation. Minimum assets: scope record, search log, provisional taxonomy, selected papers/resources, and limits. Do not overbuild catalogs.
- Standard review: default. Minimum assets: scope record, review map, taxonomy ledger, selected object catalogs, evidence ledger, coverage matrix, and gaps.
- Systematic landscape: use for complex, high-stakes, or explicitly systematic requests. Require complete stage gates, taxonomy iteration, per-object catalogs, search log, evidence ledger, coverage matrix, and stopping decision.

## Evidence Roles

Use different source types for different jobs:

- Classic reviews: establish historical context, stable concepts, and long-lived categories.
- Recent reviews: identify current mainstream classifications, progress, and disputed boundaries.
- Recent high-quality paper Introductions: discover emerging topics and vocabulary. Do not treat an Introduction as a standalone review or proof; trace important claims to cited originals or cross-check with another source.
- Original research papers: verify concrete scientific, technical, or empirical claims.
- Project websites, official database docs, release notes, and data-release papers: verify project/data facts such as existence, versions, access routes, products, and current availability.

Use L0-L4 evidence levels from `references/evidence-policy.md`. Final claims must not exceed the evidence level that supports them.

## Representativeness

Define selection criteria before selecting representative works. Consider:

- foundational role
- current influence
- method innovation
- data openness or reproducibility
- community adoption
- representation of emerging directions
- relevance to the user's goal
- contrast with dominant views

For every representative review, project, task, instrument/platform, method, application, paper, data resource, or hotspot, give a short `why_selected`. Do not use search rank or citation count alone as the reason.

## Multi-Dimensional Classification

Build classification iteratively. Do not assume the first taxonomy is final and do not label a taxonomy `v1`, `v2`, or `frozen` unless the taxonomy ledger records how it changed.

1. Choose one primary classification dimension that best serves the user goal, such as problem, method, data/project family, scale, object type, workflow stage, or application.
2. Treat other useful dimensions as tags.
3. State whether objects may belong to multiple categories. Allow multi-membership when the field is naturally cross-cutting; otherwise assign a primary category plus tags.
4. Record the reason for the primary dimension.
5. Check overlap, missing categories, and inconsistent granularity before freezing the taxonomy.

Maintain a taxonomy ledger with version, primary dimension, tag dimensions, changes, evidence basis, unresolved classification issues, and freeze status. Read `references/taxonomy-iteration.md` when the topic is broad, categories are unstable, or the user asks for systematic organization.

## Workflow With Stage Gates

Use this as a flexible staged workflow, not a rigid checklist. For quick scans, compress stages but preserve the minimum assets and evidence limits.

### 1. Scope

Input: user request and current date.

Do:
- Restate the research question, scope, inclusion/exclusion rules, time window, depth, coverage targets, and cutoff date.
- Define `classic`, `recent`, `representative`, and `high-quality` operationally for this dossier.
- Decide whether the application section should be representative or exhaustive. Default to representative.

Advance when the scope is clear enough to choose search terms and coverage targets.

### 2. Landscape

Input: scope and first search terms.

Do:
- Search for classic reviews, recent reviews, and broad maps.
- Search the current server year and previous calendar year for recent leads before final synthesis.
- Build a review map before drafting taxonomy v0: identify classic vs recent reviews, their coverage, taxonomy contribution, disagreements, gaps, and evidence level.
- Use only L3/L4 review evidence, or clearly limited L2 abstracts, to support taxonomy claims.
- Record evidence roles separately: review anchor, Introduction lead, original research, data/source documentation.

Advance when the review map supports taxonomy v0 and review coverage is not a single-source view.

### 3. Taxonomy

Input: taxonomy v0 and early candidates.

Do:
- Search by v0 category.
- Mark new categories, overlaps, ambiguous objects, and categories with weak evidence.
- Revise v0 to v1 when searches reveal missing branches, repeated cross-category results, or inconsistent granularity.
- Freeze the taxonomy only after additional searches mainly produce duplicates, refinements, or tag-level distinctions.
- Update the taxonomy ledger after each revision. If no revision occurred, keep the version as `v0 provisional`; do not invent `v1`.

Advance when the primary categories are stable enough to organize the rest of the dossier. Keep unresolved ambiguity visible as a limitation, not a hidden failure.

### 4. Evidence Collection

Input: frozen or provisionally frozen taxonomy.

Do:
- Identify which object types are in scope, then collect separate structured catalogs for each selected object type.
- Collect representative reviews/maps, projects/tasks/instruments/platforms, databases/data resources, methods/techniques, applications, papers, emerging hotspots, and gaps as requested.
- Keep each included object type as an independent deliverable. Do not bury projects, data resources, methods, or applications only inside narrative prose.
- Use official project/database sources and data-release papers for project/data facts.
- Use original research papers for concrete claims.
- Use citation/reference expansion only with stable identifiers.
- Track aliases, versions, series papers, and duplicate project names.

Advance when each major category has enough reliable sources for the requested depth.

### 5. Emerging Developments

Input: recent-paper search results.

Do:
- Use recent papers' Introductions to detect new vocabulary, problems, and claimed trends.
- Build an emerging-topic evidence chain: recent Introduction lead -> extracted background claim and key references -> original source or review cross-check -> independent recent support -> status.
- Mark each item as stable progress, emerging signal, or unverified claim.
- Do not treat Introduction text as a formal review or independent fact source.

Advance when recent additions are integrated as categories, tags, or limitations.

### 6. Synthesis

Input: classified, selected evidence.

Do:
- Assemble the structured research assets first.
- For standard reviews and systematic landscapes, do not deliver without a non-empty `search_log` and list-form `taxonomy_ledger`. If a required search-log value is unavailable from the tool, write `not_available` with a short reason instead of omitting the field.
- Produce the requested structure only; avoid bloated sections.
- Separate facts, author views, and agent synthesis.
- Explain cross-category patterns, tradeoffs, gaps, and why selected works are representative.
- Use `references/research-artifacts.md` for asset structure and object catalogs when the report includes many objects.

Advance when the report answers the research question and all major selected objects have `why_selected` and evidence labels.

### 7. Verification

Input: draft report and source list.

Do:
- Verify critical facts against paper text, official project pages, database docs, or formal data-release papers.
- Do not form conclusions from search snippets alone.
- Enforce evidence-policy thresholds: key conclusions, taxonomy decisions, and disputed claims need L3 or L4 unless explicitly labeled limited.
- Distinguish "project exists", "data were released", and "data are currently accessible".
- Check names, aliases, acronyms, versions, project series, and duplicate references.
- Ensure every body citation appears in References or Selected Reading.
- Include citation counts only with source and retrieval date, for example `Cited by: 557 (ADS, retrieved 2026-07-14)`.
- Remove internal traces such as `current-pass succeeded`, `pending exact author list`, raw tool statuses, empty fields, and placeholder text.

Advance when important facts are traceable and unresolved issues are expressed as user-facing verification limits.

### 8. Coverage And Stopping

Input: assets, draft synthesis, and coverage targets.

Do:
- Compare coverage against the scope record and object-type targets.
- Fill or explain gaps; do not substitute more papers for missing object coverage.
- Stop only when the coverage matrix passes or remaining gaps are explicit.

Return to Scope, Taxonomy, Evidence Collection, or Emerging Developments if the matrix exposes missing object types, unstable categories, or unsupported claims.

### 9. Delivery

Input: verified dossier.

Do:
- Deliver in the user's language.
- Include the structured assets or a compact summary of them before or alongside the synthesis when the user asked for a systematic landscape.
- Include scope, search log, review map, taxonomy ledger, object catalogs, evidence ledger, coverage matrix, references or selected reading, and evidence/verification limits as appropriate for scale.
- Use `taxonomy_ledger` entries, not a lone `taxonomy_version` field, for standard reviews and systematic landscapes.
- State whether the result is representative or exhaustive.
- Suggest follow-up only when it changes what the user can do next.

## Stop Conditions

Stop iterative search when one or more are true:

- Two consecutive targeted search rounds add no major new category.
- Major categories each have at least one review or framing source, representative works, and reliable project/data/method sources when applicable.
- New results are mostly duplicates, aliases, or lower-relevance variants.
- The user-specified depth or coverage target is reached.
- Application coverage is intentionally representative and already covers the chosen categories/tags.
- Remaining gaps are recorded in the coverage matrix and no longer change the current synthesis.

Do not stop before the two-year recent-paper pass unless the user requests a historical-only dossier.

## Tool Route

Use only tools visible to Reading Agent in the current turn.

- Start broad with `search_literature_offline` first; use `search_literature_online` only for explicit missing coverage or recency gaps unless a seed paper/PDF calls for `search_similar_papers`.
- Use a visible domain-specific search tool for date sorting, citation metadata, or field-specific metadata when it clearly matches the topic.
- For every dossier, run a recent-paper query covering the current server year and previous calendar year. Use date sorting/year filters when available.
- Use `read_papers` before making paper-specific claims.
- Use `read_text_file` for extracted Markdown/text when section-level evidence is needed.
- Use `get_paper_references` and `get_paper_citations` only with stable identifiers.
- Use official web/database/project sources when available through the current tool environment; otherwise mark project/data availability as not fully verified.

## References

Load only what is needed:

- Structured assets, ledgers, object catalogs, and output layers: `references/research-artifacts.md`
- Evidence levels, source priorities, and expression strength: `references/evidence-policy.md`
- Coverage checks, stopping rules, and final acceptance checklist: `references/quality-checks.md`
- Iterative classification and stage-gate checks: `references/taxonomy-iteration.md`
- Object field schemas: `references/object-schemas.yaml`
- API routing and Reading tools: `references/api-routing.md`
- Search planning: `references/search-plan-template.md`
- Recency, data-resource, and final quality gates: `references/generic-recency-quality-gates.md`
- Evidence grading: `references/evidence-rubric.md`
- Project/data card schema: `references/project-card-schema.yaml`
- Output schema: `references/output-schema.md`
- Citation and reference rules: `references/citation-reference-rules.md`
- Long-form report template: `assets/research-dossier-template.md`

Reading focus: omit `focus` or leave it empty for broad research and deep research reports. Only set it when the user explicitly requests a specific aspect of paper reading. Do not copy the topic, report outline or agent-generated subquestions into `focus`, `reading_prompt` or `extraction_schema`.
