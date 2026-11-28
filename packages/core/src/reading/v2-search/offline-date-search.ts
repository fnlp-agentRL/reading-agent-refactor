export function publicationDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith("0000")) return;
  const parsed = new Date(value);
  if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value) return value;
}

export function planDateSearch(filters: Record<string, unknown> = {}) {
  const { published_from: publishedFrom, published_to: publishedTo, ...indexFilters } = filters;
  if (publishedFrom === undefined && publishedTo === undefined) return;
  const requestedFrom = publicationDate(publishedFrom);
  const requestedTo = publicationDate(publishedTo);
  if (publishedFrom !== undefined && !requestedFrom) throw new Error("invalid_search_constraint:published_from");
  if (publishedTo !== undefined && !requestedTo) throw new Error("invalid_search_constraint:published_to");
  if (requestedFrom && requestedTo && requestedFrom > requestedTo) throw new Error("invalid_search_constraint:publication_date_range");

  const yearFrom = typeof indexFilters.year_from === "number" ? `${indexFilters.year_from}-01-01` : "0001-01-01";
  const yearTo = typeof indexFilters.year_to === "number" ? `${indexFilters.year_to}-12-31` : "9999-12-31";
  const from = requestedFrom && requestedFrom > yearFrom ? requestedFrom : yearFrom;
  const to = requestedTo && requestedTo < yearTo ? requestedTo : yearTo;
  for (const [key, boundary] of [["year_from", from], ["year_to", to]] as const) {
    const year = Number(boundary.slice(0, 4));
    if (year >= 1800 && year <= 2200) indexFilters[key] = year;
  }
  const dateKeys = [requestedFrom && "published_from", requestedTo && "published_to"].filter(Boolean);
  return { from, to, filters: indexFilters, dateKeys, empty: from > to };
}
