# Citation And Reference Rules

Use these rules whenever the report includes citations or a reference list.

## In-Text Citations

- Put a nearby citation after every paper-specific claim.
- Do not cite a paper in the body unless it appears in the final References section.
- Do not put a paper in References unless it is cited or explicitly discussed in the report.
- If a cited paper lacks complete metadata, keep it in References with verified fields only and state the limitation in prose.
- If you cannot complete the citation integrity pass, rename the section `Selected Reading` and state the limitation in prose.

## Reference Style

Use the citation style requested by the user or expected in the field. When no style is specified, use this compact style:

```text
Author, A. B.; Author, C. D. Year. Title. Journal/Venue, volume, pages/article. [DOI/arXiv/publisher](url). Cited by: N (source, retrieved YYYY-MM-DD).
```

Required fields:

- authors
- year
- journal or venue
- volume and page/article number when available
- stable hyperlink: DOI, arXiv, publisher, official archive entry, or repository
- cited-by count only when the source and retrieval date are known; sources may include ADS, Semantic Scholar, Crossref, LiteratureHub, publisher metadata, or other tool metadata

If only partial metadata is known, do not print placeholder fields. Include verified fields and move the limitation to the evidence-limits section:

```text
Year. Title. [arXiv/DOI/publisher](url). Metadata limits: author list and venue not verified.
```

## Hyperlinks

Prefer stable links in this order:

1. DOI link
2. arXiv abstract link
3. publisher page
4. official project/archive/data-release page
5. repository or benchmark page

Project/data resources should be linked separately from papers.

## Cited-By Counts

- Include `Cited by: N (source, retrieved YYYY-MM-DD)` for each final reference only when metadata provides a count plus a source and retrieval date.
- If mixed sources are used, source each count locally in the reference entry rather than only in a global note.
- Do not use citation count as proof of correctness.
- If citation count source or retrieval date is unavailable, omit the count and state in the limits section that citation counts were not fully resolved.

## Formal-Report Cleanliness

- Fill known authors rather than writing `pending exact author list`.
- Do not expose raw placeholders such as `pending`, `unknown`, empty YAML keys, `current-pass succeeded`, or unfinished internal checklist items.
- If a field cannot be verified, omit it from the reference entry or describe the limitation in prose.

## Reference Consistency Pass

Before final output:

1. Extract all in-text citations and paper names.
2. Ensure each appears in References.
3. Remove uncited references unless they are explicitly in an "additional verification limits" list.
4. Check that side citations introduced in prose are not omitted from References.
5. Check that original strong claims and later correction/challenge papers both appear when a claim is disputed or revised.
6. If any cited paper remains missing from the list, do not title the section `References`; title it `Selected Reading` and describe the missing-citation limitation in prose.
