export interface Config {
  /** Redmine base URL without a trailing slash, e.g. https://redmine.example.com or https://example.com/redmine */
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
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

  if (problems.length > 0) {
    throw new ConfigError(`redmine-mcp の設定に問題があります:\n- ${problems.join("\n- ")}`);
  }

  return { baseUrl, apiKey, timeoutMs, warnings };
}

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");
}
