# qdrant_search

Internal retrieval capability for arXiv search. Current Reading Agent design should route model requests through `search_literature_offline` / `search_literature_online`, which may call qdrant internally.

Guidance:
- Do not expose this as a first-class retrieval choice to the model in the default reading flow.
- Preferred external flow is `search_literature_offline` / `search_literature_online` -> `read_papers` -> `summarize_readings`.
- Keep this only as backend-facing capability unless there is a clear reason to reintroduce it to the LLM tool list.
