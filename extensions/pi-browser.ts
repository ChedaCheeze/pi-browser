/**
 * PI-Browser — universal agent-web connector for Pi.
 *
 * Same UX as the llama-swap connector: point it once at a server URL, Pi
 * gains three web tools backed by that server:
 *
 *   browser_search  q=...              -> GET /search   (aggregated web search)
 *   browser_open    url=...            -> GET /read, auto-escalates to /render
 *                                         when the page is JS-heavy (one verb,
 *                                         content out)
 *   browser_render  url=... mode=...   -> GET /render explicitly
 *                                         (html | text | screenshot)
 *
 * Setup (once, interactive — like /login for providers):
 *   /pi-browser login        enter the server URL; validated against /health
 *   /pi-browser              show status + live health
 *   /pi-browser logout
 *
 * Config precedence: PI_BROWSER_URL env -> ~/.pi/agent/pi-browser.json.
 * Built-in web_search / web_fetch are untouched by this extension.
 */
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

const CONFIG_PATH = join(homedir(), ".pi", "agent", "pi-browser.json");
const MIN_USEFUL_TEXT = 150; // below this, /read probably met a JS shell page
const OPEN_TEXT_CAP = 20000;

type Config = { url: string };
type Capabilities = { gateway: boolean; searxng: boolean; render: boolean };

function normalizeBaseUrl(raw: string): string {
  const url = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(url)) {
    throw new Error(`URL must start with http:// or https:// (got: ${raw})`);
  }
  return url;
}

async function readConfig(): Promise<Config | undefined> {
  const envUrl = process.env.PI_BROWSER_URL?.trim();
  if (envUrl) {
    try {
      return { url: normalizeBaseUrl(envUrl) };
    } catch {
      /* fall through to file config */
    }
  }
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Config;
    if (parsed?.url) return { url: normalizeBaseUrl(parsed.url) };
  } catch {
    /* not configured */
  }
  return undefined;
}

async function apiFetch(
  baseUrl: string,
  path: string,
  params: Record<string, string | number | undefined>,
  timeoutMs: number,
): Promise<{ status: number; json: any }> {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") usp.set(k, String(v));
  }
  const qs = usp.toString();
  const res = await fetch(`${baseUrl}${path}${qs ? `?${qs}` : ""}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json: any = undefined;
  try {
    json = await res.json();
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, json };
}

function gatewayError(json: any, status: number): string {
  return json?.error ?? `server returned HTTP ${status}`;
}

export default function (pi: ExtensionAPI) {
  // ---- helpers over current config (resolved per call: config can change mid-session) ----
  async function requireConfig(): Promise<Config> {
    const config = await readConfig();
    if (!config) {
      throw new Error(
        "PI-Browser is not configured. Run /pi-browser login and enter your agent-web server URL.",
      );
    }
    return config;
  }

  // ---- tools ----
  pi.registerTool({
    name: "browser_search",
    label: "PI-Browser search",
    description:
      "Web search via the LAN agent-web server (SearXNG, multi-engine, JSON). Returns ranked results with title/url/content snippet.",
    promptSnippet: "Web search via the local agent-web server",
    promptGuidelines: [
      "Use browser_search for web searches when the agent-web server is configured; it is local, keyless, and multi-engine.",
    ],
    parameters: Type.Object({
      q: Type.String({ description: "Search query" }),
      categories: Type.Optional(Type.String({ description: "e.g. general, news, it" })),
      language: Type.Optional(Type.String({ description: "e.g. en" })),
      pageno: Type.Optional(Type.Number({ description: "result page, 1-based" })),
      time_range: Type.Optional(
        Type.Union(
          [Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")],
          { description: "restrict results to this recency window" },
        ),
      ),
    }),

    async execute(_id, params) {
      const config = await requireConfig();
      const { status, json } = await apiFetch(
        config.url, "/search",
        { q: params.q, categories: params.categories, language: params.language, pageno: params.pageno, time_range: params.time_range },
        20_000,
      );
      if (status !== 200) {
        throw new Error(`browser_search failed: ${gatewayError(json, status)}`);
      }
      const results: any[] = json?.results ?? [];
      const lines = results.slice(0, 15).map(
        (r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${(r.content ?? "").slice(0, 300)}`,
      );
      const text = results.length
        ? lines.join("\n")
        : `no results for ${params.q}`;
      return {
        content: [{ type: "text", text }],
        details: { query: params.q, count: results.length },
      };
    },
  });

  pi.registerTool({
    name: "browser_open",
    label: "PI-Browser open",
    description:
      "Read a URL as clean markdown/text. Tries the fast reader first and automatically escalates to headless-browser rendering when the page is JS-heavy or unextractable. Give it a URL, get content.",
    promptSnippet: "Fetch any URL as readable text; auto-renders JS pages",
    promptGuidelines: [
      "Use browser_open to read web pages when the agent-web server is configured; it handles JS-heavy pages automatically, so do not pre-emptively call browser_render.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "http(s) URL to open" }),
      max_chars: Type.Optional(Type.Number({ description: `max text length (default ${OPEN_TEXT_CAP})` })),
      offset: Type.Optional(Type.Number({ description: "character offset for continuing a truncated page" })),
      include_links: Type.Optional(Type.Boolean({ description: "append the page's link list (default true)" })),
    }),

    async execute(_id, params) {
      const config = await requireConfig();
      const maxChars = params.max_chars ?? OPEN_TEXT_CAP;
      const offset = params.offset ?? 0;
      const read = await apiFetch(
        config.url, "/read",
        { url: params.url, max_chars: maxChars, offset }, 40_000,
      );
      const readText: string | undefined = read.json?.text;
      const goodEnough =
        read.status === 200 && readText && (offset > 0 || readText.length >= MIN_USEFUL_TEXT);
      if (goodEnough) {
        return {
          content: [{ type: "text", text: formatOpen(read.json, "read", params.url, params.include_links) }],
          details: { url: read.json.url, mode: "read", cached: read.json.cached },
        };
      }
      const readError = read.status !== 200
        ? gatewayError(read.json, read.status)
        : undefined;

      // escalate: JS-heavy / thin / blocked for the plain reader
      const render = await apiFetch(
        config.url, "/render",
        { url: params.url, mode: "text", max_chars: maxChars, offset }, 70_000,
      );
      if (render.status === 200 && render.json?.text) {
        const note = readError ? `(plain reader: ${readError})` : "(plain reader returned too little content)";
        return {
          content: [{ type: "text", text: `${formatOpen(render.json, "render", params.url, params.include_links)}\n\n${note}` }],
          details: { url: render.json.url, mode: "render", rendered_ms: render.json.rendered_ms },
        };
      }
      throw new Error(
        `browser_open failed: reader: ${readError ?? "thin content"}; renderer: ${gatewayError(render.json, render.status)}`,
      );
    },
  });

  pi.registerTool({
    name: "browser_render",
    label: "PI-Browser render",
    description:
      "Render a URL with the headless browser explicitly. mode=html returns post-JS HTML, mode=text returns extracted markdown, mode=screenshot saves a PNG locally and returns its path (view it with the read tool).",
    parameters: Type.Object({
      url: Type.String({ description: "http(s) URL to render" }),
      mode: Type.Optional(
        Type.Union(
          [Type.Literal("html"), Type.Literal("text"), Type.Literal("screenshot")],
          { description: "html | text | screenshot (default text)" },
        ),
      ),
    }),

    async execute(_id, params) {
      const config = await requireConfig();
      const mode = params.mode ?? "text";
      const { status, json } = await apiFetch(
        config.url, "/render", { url: params.url, mode }, 70_000,
      );
      if (status !== 200) {
        throw new Error(`browser_render failed: ${gatewayError(json, status)}`);
      }
      if (mode === "screenshot") {
        const dir = join(tmpdir(), "pi-browser");
        mkdirSync(dir, { recursive: true });
        const file = join(
          dir,
          `shot-${new Date().toISOString().replace(/[:.]/g, "")}.png`,
        );
        await writeFile(file, Buffer.from(json.screenshot_b64, "base64"));
        return {
          content: [{ type: "text", text: `screenshot saved: ${file} (view with the read tool)` }],
          details: { url: json.url, mode, file },
        };
      }
      const body = mode === "html" ? json.html : json.text;
      return {
        content: [{ type: "text", text: body ?? "(empty)" }],
        details: { url: json.url, mode, rendered_ms: json.rendered_ms },
      };
    },
  });

  // ---- /pi-browser command ----
  pi.registerCommand("pi-browser", {
    description: "login | logout | (no args) status + live health",
    async handler(args, ctx) {
      const sub = (args ?? "").trim().toLowerCase();

      if (sub === "login") {
        const answer = await ctx.ui.input(
          "agent-web server URL:",
          "http://127.0.0.1:8501",
        );
        if (!answer) {
          ctx.ui.notify("PI-Browser: no URL entered, nothing changed", "warning");
          return;
        }
        let url: string;
        try {
          url = normalizeBaseUrl(answer);
        } catch (err: any) {
          ctx.ui.notify(`PI-Browser: ${err.message}`, "error");
          return;
        }
        ctx.ui.notify("checking /health ...", "info");
        try {
          const { status, json } = await apiFetch(url, "/health", {}, 5_000);
          if (status !== 200 && status !== 503) {
            ctx.ui.notify(`PI-Browser: ${url} did not answer like an agent-web gateway (HTTP ${status})`, "error");
            return;
          }
          await writeFile(CONFIG_PATH, JSON.stringify({ url }, null, 2) + "\n");
          const caps = describeCaps(json as Capabilities);
          const warning = status === 503 ? " (degraded — some services down)" : "";
          ctx.ui.notify(`PI-Browser configured: ${url} — ${caps}${warning}`, "info");
        } catch (err: any) {
          ctx.ui.notify(`PI-Browser: cannot reach ${url} (${err.message}) — nothing saved`, "error");
        }
        return;
      }

      if (sub === "logout") {
        await writeFile(CONFIG_PATH, JSON.stringify({ url: "" }, null, 2) + "\n");
        if (process.env.PI_BROWSER_URL) {
          ctx.ui.notify("PI-Browser: config cleared (note: PI_BROWSER_URL env still set and wins until unset)", "warning");
        } else {
          ctx.ui.notify("PI-Browser: config cleared", "info");
        }
        return;
      }

      const config = await readConfig();
      if (!config?.url) {
        ctx.ui.notify("PI-Browser: not configured — run /pi-browser login", "warning");
        return;
      }
      try {
        const { status, json } = await apiFetch(config.url, "/health", {}, 5_000);
        ctx.ui.notify(
          `PI-Browser: ${config.url} — ${describeCaps(json as Capabilities)} (HTTP ${status})`,
          status === 200 ? "info" : "warning",
        );
      } catch (err: any) {
        ctx.ui.notify(`PI-Browser: ${config.url} unreachable (${err.message})`, "error");
      }
    },
  });

  // ---- session-start nudge ----
  pi.on("session_start", async (_event, ctx) => {
    const config = await readConfig();
    if (!config?.url) {
      ctx.ui.notify("PI-Browser: not configured — run /pi-browser login", "warning");
    }
  });
}

function formatOpen(json: any, mode: string, requested?: string, includeLinks?: boolean): string {
  const bits = [
    `# ${json.title ?? json.url}`,
  ];
  const redirect = requested && json.url && normalizeBaseUrl(requested) !== json.url
    ? ` (from ${requested})` : "";
  bits.push(
    `url: ${json.url}${redirect}${json.cached ? " (cached)" : ""}${mode === "render" ? ` (rendered in ${json.rendered_ms}ms)` : ""}`,
    "",
    json.text ?? "",
  );
  if (json.truncated && typeof json.text_len === "number") {
    const from = json.offset ?? 0;
    const to = Math.min(from + (json.text ?? "").length, json.text_len);
    bits.push(
      "",
      `[showing chars ${from}-${to} of ${json.text_len} — call again with offset=${to} to continue]`,
    );
  }
  if (includeLinks !== false && Array.isArray(json.links) && json.links.length) {
    bits.push("", `Links (${json.links.length}):`, ...json.links.map((l: string) => `  ${l}`));
  }
  return bits.join("\n");
}

function describeCaps(json: any): string {
  if (!json || typeof json !== "object") return "server answered, capabilities unknown";
  const caps = [
    json.gateway ? "gateway" : undefined,
    json.searxng ? "search" : undefined,
    json.render ? "render" : undefined,
  ].filter(Boolean);
  return caps.length ? caps.join(" + ") : "no services up";
}
