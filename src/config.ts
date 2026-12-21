export interface Config {
  /** Redmine base URL without a trailing slash, e.g. https://redmine.example.com or https://example.com/redmine */
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  /**
   * Headers added to every request, e.g. Cloudflare Access service-token headers.
   * Their values are secrets: they are never logged and are removed from all output.
   */
  extraHeaders: Record<string, string>;
  /** Non-fatal notes for stderr (never includes the key). */
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const warnings: string[] = [];

  const rawUrl = (env.REDMINE_URL ?? "").trim();
  const apiKey = (env.REDMINE_API_KEY ?? "").trim();

  let baseUrl = "";
  if (!rawUrl) {
    problems.push("REDMINE_URL が設定されていません (例: https://redmine.example.com)");
  } else {
    let url: URL | undefined;
    try {
      url = new URL(rawUrl);
    } catch {
      problems.push(`REDMINE_URL が URL として読めません: ${rawUrl}`);
    }
    if (url) {
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        problems.push(`REDMINE_URL は http:// か https:// で始めてください: ${rawUrl}`);
      } else if (url.username || url.password) {
        problems.push("REDMINE_URL にユーザー名やパスワードを含めないでください");
      } else if (url.search || url.hash) {
        problems.push("REDMINE_URL に ? や # 以降を含めないでください (APIキーは REDMINE_API_KEY で渡します)");
      } else {
        // Keep a sub-path (Redmine under /redmine), drop trailing slashes and a pasted .json page.
        const path = url.pathname.replace(/\/+$/, "");
        baseUrl = `${url.origin}${path}`;
        if (url.protocol === "http:" && !isLocalHost(url.hostname)) {
          warnings.push(
            "REDMINE_URL が http:// です。APIキーが暗号化されずに送られます。https:// が使えるならそちらにしてください。",
          );
        }
      }
    }
  }

  if (!apiKey) {
    problems.push("REDMINE_API_KEY が設定されていません (Redmine の 個人設定 > APIアクセスキー)");
  } else if (/\s/.test(apiKey)) {
    problems.push("REDMINE_API_KEY に空白や改行が含まれています");
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const rawTimeout = env.REDMINE_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    const n = Number(rawTimeout);
    if (!Number.isInteger(n) || n < 1000 || n > 600_000) {
      problems.push("REDMINE_TIMEOUT_MS は 1000〜600000 の整数 (ミリ秒) にしてください");
    } else {
      timeoutMs = n;
    }
  }

  const extraHeaders = loadExtraHeaders(env, problems, warnings);
  if (Object.keys(extraHeaders).length > 0 && baseUrl.startsWith("http://") && !isLocalHost(new URL(baseUrl).hostname)) {
    warnings.push("追加ヘッダー (Cloudflare Access のトークンなど) が http:// で暗号化されずに送られます。https:// にしてください。");
  }

  if (problems.length > 0) {
    throw new ConfigError(`redmine-mcp の設定に問題があります:\n- ${problems.join("\n- ")}`);
  }

  return { baseUrl, apiKey, timeoutMs, extraHeaders, warnings };
}

/** Headers this server sets itself, or that must not be set by hand. */
const RESERVED_HEADERS = new Set([
  "x-redmine-api-key",
  "content-type",
  "accept",
  "content-length",
  "host",
  "connection",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "expect",
  "proxy-connection",
]);

// RFC 9110 token characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * REDMINE_EXTRA_HEADERS: a JSON object of extra request headers, e.g.
 *   {"CF-Access-Client-Id":"xxx.access","CF-Access-Client-Secret":"yyy"}
 * CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET: the Cloudflare Access service token (same names as karumi).
 * Error messages name the variable and the header, never a value.
 */
function loadExtraHeaders(env: NodeJS.ProcessEnv, problems: string[], warnings: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  const seen = new Map<string, string>(); // lower-case name -> where it came from

  const add = (name: string, value: string, source: string) => {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name)) {
      problems.push(`${source}: ヘッダー名「${name}」に使えない文字があります`);
      return;
    }
    if (RESERVED_HEADERS.has(lower)) {
      problems.push(`${source}: ヘッダー「${name}」はこのサーバーが自分で設定するため指定できません (APIキーは REDMINE_API_KEY で渡します)`);
      return;
    }
    if (value === "") {
      problems.push(`${source}: ヘッダー「${name}」の値が空です`);
      return;
    }
    if (/[\r\n\0]/.test(value)) {
      problems.push(`${source}: ヘッダー「${name}」の値に改行などの制御文字が含まれています`);
      return;
    }
    if (!/^[\t\x20-\x7e\x80-\xff]*$/.test(value)) {
      problems.push(`${source}: ヘッダー「${name}」の値に HTTP ヘッダーで送れない文字 (全角文字など) が含まれています`);
      return;
    }
    const prev = seen.get(lower);
    if (prev) {
      problems.push(`ヘッダー「${name}」が ${prev} と ${source} の両方で指定されています。どちらか一方にしてください`);
      return;
    }
    seen.set(lower, source);
    headers[name] = value;
  };

  const raw = env.REDMINE_EXTRA_HEADERS?.trim();
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
      problems.push('REDMINE_EXTRA_HEADERS は JSON のオブジェクトで書いてください (例: {"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"})');
    }
    if (parsed !== undefined) {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        problems.push("REDMINE_EXTRA_HEADERS は JSON のオブジェクト ({ ... }) で書いてください");
      } else {
        for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value !== "string") {
            problems.push(`REDMINE_EXTRA_HEADERS: ヘッダー「${name}」の値は文字列にしてください`);
            continue;
          }
          add(name.trim(), value.trim(), "REDMINE_EXTRA_HEADERS");
        }
      }
    }
  }

  const id = env.CF_ACCESS_CLIENT_ID?.trim() ?? "";
  const secret = env.CF_ACCESS_CLIENT_SECRET?.trim() ?? "";
  if (id && !secret) problems.push("CF_ACCESS_CLIENT_ID があるのに CF_ACCESS_CLIENT_SECRET がありません。2つそろえて設定してください");
  if (secret && !id) problems.push("CF_ACCESS_CLIENT_SECRET があるのに CF_ACCESS_CLIENT_ID がありません。2つそろえて設定してください");
  if (id && secret) {
    if (!id.endsWith(".access")) {
      warnings.push("CF_ACCESS_CLIENT_ID が「.access」で終わっていません。Client ID と Client Secret を取り違えていないか確認してください。");
    }
    add("CF-Access-Client-Id", id, "CF_ACCESS_CLIENT_ID");
    add("CF-Access-Client-Secret", secret, "CF_ACCESS_CLIENT_SECRET");
  }

  return headers;
}

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");
}
