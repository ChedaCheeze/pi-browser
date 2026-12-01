# PI-Browser

A [Pi](https://pi.dev) connector for a self-hosted **agent-web** stack: one
local HTTP server gives Pi keyless web search, a page reader, and a real
JS-capable headless browser. No cloud APIs, no keys, no telemetry — the
intelligence lives on your LAN.

Pairs with an agent-web deployment (SearXNG + search gateway + Playwright
Chromium on a single Proxmox LXC), but works with anything that implements
the four endpoints below.

## Install

```bash
pi install git:github.com/ChedaCheeze/pi-browser
pi
```

```
/pi-browser login
  agent-web server URL:  http://127.0.0.1:8080    # your server's address
```

The URL is validated against `/health` before saving, then persisted to
`~/.pi/agent/pi-browser.json`. Headless/CI fallback: set `PI_BROWSER_URL`
instead (it wins when both exist).

`/pi-browser` shows status + live health; `/pi-browser logout` clears it.

## Tools you get

| Tool | What it does |
|---|---|
| `browser_search` | Multi-engine web search (SearXNG JSON), with optional `time_range` recency filter |
| `browser_open` | URL in → clean readable text out. Tries the fast reader, **auto-escalates** to headless-browser rendering for JS-heavy pages. `offset` pages through long documents with a "call again with offset=N" hint; raw source/markdown files pass through verbatim |
| `browser_render` | Explicit render: `html`, `text`, or `screenshot` (saved PNG you can view with Pi's read tool) |

Built-in `web_search` / `web_fetch` are left untouched — run both sets side
by side and switch tool preferences whenever you trust the local stack.

## Server API expected

```
GET /search?q=...                 -> {"results":[{title,url,content},...]}
GET /read?url=...                 -> {"title","text",...} | 422 when unextractable
GET /render?url=...&mode=text|html|screenshot
                                  -> {"title","text"|"html"|"screenshot_b64","rendered_ms",...}
GET /health                       -> {"gateway":bool,"searxng":bool,"render":bool}
```

Rate-limited servers returning `429 {"error":...}` are surfaced to the model
so it can back off.

## Status

- v0.1.0 — verified against the agent-web stack: search, read caching,
  auto-escalation on JS-only pages, SSRF-guarded rendering.

## License

MIT
