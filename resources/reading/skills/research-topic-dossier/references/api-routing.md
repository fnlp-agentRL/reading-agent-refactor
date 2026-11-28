# API Routing

This skill runs through Reading Agent tools, not direct HTTP calls.

## Current LiteratureHub Routes Behind Reading

| Need | Reading tool | Backend route |
|---|---|---|
| Domain-specific metadata search when available | `search_nasa_ads` | `POST /api/v1/search/nasa-ads` |
| Local literature search | `search_literature_offline` | `POST /api/v1/search/offline` with hybrid search |
| Online literature search | `search_literature_online` | `POST /api/v1/search/online`, Semantic Scholar source |
| Related-work expansion from PDF or text | `find_similar_papers` | `POST /api/v1/search/similar-pdf` |
| Read one or more papers | `read_papers` | `POST /api/v1/read`, then local Markdown/PDF parsing when available |
| Resolve arXiv assets | `fetch_arxiv_assets` | `POST /api/v1/read` |
| References cited by a paper | `get_paper_references` | `POST /api/v1/papers/references` |
| Papers citing a paper | `get_paper_citations` | `POST /api/v1/papers/citations` |
| Cached latest digest | `get_daily_digest` | `POST /api/v1/digest/daily` |
| Aggregate read digests | `summarize_readings` | Reading internal summarizer |
| Read local extracted Markdown/text | `read_text_file` | Local file tool |

## Tool Selection

- Choose `search_literature_offline` for the local index or `search_literature_online` for the online provider. A call supports one primary query plus at most two complementary `search_queries`; repeated calls are permitted.
- Always add a recent-paper pass for the current server year and previous calendar year. Use date sorting and year filters when the selected tool supports them.
- Use domain-specific metadata search tools when they are visible and clearly match the topic. Use `sort=date_desc` for latest progress and `sort=citation_desc` for high-impact anchors when supported.
- Use `find_similar_papers` when the user gives a PDF path, a seed paper, or asks for "related work like this".
- Keep download flags conservative during interactive runs. Use `download=false`/`fetch_pdf=false` for metadata search and `download_online=false` for similar-paper expansion unless the user explicitly asks to import or read many PDFs.
- Use `collection_key`, `collection_subdir`, or `collection_path` only when the user or runtime context names a LiteratureHub collection target.
- Use `read_papers` before making paper-specific claims.
- Use citation tools only with stable identifiers: UUID, arXiv ID, DOI, or Semantic Scholar 40-hex paper ID.
- Use `include_contexts=true` only when citation contexts are essential; it can greatly increase output size.
- Use `influential_only=true` for high-signal citation expansion, but do not treat it as proof of quality.
- Use official web, project, database, archive, repository, or documentation tools when they are visible in the current environment. If they are not visible, state that project/data availability could not be fully verified rather than substituting instrument or project names for data resources.
