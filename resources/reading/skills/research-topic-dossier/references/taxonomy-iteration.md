# Taxonomy Iteration

Use this reference when a topic is broad, classification is unstable, or multiple dimensions compete.

## Scope Record

Before building categories, record:

- research question
- time window and cutoff date
- geography/language limits
- inclusion and exclusion rules
- target depth: brief, standard, deep
- coverage targets per major category
- operational definitions of classic, recent, representative, and high-quality

## Iteration Loop

Run the loop until the freeze conditions are met:

1. Initial retrieval: collect classic reviews, recent reviews, and broad maps.
2. Draft taxonomy v0: choose the primary dimension and tags.
3. Category retrieval: search each v0 category with review, method, data, project, and recent terms as needed.
4. Gap check: mark missing categories, repeated cross-category hits, ambiguous objects, and mismatched granularity.
5. Revise to v1: merge, split, rename, or demote categories to tags.
6. Supplemental retrieval: search the revised categories and ambiguous edges.
7. Freeze or iterate: freeze only when the taxonomy is stable enough for synthesis.

## Revision Triggers

Revise the taxonomy when:

- multiple high-quality sources use a category absent from v0
- many candidates belong to multiple v0 categories for the same reason
- a category mixes different granularity levels
- a category contains mostly methods while another contains applications or projects
- recent papers introduce a recurring new direction
- one category is too broad to compare with the others
- important user-requested deliverables cannot be placed cleanly

## Freeze Conditions

Freeze the taxonomy when:

- two targeted search rounds add no major new category
- each primary category has at least one reliable framing source or a clear limitation
- new results mostly refine tags, aliases, or examples
- overlaps are explicitly handled by primary-category plus tags or allowed multi-membership
- the taxonomy supports the user's requested deliverables

## Multi-Dimensional Classification

Use one primary dimension for the report structure. Use tags for other dimensions.

Good primary dimensions are usually:

- user goal or research question
- problem or phenomenon
- method family
- data/project family
- system scale or object type
- workflow stage
- application domain

Use multi-membership only when objects genuinely function in multiple categories. Otherwise assign one primary category and list tags.

## Taxonomy Ledger

Maintain this ledger. Do not use `v1`, `v2`, or `frozen` unless the relevant version appears here.

```yaml
taxonomy_ledger:
  - version: v0 | v1 | v2 | frozen
    primary_dimension:
    tag_dimensions:
    multi_membership: allowed | primary-plus-tags | not allowed
    categories:
      - name:
        scope:
        inclusion_rule:
        exclusion_rule:
        tags:
        evidence_basis:
    change_this_round:
    change_basis:
    unresolved_classification_issues:
    coverage_check:
    frozen: true | false
    freeze_reason:
```
