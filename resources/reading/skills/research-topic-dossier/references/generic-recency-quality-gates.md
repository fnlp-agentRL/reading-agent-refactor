# Generic Recency Quality Gates

Apply this reference before finalizing any research-topic dossier.

## Scope And Stop Gate

- State research question, time window, geography/language scope, inclusion/exclusion rules, cutoff date, and target depth.
- State task scale: quick scan, standard review, or systematic landscape.
- Define classic, recent, representative, and high-quality operationally for this dossier.
- State whether the dossier is representative or exhaustive.
- State selected object types and minimum coverage for each.
- Stop only when the requested depth is met and the taxonomy, evidence, coverage, and verification gates below have passed or their limits are visible.

## Taxonomy Gate

- Show the primary classification dimension and why it was chosen.
- Use tags for other dimensions.
- State whether multi-membership is allowed or whether each object has one primary category plus tags.
- Check for category overlap, omissions, and inconsistent granularity.
- Keep a taxonomy ledger. Do not use `v1`, `v2`, or `frozen` unless the ledger records the version, changes, basis, unresolved issues, and freeze status.
- Freeze the taxonomy only after targeted searches mostly produce duplicates, aliases, refinements, or tag-level additions.

## Structured Asset Gate

For standard reviews and systematic landscapes, ensure the answer has or summarizes:

- scope record
- search log
- review map
- taxonomy ledger
- object catalogs for selected object types
- evidence ledger
- emerging-topic map when recent developments are included
- coverage matrix
- gaps and uncertainties

The user-facing synthesis must be based on these assets. Do not deliver only a representative-paper narrative.

## Freshness Gate

- Run at least one explicit recent-paper query for the current server year and the previous calendar year.
- In a 2026 run, explicitly try 2025-2026 queries.
- Prefer date-sorted or year-filtered search when the visible tool supports it.
- If date filters are unavailable, include both year strings and terms such as `recent`, `latest`, `current progress`, `new`, `survey`, or field-specific equivalents in the query.
- If no papers from the most recent two years are available or readable, write `recency status: limited` and avoid broad current-state claims.
- Treat named recent leads supplied by the user as search leads to verify, not as already-validated facts.

## Recent-Paper Selection Gate

For the recent-paper pass, record:

- query terms and year window
- tool route used
- number of recent candidates found
- which recent candidates were read
- which recent candidates were only inspected at metadata/abstract level
- why any recent candidates were excluded

Do not let highly cited older anchors displace all recent papers unless the final report explicitly says the recent-pass results were weak, irrelevant, unavailable, or not verified.

## Data Resource Gate

When the dossier includes projects, datasets, benchmarks, instruments, platforms, cohorts, or repositories, separate:

- project/platform/tool name
- dataset, benchmark, archive, or repository
- official database or data portal entry
- version, release, cohort, program, or access identifier when available
- data product or benchmark task
- representative paper, release note, or official documentation source
- access URL or DOI
- evidence level

Examples that are not enough by themselves:

- an instrument, facility, mission, model, assay, or cohort name without an accessible data resource
- a project name without dataset/version/access route
- a method name without a paper, implementation, or benchmark evidence source
- a repository name without scope, version, or supporting paper/documentation

For any domain, search for canonical official data resources that match the topic: archives, databases, repositories, benchmark suites, releases, portals, registries, or standards catalogs. Include each only when it fits the scope, and always state use, access link, coverage/scope, and evidence source.

## Reading Evidence Gate

When claiming that papers were read:

- Include a reading-evidence log.
- Name the section used: Introduction, Methods, Results, Discussion, Conclusion, Abstract, or metadata only.
- Include page, section, paragraph, figure, table, or local markdown heading when available.
- Separate `author_conclusion` from `agent_synthesis`.
- If only abstract/metadata was available, do not imply full-text reading.
- Use L0-L4 evidence levels from `evidence-policy.md`.
- Do not treat a paper Introduction as a formal review or independent proof. Use it for framing and emerging leads, then trace important claims to cited originals or cross-check with another source.

## Coverage Matrix Gate

For each selected object type, record target, achieved coverage, evidence floor, gaps, and decision.

Do not pass coverage by adding more papers when the missing item is a review map, project/task/instrument catalog, data-resource catalog, method map, application map, or gap analysis.

## Reference Completeness Gate

If the body cites a paper, include it in References. Check for side citations introduced in prose, including:

- original method or discovery papers
- later correction, challenge, replication, or ablation papers
- dataset, benchmark, or release papers
- review papers used as anchors
- implementation or resource papers

Only include examples that are actually cited or discussed. If the final section is a subset, call it `Selected Reading`, not `References`.

## Strong-Claim Gate

For each strong claim, record:

- target or scope
- original source
- direct evidence location
- significance, uncertainty, or caveat when available
- evidence level
- later support, revision, replication, or dispute
- status: `supported`, `revised`, `disputed`, or `insufficiently verified`

Use `candidate`, `disputed`, or `insufficiently verified` unless the evidence is independently robust.

## Final Cleanliness Gate

Do not include internal execution traces or unfinished placeholders in the formal report:

- raw run status such as `current-pass succeeded`
- unresolved fields such as `pending exact author list`
- the literal placeholder `pending`
- empty YAML keys or TODO-like field names
- raw tool status labels unless they are explained as user-facing limitations

Fill known metadata. If a field cannot be verified, omit it or explain the limitation in prose.

## Final Failure Modes To Avoid

- "Current" report with latest substantive source older than the most recent two-year window.
- "Read recent papers" claim without a reading-evidence log.
- "References" section that is actually selected reading.
- Project/data section listing only project or platform names.
- Data-source section listing instruments/facilities but no accessible archives, databases, repositories, benchmark suites, or data portals.
- Taxonomy version label without taxonomy ledger.
- Narrative-only answer with no review map, object catalogs, search log, evidence ledger, or coverage matrix for a systematic landscape.
- Strong claims without original and challenge/revision checks.
