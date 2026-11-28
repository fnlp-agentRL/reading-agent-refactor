// Exact 8081 tools/list snapshot, 2026-10-29.
export const V2_SEARCH_DEFINITIONS = [
  {
    "name": "search_literature_offline",
    "description": "Search the local LiteratureHub hybrid index with strict structured year/date ranges, included or excluded authors, venue, paper type, full-text availability, categories, collection scope, indexed-field search_scope, and deterministic sorting. Put hard constraints in filters rather than query. Use search_scope=[authors] for author-only lookup and filters.authors_include for topic AND author constraints. It returns metadata only: pass candidate_ref handles or search_run_id to read_papers. A call executes one primary query plus at most two complementary search_queries.",
    "inputSchema": {
      "type": "object",
      "required": [
        "query"
      ],
      "properties": {
        "query": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "search_queries": {
          "type": "array",
          "maxItems": 2,
          "description": "At most two additional queries; together with query, the call executes at most three queries.",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 2000
          }
        },
        "top_k": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50,
          "default": 10
        },
        "mode": {
          "type": "string",
          "enum": [
            "keyword",
            "semantic",
            "hybrid"
          ],
          "default": "hybrid"
        },
        "discipline": {
          "type": "string",
          "maxLength": 200
        },
        "search_scope": {
          "type": "array",
          "uniqueItems": true,
          "items": {
            "type": "string",
            "enum": [
              "title",
              "abstract",
              "keywords",
              "authors",
              "doi",
              "arxiv_id"
            ]
          },
          "description": "Limit query matching to these indexed fields. Use [authors] for an author-only lookup; use filters.authors_include for topic AND author constraints."
        },
        "filters": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "year_from": {
              "type": "integer",
              "minimum": 1800,
              "maximum": 2200,
              "description": "Inclusive lower publication year."
            },
            "year_to": {
              "type": "integer",
              "minimum": 1800,
              "maximum": 2200,
              "description": "Inclusive upper publication year."
            },
            "published_from": {
              "type": "string",
              "format": "date",
              "description": "Inclusive exact publication date, YYYY-MM-DD."
            },
            "published_to": {
              "type": "string",
              "format": "date",
              "description": "Inclusive exact publication date, YYYY-MM-DD."
            },
            "authors_include": {
              "type": "array",
              "maxItems": 20,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
              },
              "description": "Author names that must occur in structured author metadata."
            },
            "authors_exclude": {
              "type": "array",
              "maxItems": 20,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
              },
              "description": "Exclude papers whose structured author metadata contains any listed name."
            },
            "author_match": {
              "type": "string",
              "enum": [
                "any",
                "all"
              ],
              "default": "any",
              "description": "Whether any or all authors_include values must match."
            },
            "paper_type": {
              "type": "string",
              "maxLength": 100
            },
            "has_full_text": {
              "type": "boolean"
            },
            "categories": {
              "type": "array",
              "maxItems": 20,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
              }
            },
            "venue": {
              "type": "string",
              "minLength": 1,
              "maxLength": 300
            },
            "collection_key": {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            "collection_subdir": {
              "type": "string",
              "enum": [
                "own",
                "relatework"
              ]
            },
            "collection_path": {
              "type": "string",
              "minLength": 1,
              "maxLength": 1000
            },
            "include_legacy": {
              "type": "boolean",
              "default": true
            }
          }
        },
        "sort_by": {
          "type": "string",
          "enum": [
            "relevance",
            "year",
            "created_at"
          ],
          "default": "relevance"
        },
        "order": {
          "type": "string",
          "enum": [
            "asc",
            "desc"
          ],
          "default": "desc"
        },
        "constraint_mode": {
          "type": "string",
          "enum": [
            "strict"
          ],
          "default": "strict"
        }
      }
    }
  },
  {
    "name": "search_literature_online",
    "description": "Search LiteratureHub's online Semantic Scholar route with strict structured year/date, author, venue, paper type, open-full-text, category, and sorting constraints. Provider-native constraints are pushed down and remaining constraints are verified against returned metadata before ingestion. Exact date and author filtering may overfetch and can return fewer than top_k. It returns metadata only; pass candidate_ref handles to read_papers. A call executes one primary query plus at most two additional search_queries.",
    "inputSchema": {
      "type": "object",
      "required": [
        "query"
      ],
      "properties": {
        "query": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "search_queries": {
          "type": "array",
          "maxItems": 2,
          "description": "At most two additional queries; together with query, the call executes at most three queries.",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 2000
          }
        },
        "top_k": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50,
          "default": 10
        },
        "discipline": {
          "type": "string",
          "maxLength": 200
        },
        "keywords": {
          "type": "array",
          "maxItems": 20,
          "items": {
            "type": "string",
            "maxLength": 200
          }
        },
        "filters": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "year_from": {
              "type": "integer",
              "minimum": 1800,
              "maximum": 2200,
              "description": "Inclusive lower publication year."
            },
            "year_to": {
              "type": "integer",
              "minimum": 1800,
              "maximum": 2200,
              "description": "Inclusive upper publication year."
            },
            "published_from": {
              "type": "string",
              "format": "date",
              "description": "Inclusive exact publication date, YYYY-MM-DD."
            },
            "published_to": {
              "type": "string",
              "format": "date",
              "description": "Inclusive exact publication date, YYYY-MM-DD."
            },
            "authors_include": {
              "type": "array",
              "maxItems": 20,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
              },
              "description": "Author names that must occur in structured author metadata."
            },
            "authors_exclude": {
              "type": "array",
              "maxItems": 20,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
              },
              "description": "Exclude papers whose structured author metadata contains any listed name."
            },
            "author_match": {
              "type": "string",
              "enum": [
                "any",
                "all"
              ],
              "default": "any",
              "description": "Whether any or all authors_include values must match."
            },
            "paper_type": {
              "type": "string",
              "maxLength": 100
            },
            "has_full_text": {
              "type": "boolean"
            },
            "categories": {
              "type": "array",
              "maxItems": 20,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
              }
            },
            "venue": {
              "type": "string",
              "minLength": 1,
              "maxLength": 300
            }
          }
        },
        "sort": {
          "type": "string",
          "enum": [
            "relevance",
            "latest",
            "oldest",
            "citation_count"
          ],
          "default": "relevance"
        },
        "constraint_mode": {
          "type": "string",
          "enum": [
            "strict"
          ],
          "default": "strict"
        },
        "ingest": {
          "type": "boolean",
          "default": true
        },
        "download": {
          "type": "boolean",
          "default": true
        }
      }
    }
  }
] as const;
