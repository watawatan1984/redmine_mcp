import type { Config } from "./config.js";

const USER_AGENT = "redmine-mcp/0.2.0";
/** Header values shorter than this are not scrubbed from output (they would mangle ordinary text). */
const MIN_SECRET_LENGTH = 6;

export type RedmineErrorKind =
  | "auth"
  | "forbidden"
  | "not_found"
  | "validation"
  | "redirect"
  | "not_json"
  | "server"
  | "timeout"
  | "network"
  | "http";

/** An error whose message is safe to show to the model and the user (never contains the API key). */
export class RedmineError extends Error {
  readonly kind: RedmineErrorKind;
  readonly status?: number;
  readonly errors: string[];

  constructor(kind: RedmineErrorKind, message: string, options: { status?: number; errors?: string[] } = {}) {
    super(message);
    this.name = "RedmineError";
    this.kind = kind;
    this.status = options.status;
    this.errors = options.errors ?? [];
  }
}

export type QueryValue = string | number | boolean | undefined | null;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface CurrentUser {
  id: number;
  login?: string;
  firstname?: string;
  lastname?: string;
  admin?: boolean;
  [key: string]: unknown;
}

export class RedmineClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly secrets: string[];
  private readonly fetchImpl: FetchLike;
  private currentUser?: Promise<CurrentUser>;

  constructor(
    config: Pick<Config, "baseUrl" | "apiKey" | "timeoutMs"> & Partial<Pick<Config, "extraHeaders">>,
    fetchImpl: FetchLike = fetch,
  ) {
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs;
    this.extraHeaders = { ...(config.extraHeaders ?? {}) };
    // Longest first, so a secret that contains another is scrubbed whole.
    this.secrets = [config.apiKey, ...Object.values(this.extraHeaders).filter((v) => v.length >= MIN_SECRET_LENGTH)]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    this.fetchImpl = fetchImpl;
  }

  issueUrl(id: number): string {
    return `${this.baseUrl}/issues/${id}`;
  }

  /** Remove the API key and extra header values from any text before it leaves this process. */
  redact(text: string): string {
    let out = text;
    for (const secret of this.secrets) out = out.split(secret).join("[REDACTED]");
    return out;
  }

  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>("GET", path, { query }) as Promise<T>;
  }

  post<T>(path: string, body: unknown): Promise<T | undefined> {
    return this.request<T>("POST", path, { body });
  }

  put(path: string, body: unknown): Promise<unknown> {
    return this.request("PUT", path, { body });
  }

  /**
   * Checks the key once per process. Redmine treats an unknown key as an anonymous user on most
   * read endpoints (when login is not required), so without this check a wrong key would quietly
   * show only public data. /users/current.json returns 401 for an unknown key.
   */
  ensureAuthenticated(): Promise<CurrentUser> {
    if (!this.currentUser) {
      this.currentUser = this.get<{ user: CurrentUser }>("/users/current.json").then(
        (r) => {
          if (!r?.user || typeof r.user.id !== "number") {
            throw new RedmineError("not_json", "Redmine から想定外の応答がありました (/users/current.json)。REDMINE_URL を確認してください。");
          }
          return r.user;
        },
        (err: unknown) => {
          this.currentUser = undefined;
          throw err;
        },
      );
    }
    return this.currentUser;
  }

  async request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, options: RequestOptions = {}): Promise<T | undefined> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
    const shownPath = `${method} ${url.pathname}`;

    const hasUserAgent = Object.keys(this.extraHeaders).some((k) => k.toLowerCase() === "user-agent");
    const headers: Record<string, string> = {
      ...(hasUserAgent ? {} : { "User-Agent": USER_AGENT }),
      ...this.extraHeaders,
      "X-Redmine-API-Key": this.apiKey,
      Accept: "application/json",
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body,
        // Never follow redirects: a redirect can turn POST into GET (the write silently does not
        // happen) and would send the API key header to whatever host the Location points to.
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        const unsure = method === "GET" ? "" : " 書き込みは Redmine 側で反映済みの可能性があります。繰り返す前に課題を取得して確かめてください。";
        throw new RedmineError("timeout", `Redmine が ${this.timeoutMs / 1000} 秒以内に応答しませんでした (${shownPath})。REDMINE_URL とネットワークを確認してください。${unsure}`);
      }
      const detail = e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
      const certHint = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(String(detail))
        ? " 社内CAや自己署名の証明書なら、その CA 証明書のパスを NODE_EXTRA_CA_CERTS に設定してください。"
        : "";
      throw new RedmineError("network", this.redact(`Redmine に接続できませんでした (${shownPath}): ${detail}。REDMINE_URL を確認してください。${certHint}`));
    }

    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    const isJson = contentType.includes("json");
    let parsed: unknown;
    if (text && isJson) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      const location = res.headers.get("location");
      let hint = "";
      if (location) {
        try {
          const to = new URL(location, url);
          if (to.hostname.endsWith(".cloudflareaccess.com")) {
            hint = this.extraHeaders["CF-Access-Client-Id"]
              ? " Cloudflare Access のログイン画面へ転送されています。CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET のサービストークンが正しいか、Access のポリシーでそのトークンが許可 (Service Auth) されているか確認してください。"
              : " Cloudflare Access のログイン画面へ転送されています。この Redmine は Access で守られているので、CF_ACCESS_CLIENT_ID と CF_ACCESS_CLIENT_SECRET にサービストークンを設定してください。";
          } else if (to.protocol === "https:" && url.protocol === "http:") {
            hint = ` https:// へ転送されています。REDMINE_URL を https:// で始めてください。`;
          } else if (/\/login\b/.test(to.pathname)) {
            hint = " ログイン画面へ転送されています。APIキーが届いていないか、REST API が無効の可能性があります。";
          } else {
            hint = ` 転送先: ${to.origin}${to.pathname}。REDMINE_URL を転送先に合わせてください。`;
          }
        } catch {
          // ignore unparsable Location
        }
      }
      throw new RedmineError("redirect", `Redmine がリダイレクトを返しました (${res.status}, ${shownPath})。安全のため転送には従いません。${hint}`, { status: res.status });
    }

    const errors = extractErrors(parsed);
    const errorSuffix = errors.length > 0 ? `: ${errors.join(" / ")}` : "";
    const cloudflareHint = this.cloudflareHint(res, text, parsed, isJson);

    if (res.ok) {
      if (!text.trim()) return undefined; // 204 No Content (PUT) or empty 200
      if (!isJson || parsed === undefined) {
        throw new RedmineError(
          "not_json",
          `Redmine の JSON API ではない応答が返りました (${res.status}, ${shownPath}, ${contentType || "content-type なし"})。REDMINE_URL が Redmine のトップ (例: https://redmine.example.com) を指しているか確認してください。`,
          { status: res.status },
        );
      }
      return parsed as T;
    }

    switch (res.status) {
      case 401:
        throw new RedmineError(
          "auth",
          cloudflareHint
            ? `Redmine に届く前に Cloudflare が拒否しました (401, ${shownPath})。${cloudflareHint}`
            : `認証に失敗しました (401, ${shownPath})。REDMINE_API_KEY が正しいか、Redmine の 管理 > 設定 > API で「RESTによるWebサービスを有効にする」がオンか確認してください。`,
          { status: 401, errors },
        );
      case 403:
        throw new RedmineError(
          "forbidden",
          cloudflareHint
            ? `Redmine に届く前に Cloudflare が拒否しました (403, ${shownPath})。${cloudflareHint}`
            : `権限がありません (403, ${shownPath})${errorSuffix}。このAPIキーのユーザーにその操作の権限があるか確認してください。REST API が無効な場合もこの応答になります。`,
          { status: 403, errors },
        );
      case 404:
        throw new RedmineError(
          "not_found",
          `見つかりません (404, ${shownPath})。ID が正しいか、このユーザーから見えるか確認してください。${isJson ? "" : "REDMINE_URL が正しいかも確認してください。"}`,
          { status: 404, errors },
        );
      case 422:
        throw new RedmineError("validation", `Redmine が入力を受け付けませんでした (422, ${shownPath})${errorSuffix || ": 理由は返されませんでした"}`, {
          status: 422,
          errors,
        });
      default:
        if (res.status >= 500) {
          throw new RedmineError("server", `Redmine 側でエラーが起きました (${res.status}, ${shownPath})${errorSuffix}`, { status: res.status, errors });
        }
        throw new RedmineError("http", `Redmine がエラーを返しました (${res.status}, ${shownPath})${errorSuffix}`, { status: res.status, errors });
    }
  }

  /**
   * A 401/403 from Cloudflare (Access or WAF), not from Redmine. Empty when it is Redmine's own answer.
   * Behind Cloudflare every response carries cf-ray, Redmine's too, so look at what Redmine itself sends:
   * its API answers 401 with `WWW-Authenticate: Basic realm="Redmine API"`, and 401/403 as
   * `application/json` with an empty body or an `errors` list (checked against Redmine 6).
   */
  private cloudflareHint(res: Response, text: string, parsed: unknown, isJson: boolean): string {
    if (res.status !== 401 && res.status !== 403) return "";
    const fromCloudflare = res.headers.has("cf-ray") || /cloudflare/i.test(res.headers.get("server") ?? "");
    if (!fromCloudflare) return "";
    const redmineRealm = res.status === 401 && /redmine/i.test(res.headers.get("www-authenticate") ?? "");
    const redmineBody = isJson && (text.trim() === "" || (!!parsed && typeof parsed === "object" && "errors" in parsed));
    if (redmineRealm || redmineBody) return "";
    if (res.headers.get("cf-mitigated") === "challenge") {
      return "Cloudflare のボット対策 (チャレンジ) で止められています。Cloudflare の WAF やボット対策で、この接続 (サービストークンや送信元) を除外してください。";
    }
    return this.extraHeaders["CF-Access-Client-Id"]
      ? "Cloudflare Access のサービストークン (CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET) が違うか、Access のポリシーで許可されていない可能性があります。"
      : "この Redmine が Cloudflare Access で守られているなら、CF_ACCESS_CLIENT_ID と CF_ACCESS_CLIENT_SECRET にサービストークンを設定してください。";
  }
}

function extractErrors(parsed: unknown): string[] {
  if (!parsed || typeof parsed !== "object") return [];
  const raw = (parsed as { errors?: unknown }).errors;
  if (Array.isArray(raw)) {
    return raw.flatMap((e) => (Array.isArray(e) ? [e.join(" ")] : [String(e)])).filter(Boolean);
  }
  if (typeof raw === "string") return [raw];
  return [];
}
