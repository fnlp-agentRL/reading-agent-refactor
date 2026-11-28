# Reading Agent

An independent research agent for literature search, paper reading, evidence
organization, and report generation.

The repository contains a generic model and tool loop, paper-oriented reading
tools, durable sessions and runs, HTTP/SSE delivery, and whole-agent MCP
delegation. External services, credentials, data directories, and deployment
configuration are supplied at runtime.

## Requirements

- Node.js 22 or newer
- pnpm 10.23 or newer

## Development

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

The server reads a runtime configuration file. Use the example in
`configs/reading-chat.example.json`, keep credentials in environment variables,
and configure corpus and output directories outside the repository.

## Layout

- `apps/server` provides the HTTP chat service, SSE events, sessions, runs,
  artifacts, and whole-agent MCP endpoint.
- `packages/core` provides model clients, the generic tool loop, context
  management, paper search and reading, evidence artifacts, and report writing.
- `resources/reading` contains skills and tool descriptions used by the agent.
- `scripts` contains small local service and trace utilities.

The service is designed to work with a literature backend through a documented
adapter. Provider URLs, tokens, filesystem roots, and model settings are
runtime configuration and are intentionally absent from this repository.
