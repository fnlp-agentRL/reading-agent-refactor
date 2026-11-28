# Research Artifacts

Use this reference for standard reviews and systematic landscapes. For quick scans, use only the fields needed to keep the answer grounded.

## Asset Layer

Build these assets before writing the synthesis:

- `scope_record`: research question, boundaries, time window, scale, object types, acceptance criteria.
- `search_log`: reproducible core searches and what each round changed.
- `review_map`: classic reviews, recent reviews, field maps, their coverage and taxonomy contribution.
- `taxonomy_ledger`: taxonomy versions and revision history.
- `object_catalogs`: selected structured catalogs by object type.
- `evidence_ledger`: source, evidence level, claim supported, and limits.
- `emerging_topic_map`: Introduction leads, traced sources, cross-checks, and status.
- `coverage_matrix`: required coverage versus achieved coverage.
- `gaps_and_uncertainties`: missing, conflicting, or insufficiently verified information.

The final report should synthesize these assets. Do not let a long prose section replace the assets when the user asked for a systematic map.

## Scale Minimums

```yaml
quick_scan:
  required_assets: [scope_record, search_log, provisional_taxonomy, selected_sources, gaps_and_uncertainties]
  minimum_evidence: L1 for bibliographic facts, L2 for cautious paper claims
standard_review:
  required_assets: [scope_record, search_log, review_map, taxonomy_ledger, object_catalogs, evidence_ledger, coverage_matrix, gaps_and_uncertainties]
  minimum_evidence: L2 for summaries, L3 for key conclusions and taxonomy basis
systematic_landscape:
  required_assets: [scope_record, search_log, review_map, taxonomy_ledger, object_catalogs, evidence_ledger, emerging_topic_map, coverage_matrix, gaps_and_uncertainties]
  minimum_evidence: L3 for core reviews/classification/key claims, L4 for disputed or high-impact conclusions when feasible
```

## Scope Record

```yaml
research_question:
scale: quick_scan | standard_review | systematic_landscape
cutoff_date:
time_window:
geography_language_scope:
included:
excluded:
object_types_in_scope:
object_types_out_of_scope:
selection_criteria:
  classic:
  recent:
  representative:
  high_quality:
minimum_evidence:
coverage_targets:
deliverables:
```

## Search Log

Keep it light but reproducible. Do not log every click.

For standard reviews and systematic landscapes, each core search round must record `date`, `database_or_tool`, `query`, `time_range`, `initial_result_count`, `inclusion_criteria`, `exclusion_criteria`, `dedup_method`, `selected_count`, and `new_categories_or_objects`. If the tool does not expose a value, write `not_available` plus a short reason. Do not omit the field.

```yaml
search_log:
  - round:
    purpose: seed_reviews | category_expansion | object_collection | recent_developments | verification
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

## Review Map

Use the review map to support taxonomy v0. Do not let metadata-only reviews support strong classification claims.

```yaml
review_map:
  - title:
    year:
    role: classic_review | recent_review | field_map | perspective
    coverage:
    taxonomy_contribution:
    categories_supported:
    disagreements_or_gaps:
    evidence_level: L1 | L2 | L3 | L4
    section_or_basis:
    why_selected:
```

## Taxonomy Ledger

Use a list-form ledger for standard reviews and systematic landscapes. Do not use a standalone `taxonomy_version` field. Do not use version labels unless this ledger records the version.

If no revision has happened yet, still create an initial entry with `version: v0_provisional`, `change_this_round: initial taxonomy from review map`, and `frozen: false`.

```yaml
taxonomy_ledger:
  - version: v0_provisional | v0 | v1 | v2 | frozen
    primary_dimension:
    tag_dimensions:
    categories:
    change_this_round:
    change_basis:
    unresolved_classification_issues:
    coverage_check:
    frozen: true | false
    freeze_reason:
```

## Object Catalogs

Create only catalogs selected by the scope. Do not output empty catalogs for object types that are out of scope.

```yaml
review_or_field_map:
  title:
  role:
  coverage:
  taxonomy_contribution:
  evidence_level:
  why_selected:

project_or_task_or_platform:
  name:
  aliases:
  primary_category:
  tags:
  goal_and_scope:
  key_methods_or_technologies:
  outputs_or_products:
  official_sources:
  representative_papers:
  why_selected:
  verification_status:

database_or_data_resource:
  name:
  resource_type:
  use:
  coverage_or_scope:
  access_link:
  data_products:
  current_access_status: accessible | restricted | unavailable | not_verified
  official_source:
  representative_release_or_methods_paper:
  why_selected:
  verification_status:

method_or_technology:
  name:
  primary_category:
  tags:
  problem_addressed:
  key_idea:
  representative_sources:
  strengths:
  limitations:
  evidence_level:
  why_selected:

application_direction:
  name:
  primary_category:
  tags:
  question_or_use_case:
  representative_data_or_methods:
  representative_studies:
  evidence_level:
  why_selected:
  limits_of_coverage:

representative_paper:
  title:
  year:
  role:
  primary_category:
  tags:
  why_selected:
  claim_supported:
  evidence_level:
  citation_count_with_source_date:

emerging_hotspot:
  name:
  introduction_leads:
  traced_original_sources:
  cross_checks:
  status: stable_progress | emerging_signal | unverified_claim | disputed
  evidence_level:
  why_selected:

open_gap:
  name:
  gap_type: evidence_gap | method_gap | data_gap | taxonomy_gap | reproducibility_gap | application_gap
  supporting_sources:
  why_it_matters:
```

## Coverage Matrix

```yaml
coverage_matrix:
  - object_type:
    target:
    achieved:
    evidence_floor:
    missing_or_weak:
    decision: pass | pass_with_limits | continue_search
```
