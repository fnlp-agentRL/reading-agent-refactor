# fetch_arxiv_assets

Fetch arXiv assets only after `search_literature_offline` / `search_literature_online` or `find_similar_papers`
has returned a candidate.

Pass its opaque `candidate_ref`, not a raw arXiv ID. The service extracts and
validates the registered candidate's arXiv ID.
