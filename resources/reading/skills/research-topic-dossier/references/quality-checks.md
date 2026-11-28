# Quality Checks

Use this before delivery and whenever deciding whether to continue searching.

## Acceptance Checklist

- Scope record includes research question, boundaries, time window, scale, object types, cutoff date, and coverage targets.
- Search log records core database/tool, query, date, time range, result count when available, selection/exclusion criteria, dedup method, and new categories/objects.
- For standard reviews and systematic landscapes, search-log fields are present even when marked `not_available` with a reason.
- Review map distinguishes classic reviews, recent reviews, and field maps.
- Taxonomy ledger contains an initial `v0` or `v0_provisional` entry and any later version labels used in the report.
- Taxonomy ledger records changes, evidence basis, unresolved issues, and freeze status.
- Standard reviews and systematic landscapes use list-form `taxonomy_ledger`, not only a standalone taxonomy version field.
- Selected object types have independent catalogs; they are not only mentioned in narrative prose.
- Evidence ledger or equivalent entries assign L0-L4 levels and do not overclaim.
- Emerging-topic map traces Introduction leads to original sources or cross-checks.
- Coverage matrix compares targets with achieved coverage and records gaps.
- Final synthesis is derived from the assets and cites them.

## Coverage Checks

For each selected object type, check:

- expected minimum count or coverage level
- primary categories represented
- evidence floor reached
- missing categories or object types
- duplicate names, aliases, versions, or series papers
- conflicting or uncertain facts
- whether more search would add coverage or only more items

Do not use additional papers as a substitute for missing review, project/data, method, application, or gap coverage.

## Stop Conditions

Stop when:

- two consecutive targeted rounds add no new first-level category
- major categories have review anchors and representative objects, or a clear recorded limitation
- new results are mostly duplicates, aliases, or lower-relevance variants
- user-requested depth or coverage targets are reached
- remaining gaps are explicit in the coverage matrix
- application coverage is representative by design and covers the selected categories/tags

Continue or return to an earlier stage when:

- taxonomy versioning is asserted without a ledger
- selected object types lack catalogs
- core reviews are metadata-only but used for strong taxonomy claims
- emerging trends rely only on Introductions
- key conclusions exceed their evidence level
- project/data availability is claimed without official or release-source evidence

## Final Cleanliness

- Remove internal run traces, raw tool statuses, empty fields, TODOs, and placeholders.
- Do not print `pending`, `unknown`, or `current-pass succeeded` as formal report content.
- Omit unverifiable fields or describe limits in prose.
- Use `Selected Reading` if the reference list is not complete.
