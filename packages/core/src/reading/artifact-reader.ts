/** Select bounded content without conflating object fields and Markdown sections. Offsets use JS UTF-16 code units. */
export function selectReadingArtifactContent(payload: unknown, args: Record<string, unknown>) {
  const integer = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
  const section = typeof args.section === "string" ? args.section.trim() : "";
  if (Object.hasOwn(args, "path") && typeof args.path !== "string") return { ok: false as const, error: "invalid_artifact_pointer" };
  const pointer = typeof args.path === "string" ? args.path : undefined;
  if (section && pointer !== undefined) return { ok: false as const, error: "path_and_section_are_mutually_exclusive" };
  let selected = payload;
  if (pointer !== undefined && pointer !== "") {
    if (!pointer.startsWith("/") || /~(?:[^01]|$)/u.test(pointer)) return { ok: false as const, error: "invalid_artifact_pointer" };
    for (const encoded of pointer.slice(1).split("/")) {
      const token = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!selected || typeof selected !== "object" || (Array.isArray(selected) && !/^(?:0|[1-9][0-9]*)$/u.test(token)) || !Object.hasOwn(selected, token)) {
        return { ok: false as const, error: "artifact_path_not_found", path: pointer, available_keys: selected && typeof selected === "object" ? Object.keys(selected) : [] };
      }
      selected = (selected as Record<string, unknown>)[token];
    }
  }
  if (section) {
    if (!selected || typeof selected !== "object" || Array.isArray(selected)) return { ok: false as const, error: "section_requires_object" };
    const record = selected as Record<string, unknown>;
    const key = Object.hasOwn(record, section) ? section : section.replaceAll("-", "_");
    if (!Object.hasOwn(record, key)) return { ok: false as const, error: "artifact_section_not_found" };
    selected = record[key];
  }
  const text = typeof selected === "string" ? selected : JSON.stringify(selected) ?? "null";
  const maxChars = integer(args.max_chars, 8000, 500, 100000);
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const explicitOffset = args.start_offset !== undefined || args.end_offset !== undefined;
  const format = typeof selected === "string" ? "text" : "json";
  if (query && explicitOffset) return { ok: false as const, error: "query_and_offsets_are_mutually_exclusive" };
  if (query) {
    // Regex preserves offsets even for Unicode whose lowercase representation changes length.
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(escaped, "giu");
    const matches: Array<{ start: number; end: number }> = [];
    const maxMatches = integer(args.max_matches, 5, 1, 20);
    let match: RegExpExecArray | null;
    while (matches.length < maxMatches && (match = pattern.exec(text))) matches.push({ start: match.index, end: match.index + match[0].length });
    if (!matches.length) return { ok: false as const, error: "artifact_query_not_found", query, match_count: 0, content: "" };
    const contextChars = integer(args.context_chars, 3000, 200, 20000);
    let remaining = maxChars;
    const snippets = matches.flatMap((match, index) => {
      const allowance = Math.floor(remaining / (matches.length - index));
      if (!allowance) return [];
      const start = Math.max(0, match.start - Math.min(contextChars, Math.floor((allowance - Math.min(query.length, allowance)) / 2)));
      const end = Math.min(text.length, match.end + contextChars, start + allowance);
      const content = text.slice(start, end);
      remaining -= content.length;
      return [{ start_offset: start, end_offset: end, content }];
    });
    return { ok: true as const, content: snippets.map(item => item.content).join(""), content_format: format, query, matches,
      match_count: matches.length, snippets, total_chars: text.length, returned_chars: maxChars - remaining,
      truncated: snippets.length < matches.length || snippets.some(item => item.start_offset > 0 || item.end_offset < text.length) };
  }
  const start = integer(args.start_offset, 0, 0, text.length);
  const requestedEnd = integer(args.end_offset, text.length, 0, text.length);
  if (requestedEnd < start) return { ok: false as const, error: "invalid_artifact_range" };
  const end = Math.min(requestedEnd, start + maxChars);
  const truncated = start > 0 || end < text.length;
  return { ok: true as const, content: format === "json" && !truncated && !explicitOffset ? selected : text.slice(start, end),
    content_format: format, start_offset: start, end_offset: end, total_chars: text.length, returned_chars: end - start,
    truncated, ...(end < requestedEnd ? { next_offset: end } : {}) };
}
