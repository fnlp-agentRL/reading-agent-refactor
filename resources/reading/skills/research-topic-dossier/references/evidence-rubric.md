# Evidence Rubric

Use `references/evidence-policy.md` as the source of truth for L0-L4 evidence levels. This file preserves additional selection and strong-claim reminders.

## Evidence Levels

Use L0 for search leads, L1 for metadata, L2 for abstracts, L3 for relevant full-text or official documentation sections, and L4 for independently cross-verified evidence.

## Claim Rules

- Paper-specific conclusions require attribution.
- Dataset/project claims should distinguish paper evidence from project website or database evidence.
- Citation/cited-by evidence indicates relationship or influence, not correctness.
- Classic reviews establish history and stable frameworks; recent reviews establish current mainstream classifications.
- Recent paper Introductions provide leads and vocabulary, not independent proof. Cross-check important Introduction claims against original citations, another recent paper, or a review.
- Original research papers verify specific scientific or technical claims.
- Official project/database documentation and formal data-release papers verify project/data facts.
- A recent hotspot requires independent support: at least two recent papers, or one review plus one recent paper.
- If only one source supports a point, label it as a candidate or limited observation.
- Strong claims require local evidence: cite the original source near the claim, state observation/method/significance when available, and record whether later papers support, weaken, or dispute it.
- If a claim has known follow-up disagreement, use the lowest honest evidence level until both sides are represented.
- Mini-review claims should identify which recent paper section supplied the evidence and whether Introduction claims were traced or cross-checked.
- Citation counts must include source and retrieval date, for example `Cited by: 557 (ADS, retrieved 2026-07-14)`. Omit the count if either source or retrieval date is unavailable.
- Final reports must not print internal placeholders such as `pending`, `current-pass succeeded`, `pending exact author list`, empty YAML keys, or raw tool status strings.

## Selection Rationale

`why_selected` should identify the role, not just rank:

- `review anchor`
- `field foundation`
- `flagship project`
- `data release`
- `method representative`
- `benchmark`
- `recent extension`
- `application inside scope`
- `contrasting evidence`
- `community adoption`
- `data openness`

## Strong Claim Audit Triggers

Create a claim-audit entry for wording such as:

- first,首次
- definitive,明确
- most complete,最完整
- ruled out,排除
- solves,解决
- confirmed,确认
- high confidence,高显著性

For each trigger, include:

- original paper or data source
- method, dataset, benchmark, or instrument if available
- reported significance or uncertainty if available
- later supporting or contradicting evidence
- final status: supported, revised, disputed, or insufficiently verified
