# Changelog

## 0.2.0
- `browser_open`: `offset` paging for long pages (continuation hint instead of silent truncation), `include_links` page-link list, explicit `from <requested>` when the server followed a redirect
- `browser_search`: `time_range` (day/week/month/year) to cut stale aggregator noise
- raw `text/plain` URLs (source/markdown files) now pass through verbatim — no markdown mangling, no spurious escalation footer

## 0.1.0
- Initial: browser_search / browser_open (auto-escalate) / browser_render, /pi-browser login flow
