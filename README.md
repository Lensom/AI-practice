# ai-product

A learning project: an AI product built with Next.js + Gemini, one topic at a time.

```bash
npm run dev        # http://localhost:3000 (keys: see .env.example)
npm run mcp:stdio  # MCP server over stdio (usually launched by the host, not by you)
npm run mcp:inspect # MCP Inspector UI for the stdio server (http://localhost:6274)
```

## Topics

| # | Topic | Where in the code |
|---|-------|-------------------|
| 1 | Single LLM request | `/api/chat`, `src/lib/gemini.ts` |
| 2 | Streaming (SSE) | `/api/chat/stream`, `src/lib/sse.ts` |
| 3 | Vercel AI SDK + `useChat` | `/api/chat/ai-sdk`, page `/ai-sdk` |
| 4 | Tool calling | `src/lib/tools.ts`, `/api/chat/tools`, page `/tools` |
| 5 | Agent loop | `src/lib/agent-loop.ts`, `src/lib/agent.ts`, page `/agent` |
| 6 | UX for AI chat | `src/components/ai`, `src/hooks` |
| 7 | MCP (in progress) | server: `mcp/`, `/api/mcp` (HTTP, Bearer `MCP_AUTH_TOKEN`); client: `src/lib/mcp-client.ts`, `/api/chat/mcp`, page `/mcp` |
| 8 | Prompt caching | `src/lib/prompt-cache.ts`, `/api/cache/implicit`, `/api/cache/explicit`, page `/cache`; cache-safe final step in agents |
