# find_similar_papers

Find papers similar to a search-registered candidate through LiteratureHub.

## Input

- `seed_candidate_ref` (string, required): opaque candidate reference returned by
  `search_literature_offline` / `search_literature_online` or an earlier `find_similar_papers` call.
- `top_k` (integer, optional, default `10`, range `1..20`)
- `online` (boolean, optional): whether LiteratureHub may include online Semantic Scholar results.
- `mode` (string, optional): `keyword`, `semantic`, or `hybrid`; default `hybrid`.

## Notes

- Do not pass raw titles, arXiv IDs, DOIs, URLs, or paths. Resolve the seed
  with `search_literature_offline` / `search_literature_online` first.
- The service uses the registered seed's local PDF path when available,
  otherwise its canonical title.
- Use this when the user asks for similar or related papers, or as one bounded
  expansion step in deep research after the seed has been resolved.
- Returned items contain opaque `candidate_ref` handles; pass those handles,
  rather than raw metadata, to `read_papers`.
