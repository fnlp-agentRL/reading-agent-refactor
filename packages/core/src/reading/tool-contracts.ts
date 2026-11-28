import type { LlmToolDefinition } from "../llm/openai-compatible-client.js";

/** Describe the actual handler contract in the function schema sent to the model. */
export function describeReadingTool(definition: LlmToolDefinition, scope: "invocation" | "session" = "invocation"): LlmToolDefinition {
  const name = definition.function.name;
  const schema = structuredClone(definition.function.parameters) as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const field = (key: string, description: string, extra: Record<string, unknown> = {}) => {
    if (properties[key]) properties[key] = { ...properties[key], description, ...extra };
  };
  const exactlyOne = (keys: string[]) => {
    schema.oneOf = keys.map(key => ({ required: [key], not: { anyOf: keys.filter(other => other !== key).map(other => ({ required: [other] })) } }));
  };
  const candidate = `Opaque candidate://<search-run-id>/<index> handle (or legacy cand_* handle where accepted) returned by search tools in this ${scope}. Not a backend paper ID, title, DOI or path.`;
  field("query", "Search text or keyword query; interpretation depends on this tool.");
  field("file_path", "Local path within configured allowed roots. Relative paths resolve from the configured root; errors report inaccessible paths.");
  field("encoding", "Text encoding. Default utf8; supported: utf8, utf-8, ascii, latin1, base64, hex, utf16le, ucs2.", { default: "utf8" });
  switch (name) {
    case "write_todos":
      field("todos", "Complete replacement list for this session’s working todos. Include all items to retain; omitted items are removed. Each item needs nonempty content and pending/in_progress/completed status. Empty lists are rejected.");
      break;
    case "find_similar_papers":
      field("seed_candidate_ref", candidate, { pattern: "^(?:cand_[A-Za-z0-9_-]+|candidate://(?:cand_[A-Za-z0-9_-]+|[A-Za-z0-9_-]+/[0-9]+))$" });
      field("top_k", "Maximum similar candidates requested. Default 10.", { minimum: 1, maximum: 50, default: 10 });
      field("online", "Whether configured similarity retrieval may use online sources. Omit to use backend default.");
      field("mode", "Similarity retrieval method. Omit for backend default.");
      break;
    case "read_papers":
      exactlyOne(["candidate_refs", "search_run_id"]);
      field("candidate_refs", `${candidate} Read these candidates, preserving selection order unless fulltext-first scheduling is configured. Mutually exclusive with search_run_id; top_k does not limit this list.`);
      field("search_run_id", `Read from exactly this search_run_id returned by a search tool in the current ${scope}. Mutually exclusive with candidate_refs.`);
      field("top_k", "When using search_run_id, select its first N candidates. Defaults to 20; no fixed maximum.", { default: 20, minimum: 1 });
      field("focus", "Leave omitted or empty for default reading, including broad/deep research. Set only when the USER explicitly requests a specific paper-reading aspect. Do not derive it from the research topic, report outline or agent-generated subquestions. Forwarded to the extractor and part of the digest key.");
      field("reading_prompt", "Additional instructions for the per-paper extractor. Produces a separate digest artifact and does not overwrite the shared default digest.");
      field("extraction_schema", "Additional user-requested extraction content to preserve inside flexible research-note sections and evidence; the stable digest envelope remains unchanged.");
      field("cache_policy", "auto/prefer: reuse compatible digest when available, otherwise read and cache; refresh: bypass digest cache reads and update; none: bypass digest cache reads/writes (separate output artifacts may still be saved); persistent: read-through cache requiring a durable Store. Raw PDF/Markdown asset caches are independent.");
      field("require_fulltext", "Require successfully read fulltext evidence, not just a downloaded file. Missing source returns needs_fulltext; extraction failure returns reader_failed, extraction.reader_status/error and fulltext_requirement_met=false. fulltext_available is a separate source fact.");
      field("max_concurrency", "Optional caller-selected concurrency. Omit to read all selected papers concurrently.", { minimum: 1 });
      field("read_return_mode", "none (default): manifest with compact overview, outline with exact paths, extraction status, refs and cache observations; preview: also returns bounded legacy snippets; inline: complete v2 research notes. Complete notes are already available to report/summary tools. Artifact rereading is optional for targeted inspection, not a report prerequisite.");
      field("preview_chars", "Maximum characters per preview field (four fields per paper), not a total response limit.");
      break;
    case "read_reading_artifact":
      field("artifact_ref", "Exact reading://... or reportrun://... artifact reference returned by read_papers/report tools. A candidate:// search handle is NOT an artifact; first read it with read_papers.");
      field("path", "Exact JSON Pointer from a digest outline, e.g. /sections/algorithm or /evidence/E001. Empty string selects the root. Mutually exclusive with section.");
      schema.not = { required: ["path", "section"] };
      field("section", "One top-level field of an object payload (hyphens may map to underscores). Not a Markdown heading or JSONPath. Missing field is an error.");
      field("query", "Case-insensitive literal search in text or serialized selected JSON. Returns bounded snippets for matches; no match returns artifact_query_not_found with empty content. Mutually exclusive with offsets.");
      field("max_matches", "Maximum match windows requested (1–20). Total returned content is still capped by max_chars.");
      field("context_chars", "Requested surrounding context per query match, reduced if necessary to respect max_chars.");
      field("start_offset", "Inclusive UTF-16 code-unit offset into selected text or its JSON serialization. Default 0. Mutually exclusive with query.");
      field("end_offset", "Exclusive UTF-16 code-unit offset. Omit for end of content, subject to max_chars. Mutually exclusive with query.");
      field("max_chars", "Cap on total selected content characters for strings and objects. Large objects return a JSON text slice, content_format=json, truncated=true and next_offset.");
      field("create_evidence_artifact", "Save the exact returned selection as a separate evidence artifact and return evidence_artifact_ref.");
      schema.allOf = [{ not: { allOf: [{ required: ["query"] }, { anyOf: [{ required: ["start_offset"] }, { required: ["end_offset"] }] }] } }];
      break;
    case "write_deep_research_report":
      field("title", "Optional exact report title; normalized to one line and used as the Markdown H1.");
      field("candidate_refs", `${candidate} Optional subset of already-read papers. Every ref must resolve and have a digest; invalid/unread refs are errors. Omit for all current readings (plus resumed report readings).`);
      field("evidence_artifact_refs", "Optional existing digest/evidence/fulltext/report_section artifacts. They are loaded and passed to the report writer, not merely echoed. Invalid refs are errors.");
      field("language", "Output language code/name, passed explicitly to writer. Default zh.");
      field("research_question", "Question and requested revision instructions supplied to the writer. Omit to use the current user request.");
      field("resume_report_run_id", "Exact resumable reportrun:// ID returned by a previous report in this session. Restores its papers and prior Markdown, then produces a complete revised report with rebuilt citations. Check resumable=true in previous output.");
      break;
    case "get_paper_references": case "get_paper_citations":
      exactlyOne(["identifier", "paper_id", "arxiv_id", "doi", "s2_id"]);
      field("identifier", "One backend-supported stable identifier, such as arXiv:1706.03762 or DOI:10.xxxx/xxx. Choose exactly one identifier field.");
      field("paper_id", "Backend paper ID. Choose exactly one identifier field; candidate_ref is not a paper ID.");
      field("arxiv_id", "arXiv identifier, e.g. 1706.03762. Choose exactly one identifier field.");
      field("doi", "DOI identifier, e.g. 10.xxxx/xxx. Choose exactly one identifier field.");
      field("s2_id", "Semantic Scholar paper identifier. Choose exactly one identifier field.");
      field("limit", "Page size. Default 20, maximum 100.", { minimum: 1, maximum: 100, default: 20 });
      field("offset", "Zero-based result offset. Default 0.", { minimum: 0, maximum: 100000, default: 0 });
      field("influential_only", "Filter to influential citation relationships.", { default: false });
      field("include_contexts", "Include available citation contexts and intents.", { default: false });
      field("fresh", "Ask backend to refresh citation-graph data instead of using its cache.", { default: false });
      break;
    case "recall_reader":
      exactlyOne(["candidate_id", "paper_id"]);
      field("candidate_id", "Session-registry candidate_id from list_reader_candidates. This is not the current search's cand_* handle.");
      field("paper_id", "Paper ID or arXiv ID from the session registry. Choose candidate_id or paper_id, not both.");
      field("followup_question", "Question used to select existing digest evidence. Default backend selects a field by keywords; it does not reread full text or run a separate Q&A model.");
      break;
    case "list_reader_candidates":
      field("query", "Optional substring/token filter on saved paper title, IDs and digest content.");
      field("limit", "Maximum returned papers. Default 8, maximum 30. Results sort by match score then most recently updated, not original reading order.", { minimum: 1, maximum: 30, default: 8 });
      break;
    case "fetch_arxiv_assets":
      field("candidate_ref", candidate);
      field("timeout_s", "Optional request timeout in seconds. Omit for backend default; range 1–300.", { minimum: 1, maximum: 300 });
      break;
    case "glob":
      field("pattern", "File glob pattern, absolute or relative to cwd. Only files are returned; scan is bounded and may be incomplete.", { minLength: 1 });
      field("cwd", "Directory within configured file roots; defaults to first allowed root. This need not be the project workspace.");
      field("limit", "Maximum matches returned. Default 100; at most limit*20 files are scanned before filtering.", { minimum: 1, maximum: 1000, default: 100 });
      break;
    case "write_text_file": field("content", "Complete text to write. Creates parent directories and replaces existing file content."); break;
    case "write_json_file":
      field("data", "JSON-serializable value to write. Creates parent directories and replaces existing file content.");
      field("pretty", "Pretty-print JSON with indentation. Default true.", { default: true }); break;
    case "web_search":
      field("top_k", "Maximum web results requested from configured bridge. Default 5.", { minimum: 1, maximum: 20, default: 5 }); break;
    case "web_read": field("url", "One http(s) web-page URL, not a local path, PDF or candidate handle."); break;
    case "get_job_result": field("job_id", "A run_* identifier from this session. The same run ID is used by the chat API. Returns execution state, answer and attached report when available.", { minLength: 1 }); break;
    case "read_feishu_attachment":
      field("cursor", "Opaque cursor returned by the previous attachment page. Omit for first page.");
      field("limit", "Maximum text characters per page, not number of pages. Default 12000.", { default: 12000 });
      field("include_content_text", "Include the complete raw contentText in addition to pagination when true. Default false.", { default: false });
      field("message_id", "The attachment_message_id in the attachment context row, not necessarily the current inbound message ID.");
      field("file_key", "Required for resource_type=file; use key from attachment context.");
      field("image_key", "Required for resource_type=image; use key from attachment context.");
      schema.anyOf = [{ properties: { resource_type: { const: "file" } }, required: ["file_key"] }, { properties: { resource_type: { const: "image" } }, required: ["image_key"] }];
      break;
  }
  schema.properties = properties;
  const description = scope === "session"
    ? definition.function.description?.replace(/current-invocation/g, "session").replace(/current invocation/g, "current session")
    : definition.function.description;
  return { ...definition, function: { ...definition.function, description, parameters: schema } };
}
