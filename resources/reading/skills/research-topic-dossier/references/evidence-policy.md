# Evidence Policy

Use the lowest level that honestly supports the claim. The final wording must not be stronger than the evidence level.

## Evidence Levels

```yaml
L0_search_lead:
  meaning: search result, title hit, snippet, uninspected candidate, or model lead
  may_support: search planning only
  must_not_support: formal conclusions, taxonomy decisions, project/data facts, representative status

L1_metadata_verified:
  meaning: bibliographic metadata, database record, citation metadata, or official entry existence
  may_support: title, year, authors, venue, identifier, candidate relevance, cited-by count with source/date, resource existence
  must_not_support: scientific contribution, detailed method, classification basis, availability claims beyond the record

L2_abstract_verified:
  meaning: title/abstract plus metadata were inspected
  may_support: cautious summary of the paper's stated objective, high-level claim, and relevance
  must_not_support: detailed method/result claims, strong controversy resolution, taxonomy foundation by itself

L3_relevant_full_text_verified:
  meaning: relevant sections of full text, extracted text, official documentation, or data-release text were inspected
  may_support: concrete method, result, taxonomy contribution, project/data fact, or limitation tied to that section
  must_not_support: broad field consensus without other support

L4_cross_verified:
  meaning: L3 support plus independent confirmation from another paper, review, official source, replication, or later discussion
  may_support: key conclusions, stable trends, contested claims with context, and strong taxonomy decisions
```
## Source Roles

- Use classic reviews for history, stable concepts, and long-lived frameworks.
- Use recent reviews for current mainstream classification and active areas.
- Use recent paper Introductions for leads, vocabulary, and author framing only. Trace important claims to originals or cross-check them.
- Use original research papers for concrete scientific, technical, or empirical claims.
- Use official project pages, database documentation, release notes, and data-release papers for project/data facts.

## Minimum Evidence

- Search leads and candidate lists: L0 allowed, but label them as leads.
- Bibliographic facts and citation counts: L1 minimum.
- Representative-paper takeaway: L2 minimum; L3 preferred.
- Review map entry used for taxonomy: L3 preferred; L2 allowed only with a visible limitation.
- Taxonomy category or revision: L3 minimum; L4 for disputed or central categories when feasible.
- Project/data current availability: official source L3 minimum, or state not fully verified.
- Key conclusion, controversy, or strong claim: L3 minimum; L4 when disputed, important, or user-facing as a main conclusion.
- Emerging hotspot: L2 Introduction lead plus cross-check; L3/L4 before calling it a stable trend.

## Expression Rules

- Use cautious language for L1-L2: "candidate", "reported", "appears", "the abstract states".
- Use direct language for L3 only for the specific verified claim.
- Use field-level or consensus language only with L4 or a review-backed synthesis.
- Do not turn search rank, citation count, or instrument/project fame into representativeness.
- Separate `fact`, `author_view`, and `agent_synthesis` in ledgers for important claims.
- Include citation counts only as `Cited by: N (source, retrieved YYYY-MM-DD)`.

## Introduction Evidence Chain

For emerging developments:

```yaml
introduction_lead:
  recent_paper:
  section:
  background_claim:
  key_references_named:
  traced_original_sources:
  cross_check_sources:
  agent_status: stable_progress | emerging_signal | unverified_claim | disputed
  evidence_level:
```
