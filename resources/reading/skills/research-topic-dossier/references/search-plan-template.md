# Search Plan Template

Use this to compress the user's topic into one strong first query and a small set of follow-up expansion actions.

## Topic Parse

```yaml
research_question:
topic:
include_terms:
synonyms:
exclude_terms:
time_window:
geography_language_scope:
freshness_baseline:
depth:
selection_criteria:
  classic:
  recent:
  representative:
  high_quality:
coverage_targets:
deliverables:
  reviews:
  projects_and_data:
  methods:
  applications:
  emerging_topics:
```

## Query Construction

For a representative dossier, combine:

- Core topic phrase.
- 2 to 5 synonyms or named methods/projects.
- Intent terms: `review`, `survey`, `taxonomy`, `benchmark`, `data release`, `method`, `application`, `recent`.
- Time words only when the user requests a time window.
- For every dossier, add a recent query covering the current server year and previous calendar year.
- Include both year strings in the recent query when year filters are unavailable.
- Add domain-specific entities, datasets, benchmarks, instruments, or method names when they materially define the literature.

Avoid oversized Boolean strings. Prefer a natural query that LiteratureHub hybrid search can rank semantically.

## Search Log

Record enough to reproduce the core strategy:

For standard reviews and systematic landscapes, keep the listed fields even when a value is unavailable. Use `not_available` plus the reason rather than omitting `initial_result_count`, selection criteria, exclusion criteria, dedup method, or new categories/objects.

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

## Candidate Selection

Define selection criteria before choosing candidates. Prioritize in this order:

1. Recent or classic reviews directly on topic.
2. Flagship method/project/data papers.
3. Papers cited by multiple anchors.
4. Recent papers that extend or challenge the anchor view.
5. Application papers only inside the requested scope.

Review selection should include at least:

- one classic or broad review when available
- one recent review when available
- one contrasting review or perspective when it changes the interpretation

If the result has only one review, state that review coverage is limited.

## Expansion Actions

After reading anchors:

- Use references for foundation papers.
- Use citations for later adoption, data releases, and recent progress.
- Draft taxonomy v0 from reviews and broad maps; then search each v0 category.
- Revise categories when searches reveal missing branches, overlaps, or inconsistent granularity.
- If a project/data deliverable is needed, group papers by project or dataset name.
- If a methods deliverable is needed, group papers by task-specific method route, not by a global taxonomy.
- Use cited-by/citation metadata to identify later revisions of strong claims.
- For mini reviews, read recent papers' Introduction and Conclusion sections when full text is available.
  Trace important Introduction claims to original references or cross-check with another source.

## Stopping Rules

Stop when enough evidence exists for the requested depth:

- brief: 3 to 5 papers, no more than 5 conclusions.
- standard: 5 to 10 papers, citation expansion for 1 to 3 anchors.
- deep: 10 or more papers if tools/time permit, with explicit verification limits.

Also stop taxonomy iteration when two targeted search rounds add no major category, major categories have reliable framing sources or clear limitations, and new results are mostly duplicates, aliases, or tag-level refinements.

Do not stop before a current-progress query if the report claims to cover recent or latest work.
Do not stop before the mandatory two-year recent-paper query unless the user explicitly requests a historical-only dossier.
