interface OfflineSearchCase {
  id: string;
  question: string;
  args: {
    query: string;
    search_queries?: string[];
    top_k?: number;
    mode?: "keyword" | "semantic" | "hybrid";
    search_scope?: string[];
    discipline?: string;
    sort_by?: "year" | "created_at";
    order?: "asc" | "desc";
    filters?: Record<string, unknown>;
  };
  indexFilters?: Record<string, unknown>;
  dates?: [string, string];
  error?: string;
  empty?: boolean;
  expectedMode?: "keyword" | "semantic" | "hybrid";
  live?: { minResults: number; maxMs: number; arxivId?: string; minRetrieved?: number };
}

export const offlineSearchQueries: OfflineSearchCase[] = [
  {
    id: "agent-feb-2026",
    question: "你好，搜索阅读总结一篇2026年2月的agent相关论文",
    args: {
      query: "LLM agent", search_queries: ["agent framework tool use", "autonomous agent planning"], top_k: 10,
      filters: { published_from: "2026-02-01", published_to: "2026-02-28" }
    },
    indexFilters: { year_from: 2026, year_to: 2026 },
    dates: ["2026-02-01", "2026-02-28"],
    expectedMode: "semantic",
    live: { minResults: 1, maxMs: 24_000 }
  },
  {
    id: "agent-feb-2026-invalid-last-day",
    question: "2026 年 2 月的末日边界必须拒绝不存在的 29 日",
    args: { query: "LLM agent", filters: { published_from: "2026-02-01", published_to: "2026-02-29" } },
    error: "invalid_search_constraint:published_to"
  },
  {
    id: "agent-sep-2026",
    question: "你好，搜索阅读总结一篇2026年9月的agent相关论文",
    args: {
      query: "LLM agent", search_queries: ["agent framework autonomous", "multi-agent collaboration LLM"], top_k: 15,
      filters: { published_from: "2026-09-01", published_to: "2026-09-30" }
    },
    indexFilters: { year_from: 2026, year_to: 2026 },
    dates: ["2026-09-01", "2026-09-30"]
  },
  {
    id: "agent-sep-2026-one-paper",
    question: "离线找一篇 2026 年 9 月、可以阅读全文的 agent 论文",
    args: { query: "LLM agent", top_k: 10, filters: {
      published_from: "2026-09-01", published_to: "2026-09-30", has_full_text: true
    } },
    indexFilters: { year_from: 2026, year_to: 2026, has_full_text: true },
    dates: ["2026-09-01", "2026-09-30"],
    expectedMode: "semantic",
    live: { minResults: 1, maxMs: 25_000 }
  },
  {
    id: "agent-oct-2026",
    question: "搜一篇 2026 年 10 月发表的 agent 论文",
    args: { query: "LLM agent", top_k: 1, search_scope: ["title", "abstract", "keywords"],
      filters: { published_from: "2026-10-01", published_to: "2026-10-31" } },
    indexFilters: { year_from: 2026, year_to: 2026 },
    dates: ["2026-10-01", "2026-10-31"],
    live: { minResults: 1, maxMs: 25_000 }
  },
  {
    id: "agent-oct-2025-keyword",
    question: "在题名、摘要和关键词里搜 2025 年 10 月的 LLM agent 论文",
    args: { query: "LLM agent", top_k: 15, mode: "keyword", search_scope: ["title", "abstract", "keywords"],
      filters: { published_from: "2025-10-01", published_to: "2025-10-31" } },
    indexFilters: { year_from: 2025, year_to: 2025 },
    dates: ["2025-10-01", "2025-10-31"],
    expectedMode: "keyword",
    live: { minResults: 15, maxMs: 28_000 }
  },
  {
    id: "year-and-day-intersection",
    question: "找跨年那段的软件工程论文，但只保留 2026 年有全文的",
    args: { query: "software engineering agents", mode: "semantic", filters: {
      year_from: 2026, year_to: 2026, published_from: "2025-12-12", published_to: "2026-01-15",
      categories: ["cs.SE", "cs.AI"], has_full_text: true
    } },
    indexFilters: { year_from: 2026, year_to: 2026, categories: ["cs.SE", "cs.AI"], has_full_text: true },
    dates: ["2026-01-01", "2026-01-15"],
    expectedMode: "semantic"
  },
  {
    id: "year-and-day-disjoint",
    question: "只要 2025 年的论文，同时要求 2026 年 10 月发表",
    args: { query: "LLM agent", filters: { year_to: 2025, published_from: "2026-10-01", published_to: "2026-10-31" } },
    empty: true,
    live: { minResults: 0, maxMs: 100 }
  },
  {
    id: "cross-year-window",
    question: "从 2025 年圣诞到元旦，找代码智能体论文",
    args: { query: "coding agents", filters: { published_from: "2025-12-25", published_to: "2026-01-01" } },
    indexFilters: { year_from: 2025, year_to: 2026 },
    dates: ["2025-12-25", "2026-01-01"],
    expectedMode: "semantic"
  },
  {
    id: "one-sided-before",
    question: "找 2019 年底前的强化学习综述，只查标题，旧馆藏也可以",
    args: { query: "reinforcement learning", search_scope: ["title"], sort_by: "year", order: "asc",
      filters: { published_to: "2019-12-31", paper_type: "review", include_legacy: true } },
    indexFilters: { year_to: 2019, paper_type: "review", include_legacy: true },
    dates: ["0001-01-01", "2019-12-31"]
  },
  {
    id: "one-sided-after",
    question: "2019 年 6 月以后到 2021 年底，找磁约束聚变预印本",
    args: { query: "magnetic confinement fusion", filters: { published_from: "2019-06-01", year_to: 2021, paper_type: "preprint" } },
    indexFilters: { year_from: 2019, year_to: 2021, paper_type: "preprint" },
    dates: ["2019-06-01", "2021-12-31"]
  },
  {
    id: "authors-categories-fulltext",
    question: "找 2026 年 4 月 Jiayi Yao 和 Cong Chen 共同署名的多智能体博弈论文，排除 David Lo，要全文",
    args: { query: "Competition and Cooperation of LLM Agents in Games", mode: "keyword", top_k: 5,
      search_scope: ["title"], filters: {
        published_from: "2026-04-01", published_to: "2026-04-30", authors_include: ["Jiayi Yao", "Cong Chen"],
        authors_exclude: ["David Lo"], author_match: "all", categories: ["cs.MA"], has_full_text: true
      }
    },
    indexFilters: { year_from: 2026, year_to: 2026, authors_include: ["Jiayi Yao", "Cong Chen"],
      authors_exclude: ["David Lo"], author_match: "all", categories: ["cs.MA"], has_full_text: true },
    dates: ["2026-04-01", "2026-04-30"],
    expectedMode: "keyword",
    live: { minResults: 1, maxMs: 26_000, arxivId: "2604.00487" }
  },
  {
    id: "exact-arxiv-and-day",
    question: "确认 arXiv:2510.18179 是不是 2025 年 10 月 21 日发表的",
    args: { query: "2510.18179", top_k: 1, search_scope: ["arxiv_id"],
      filters: { published_from: "2025-10-21", published_to: "2025-10-21" } },
    indexFilters: { year_from: 2025, year_to: 2025 },
    dates: ["2025-10-21", "2025-10-21"],
    expectedMode: "keyword",
    live: { minResults: 1, maxMs: 15_000, arxivId: "2510.18179" }
  },
  {
    id: "exact-arxiv-wrong-day",
    question: "确认同一篇论文是否发表于前一天",
    args: { query: "2510.18179", top_k: 1, search_scope: ["arxiv_id"],
      filters: { published_from: "2025-10-20", published_to: "2025-10-20" } },
    indexFilters: { year_from: 2025, year_to: 2025 },
    dates: ["2025-10-20", "2025-10-20"],
    expectedMode: "keyword",
    live: { minResults: 0, maxMs: 15_000, minRetrieved: 1 }
  },
  {
    id: "doi-and-leap-day",
    question: "按 DOI 验证 2024 年闰日的记录",
    args: { query: "10.0000/fixture", top_k: 1, search_scope: ["doi"],
      filters: { published_from: "2024-02-29", published_to: "2024-02-29" } },
    indexFilters: { year_from: 2024, year_to: 2024 },
    dates: ["2024-02-29", "2024-02-29"],
    expectedMode: "keyword"
  },
  {
    id: "collection-venue-discipline-multilingual",
    question: "在自有馆藏的 agents/评测 目录里，搜 10 月的智能体评测论文，限 ICLR 和计算机学科，排除旧库",
    args: { query: "智能体评测", search_queries: ["agent evaluation", "benchmark"], search_scope: ["title", "abstract"], discipline: "cs",
      filters: { published_from: "2025-10-01", published_to: "2025-10-31", venue: "ICLR", paper_type: "article",
        collection_key: "agents", collection_subdir: "own", collection_path: "agents/评测", include_legacy: false } },
    indexFilters: { year_from: 2025, year_to: 2025, venue: "ICLR", paper_type: "article", collection_key: "agents",
      collection_subdir: "own", collection_path: "agents/评测", include_legacy: false },
    dates: ["2025-10-01", "2025-10-31"]
  },
  {
    id: "native-year-no-fulltext",
    question: "在 2024 年的相关工作馆藏找图网络论文，只要尚未有全文的",
    args: { query: "graph neural networks", sort_by: "created_at", mode: "keyword",
      filters: { year_from: 2024, year_to: 2024, has_full_text: false, collection_subdir: "relatework", include_legacy: false } },
    indexFilters: { year_from: 2024, year_to: 2024, has_full_text: false, collection_subdir: "relatework", include_legacy: false },
    expectedMode: "keyword"
  },
  {
    id: "invalid-calendar-day",
    question: "查 2025 年 2 月 29 日的论文",
    args: { query: "agent", filters: { published_from: "2025-02-29" } },
    error: "invalid_search_constraint:published_from"
  },
  {
    id: "reversed-date",
    question: "起点比终点晚",
    args: { query: "agent", filters: { published_from: "2026-10-31", published_to: "2026-10-01" } },
    error: "invalid_search_constraint:publication_date_range"
  }
];
