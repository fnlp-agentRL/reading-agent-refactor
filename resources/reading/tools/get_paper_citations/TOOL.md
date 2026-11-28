# get_paper_citations

Reading Agent tool: list a paper's citations (papers that cite the target paper) from LiteratureHub.

## Input

- `identifier` (string, preferred): UUID / arXiv ID / DOI / Semantic Scholar 40-hex paper ID.
- `paper_id` / `arxiv_id` / `doi` / `s2_id` (string, optional aliases): used when `identifier` is absent.
- `limit` (integer, optional, default `20`, range `1..100`)
- `offset` (integer, optional, default `0`)
- `influential_only` (boolean, optional, default `false`)
- `include_contexts` (boolean, optional, default `false`)
- `fresh` (boolean, optional, default `false`)

## Notes

- Title is not accepted as an identifier for this API.
- `influential_only=true` is useful for high-signal citation filtering.
