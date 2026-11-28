# Standalone Reading Agent

The server exposes a durable research conversation over HTTP/SSE and a
whole-agent MCP endpoint. A session owns the visible conversation, paper
candidates, reading results, and run references. A run represents one user
request. An artifact is an immutable file delivered by that run.

## Start

Create a local configuration from the example, set the model API key named by
`llm.apiKeyEnv`, and keep runtime data outside version control.

```bash
pnpm reading:chat --config ./configs/reading-chat.example.json
```

## HTTP API

The main endpoints are:

- `POST /api/sessions` creates a conversation.
- `POST /api/sessions/:sessionId/runs` submits a request. `requestId` makes a
  retry idempotent.
- `GET /api/runs/:runId` reads durable state and the final answer.
- `GET /api/runs/:runId/events` streams ordered events and supports replay.
- `POST /api/runs/:runId/cancel` requests cancellation.
- `GET /api/runs/:runId/artifacts/:artifactId` downloads an authorized report.
- `GET /health` reports process health.

Every protected request must resolve to the owner of the session or run.
Disconnecting from an event stream does not cancel a run. On restart, an
unfinished run is marked interrupted instead of silently replaying side effects.

## MCP

The whole-agent MCP endpoint delegates a natural-language research request to
the same session and run implementation as HTTP. It does not create a second
job registry or a second model loop. Clients should preserve the returned
session and run identifiers, poll long-running requests with the returned
cursor, and download report resources through the authorized artifact route.

## Runtime boundaries

The repository does not contain credentials, papers, reports, traces, or live
deployment configuration. Configure literature adapters, model providers,
skills, tools, and file roots explicitly for each environment. Do not expose a
whole filesystem as a public file root.
