# Output Schema

Use the user's language. If the user writes Chinese, answer in Chinese.

## Default Report

```text
1. 主题范围与检索口径
2. 结构化研究资产摘要
3. 分类框架与入选标准
4. 核心结论
5. 综述/领域地图
6. 对象目录：项目/任务/仪器/数据/方法/应用（按范围选择）
7. 最新进展 / mini review（如要求或有必要）
8. 强结论与修正审计
9. 检索、证据与覆盖记录
10. 参考文献或精选阅读
11. 证据与核验局限
```

## Structured Research Assets

For standard reviews and systematic landscapes, produce or summarize:

```yaml
scope_record:
search_log:
review_map:
taxonomy_ledger:
object_catalogs:
evidence_ledger:
emerging_topic_map:
coverage_matrix:
gaps_and_uncertainties:
```

## Taxonomy Ledger

For standard reviews and systematic landscapes, use `taxonomy_ledger` as a list. Do not replace it with a single `taxonomy_version` field.

```yaml
taxonomy_ledger:
  - version: v0_provisional | v0 | v1 | v2 | frozen
    primary_dimension:
    why_this_dimension:
    tag_dimensions:
    multi_membership:
    categories:
      - name:
        scope:
        inclusion_rule:
        tags:
    change_this_round:
    change_basis:
    known_overlaps:
    known_gaps:
    coverage_check:
    unresolved_classification_issues:
    frozen: true | false
    freeze_reason:
```

When the taxonomy changed after category-specific searches, include a short revision log:

```yaml
taxonomy_revision_log:
  - from_version:
    to_version:
    trigger:
    change:
    evidence_basis:
    unresolved_issues:
    effect_on_report_structure:
```

Do not use `v1`, `v2`, or `frozen` unless the taxonomy ledger records the transition.

## Selection Criteria

```yaml
classic:
recent:
representative:
high_quality:
coverage_targets:
```

## Paper Entry

```yaml
title:
year:
authors:
journal_or_venue:
volume_pages:
doi_or_arxiv:
role: review | flagship-project | data-release | method | application | emerging | foundation | benchmark
why_selected:
key_takeaway:
evidence_level: L0 | L1 | L2 | L3 | L4
source_of_claim:
cited_by:
citations_source:
citations_retrieved_on:
link:
```

Use reader-facing evidence labels in final prose:

- `L0`: search lead only; do not use in formal conclusions.
- `L1`: metadata verified; supports bibliographic facts only.
- `L2`: abstract verified; supports cautious high-level paper claims.
- `L3`: relevant full text or official documentation section verified; supports specific claims.
- `L4`: L3 plus independent cross-verification; supports key conclusions and disputed claims.

If writing in prose, expand labels briefly on first use.

## Core Conclusions

Each conclusion should include an evidence hint:

```text
- 结论文本。（证据：Paper A L3；Paper B L4）
```

## Mini Review

Use this shape for recent progress:

```yaml
hotspot:
recent_sources:
introduction_leads:
background_claims:
traced_original_sources:
cross_checks:
dispute_or_revision:
author_conclusion:
agent_synthesis:
evidence_level:
verification_limits:
```

Do not call a section a mini review if it does not cite recent papers, identify Introduction leads, and show trace/cross-check status.

## Claim Audit

Audit strong or revised claims:

```yaml
claim:
nearby_citation:
evidence_level:
uncertainty_or_significance:
later_revision_or_dispute:
status: supported | revised | disputed | insufficiently verified
```

## Reading Evidence Log

Use this table for papers claimed to have been read beyond metadata:

```yaml
paper:
section_used: Introduction | Methods | Results | Discussion | Conclusion | Abstract | metadata only
location: page/section/paragraph if available; omit when unavailable
author_conclusion:
agent_synthesis:
evidence_level: L0 | L1 | L2 | L3 | L4
limits:
```

Do not write "read representative papers" unless this log includes concrete section evidence. If only abstract or metadata was inspected, say so plainly.

## References Or Selected Reading

Use a consistent reference style suitable for the user's field. When no field-specific style is required, use this compact style:

```text
Author, A. B.; Author, C. D. Year. Title. Journal/Venue, volume, pages/article. [DOI/arXiv/publisher](url). Cited by: N (source, retrieved YYYY-MM-DD).
```

Requirements:

- Every in-text citation must appear in the final reference list.
- Every final reference must be cited or discussed in the report.
- Include authors, year, journal/venue, volume/pages when available, stable hyperlink, and cited-by count only when the source and retrieval date are known.
- Fill known metadata. If authors, venue, links, or citation-count source cannot be verified, omit that field or explain the limitation in prose; do not print placeholders such as `pending`, `unknown`, or internal TODOs.
- If the list is incomplete, title it "Selected Reading" and state the limitation in prose.

## Data Resources

For topics involving projects, datasets, instruments, platforms, cohorts, benchmarks, or repositories, use resource entries rather than instrument-only lists:

```yaml
resource_name:
resource_type: archive | database | repository | benchmark | data portal | official release | other
use:
coverage_or_scope:
access_link:
related_instrument_or_platform:
evidence_source:
evidence_level:
```

An instrument, facility, platform, model, cohort, or mission can appear as context, but the data source must be an accessible archive, database, repository, benchmark suite, release, or data portal. For any domain, identify the canonical official data resources for the selected object types and state their use, coverage/scope, evidence source, and access link.

## Object Schemas

For large structured reports, use `references/research-artifacts.md` instead of inventing ad hoc fields. Include only fields that are useful for the user's requested depth.

## Coverage Matrix

```yaml
coverage_matrix:
  - object_type:
    target:
    achieved:
    evidence_floor:
    gaps:
    decision: pass | pass_with_limits | continue_search
```

## Search Log

For standard reviews and systematic landscapes, include enough fields to reproduce the core strategy:

```yaml
search_log:
  - round:
    purpose:
    date:
    database_or_tool:
    query:
    time_range:
    initial_result_count:
    inclusion_criteria:
    exclusion_criteria:
    dedup_method:
    selected_count:
    new_categories_or_objects:
    next_action:
```

If a tool does not expose result counts or other fields, write `not_available` with a short reason instead of dropping the field.

## Limits Section

Always mention:

- Whether the review is representative or exhaustive.
- Whether taxonomy iteration reached v1/frozen status or remains provisional.
- Whether the result is current relative to the current server year.
- Whether the latest search includes papers from the current server year and previous calendar year.
- Any unavailable or failed route that matters, such as a timed-out digest/textbook endpoint.
- Papers or claims that were not full-text verified.
- Citation-count or reference metadata limits, including counts omitted because source/date was unavailable.
- Final report text must not expose internal run traces, empty fields, or unresolved placeholders such as `current-pass succeeded`, `pending exact author list`, or `pending`.
