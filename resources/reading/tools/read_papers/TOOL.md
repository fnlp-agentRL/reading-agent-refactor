# read_papers

Read registered paper candidates, preserve detailed research notes and save digest artifacts. Select candidate_refs OR search_run_id (optionally top_k), never both. Search results are handles, not paper content.

Default read_return_mode=none returns a compact manifest for each paper: overview, outline (section titles, short descriptions, JSON Pointer paths, character counts and evidence IDs), evidence count, extraction status/warnings, digest_ref, local digest_file_path when available, and digest_cache observations. This is enough to see what was learned and select what to inspect, without injecting the full notes.

Use read_reading_artifact with artifact_ref and an exact path from outline, e.g. /sections/algorithm or /evidence/E001, for bounded local inspection. Report/summary tools already access complete saved notes and do not require rereading every artifact.

preview also returns bounded legacy field snippets; inline returns the complete digest including all research notes. Focus is empty by default; set only for an explicit user reading aspect. reading_prompt/extraction_schema convey explicit custom user requirements, not automatically inferred report plans.

Fulltext availability is separate from successful reading. fulltext_available/fulltext_available_count describe source access; evidence_level/fulltext_count describe usable reader evidence. A model failure returns item status=reader_failed and top-level failed/partial, with extraction.reader_status/error; it does not satisfy require_fulltext. Incomplete usable notes return partial. Failed results remain inspectable artifacts, are not successful cache hits, and must be reread before synthesis. cache_policy supports auto/prefer/refresh/none/persistent; old extraction versions and incomplete v2 outputs are not accepted as reusable digests by the LLM reader. Raw PDF/Markdown asset caches are separate.
