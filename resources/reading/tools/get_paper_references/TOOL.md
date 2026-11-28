# get_paper_references

Reading Agent tool: list a paper's references (papers cited by the target paper) from LiteratureHub.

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
- `include_contexts=true` can significantly increase response size.
