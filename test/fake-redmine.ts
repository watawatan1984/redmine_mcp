import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A small in-memory stand-in for Redmine's REST API, close enough to the real responses
 * (checked against Redmine 6) for the tool tests. It is not a full implementation.
 */
export const API_KEY = "test-key-0123456789abcdef";

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  apiKey: string | undefined;
  body: unknown;
}

type Ref = { id: number; name: string };

interface Issue {
  id: number;
  project: Ref;
  tracker: Ref;
  status: Ref & { is_closed: boolean };
  priority: Ref;
  author: Ref;
  assigned_to?: Ref;
  parent?: { id: number };
  subject: string;
  description: string | null;
  start_date: string | null;
  due_date: string | null;
  done_ratio: number;
  is_private: boolean;
  estimated_hours: number | null;
  custom_fields: { id: number; name: string; value: string | string[] }[];
  created_on: string;
  updated_on: string;
  journals: { id: number; user: Ref; notes: string; created_on: string; private_notes: boolean; details: unknown[] }[];
}

export interface FakeOptions {
  /** Status ids the API user may not move issues to (Redmine silently ignores them, like a workflow). */
  blockedStatusIds?: number[];
  /** Every response is an HTML page (REDMINE_URL pointing at the wrong place). */
  html?: boolean;
  /** Every response is a redirect to this URL. */
  redirectTo?: string;
  /** Delay every response by this many ms. */
  delayMs?: number;
  /** Return 500 for this path. */
  failPath?: string;
  /** Return 403 for this path. */
  forbidPath?: string;
  /**
   * Act like Cloudflare Access in front of Redmine: without these headers, redirect to the Access
   * login; with wrong values, answer 403 with Cloudflare's HTML page.
   */
  cloudflareAccess?: Record<string, string>;
}

export class FakeRedmine {
  readonly requests: RecordedRequest[] = [];
  readonly rawHeaders: Record<string, string | string[] | undefined>[] = [];
  options: FakeOptions = {};
  private server?: Server;
  baseUrl = "";

  readonly user = { id: 1, login: "admin", firstname: "Redmine", lastname: "Admin", admin: true, api_key: API_KEY, mail: "admin@example.net" };
  readonly users: Record<number, Ref> = { 1: { id: 1, name: "Redmine Admin" }, 5: { id: 5, name: "山田 太郎" }, 6: { id: 6, name: "山田 花子" } };
  projects = [
    { id: 1, name: "害虫管理", identifier: "pest-ops", description: null, status: 1 },
    { id: 2, name: "Webサイト", identifier: "web", description: "site", status: 1 },
  ];
  readonly trackers: Ref[] = [
    { id: 1, name: "バグ" },
    { id: 2, name: "機能" },
    { id: 3, name: "サポート" },
  ];
  readonly statuses = [
    { id: 1, name: "新規", is_closed: false },
    { id: 2, name: "進行中", is_closed: false },
    { id: 5, name: "終了", is_closed: true },
  ];
  readonly priorities = [
    { id: 1, name: "低め", is_default: false, active: true },
    { id: 2, name: "通常", is_default: true, active: true },
    { id: 3, name: "高め", is_default: false, active: true },
    { id: 9, name: "廃止", is_default: false, active: false },
  ];
  readonly memberships: Record<number, { user?: Ref; group?: Ref; roles: Ref[] }[]> = {
    1: [
      { user: this.users[1]!, roles: [{ id: 3, name: "管理者" }] },
      { user: this.users[5]!, roles: [{ id: 4, name: "開発者" }] },
      { user: this.users[6]!, roles: [{ id: 4, name: "開発者" }] },
      { group: { id: 20, name: "現場チーム" }, roles: [{ id: 4, name: "開発者" }] },
    ],
    2: [{ user: this.users[5]!, roles: [{ id: 4, name: "開発者" }] }],
  };
  readonly customFieldIds = new Set([7]);
  issues: Issue[] = [];
  private nextIssueId = 1;
  private nextJournalId = 100;

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  seedIssue(partial: Partial<Issue> & { subject: string }): Issue {
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const issue: Issue = {
      id: this.nextIssueId++,
      project: { id: 1, name: "害虫管理" },
      tracker: this.trackers[0]!,
      status: this.statuses[0]!,
      priority: { id: 2, name: "通常" },
      author: this.users[1]!,
      description: null,
      start_date: null,
      due_date: null,
      done_ratio: 0,
      is_private: false,
      estimated_hours: null,
      custom_fields: [{ id: 7, name: "現場", value: "" }],
      created_on: now,
      updated_on: now,
      journals: [],
      ...partial,
    };
    this.issues.push(issue);
    return issue;
  }

  private send(res: ServerResponse, status: number, body?: unknown): void {
    if (body === undefined) {
      res.writeHead(status);
      res.end();
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.baseUrl);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const apiKey = req.headers["x-redmine-api-key"] as string | undefined;
    this.requests.push({ method: req.method ?? "GET", path: url.pathname, query: url.searchParams, apiKey, body });
    this.rawHeaders.push({ ...req.headers });

    const access = this.options.cloudflareAccess;
    if (access) {
      const sent = Object.keys(access).map((k) => req.headers[k.toLowerCase()]);
      if (sent.every((v) => v === undefined)) {
        res.writeHead(302, { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/redmine.example.com?kid=x", "CF-Ray": "abc-NRT", Server: "cloudflare" });
        res.end();
        return;
      }
      if (Object.entries(access).some(([k, v]) => req.headers[k.toLowerCase()] !== v)) {
        res.writeHead(403, { "Content-Type": "text/html", "CF-Ray": "abc-NRT", Server: "cloudflare" });
        res.end("<html><title>Forbidden</title><body>Cloudflare Access</body></html>");
        return;
      }
    }

    if (this.options.delayMs) await new Promise((r) => setTimeout(r, this.options.delayMs));
    if (this.options.redirectTo) {
      res.writeHead(302, { Location: this.options.redirectTo });
      res.end();
      return;
    }
    if (this.options.html) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><html><body>Welcome</body></html>");
      return;
    }
    if (this.options.failPath === url.pathname) return this.send(res, 500, undefined);
    if (this.options.forbidPath === url.pathname) return this.send(res, 403, undefined);

    // Like Redmine with "authentication required" off: an unknown key is anonymous on reads,
    // but /users/current.json says 401 and writes say 401/403.
    const authed = apiKey === API_KEY;
    const p = url.pathname;
    const m = req.method;

    if (m === "GET" && p === "/users/current.json") return authed ? this.send(res, 200, { user: this.user }) : this.send(res, 401, undefined);
    if (!authed && m !== "GET") return this.send(res, 401, undefined);

    if (m === "GET" && p === "/projects.json") {
      const { items, offset, limit } = paginate(this.projects, url);
      return this.send(res, 200, { projects: items, total_count: this.projects.length, offset, limit });
    }
    let match = p.match(/^\/projects\/([^/]+)\.json$/);
    if (m === "GET" && match) {
      const key = decodeURIComponent(match[1]!);
      const proj = this.projects.find((x) => String(x.id) === key || x.identifier === key);
      if (key === "archived-one") return this.send(res, 200, { project: { id: 99, name: "旧案件", identifier: "archived-one" } });
      return proj ? this.send(res, 200, { project: proj }) : this.send(res, 404, undefined);
    }
    match = p.match(/^\/projects\/(\d+)\/memberships\.json$/);
    if (m === "GET" && match) {
      const all = this.memberships[Number(match[1])] ?? [];
      const { items, offset, limit } = paginate(all, url);
      return this.send(res, 200, { memberships: items, total_count: all.length, offset, limit });
    }
    if (m === "GET" && p === "/trackers.json") return this.send(res, 200, { trackers: this.trackers });
    if (m === "GET" && p === "/issue_statuses.json") return this.send(res, 200, { issue_statuses: this.statuses });
    if (m === "GET" && p === "/enumerations/issue_priorities.json") return this.send(res, 200, { issue_priorities: this.priorities });

    if (m === "GET" && p === "/issues.json") {
      let list = [...this.issues];
      const pid = url.searchParams.get("project_id");
      if (pid) list = list.filter((i) => String(i.project.id) === pid || this.projects.find((x) => x.id === i.project.id)?.identifier === pid);
      const st = url.searchParams.get("status_id") ?? "open";
      if (st === "open") list = list.filter((i) => !i.status.is_closed);
      else if (st === "closed") list = list.filter((i) => i.status.is_closed);
      else if (st !== "*") list = list.filter((i) => String(i.status.id) === st);
      const as = url.searchParams.get("assigned_to_id");
      if (as) list = list.filter((i) => String(i.assigned_to?.id) === (as === "me" ? String(this.user.id) : as));
      const tr = url.searchParams.get("tracker_id");
      if (tr) list = list.filter((i) => String(i.tracker.id) === tr);
      const subj = url.searchParams.get("subject");
      if (subj?.startsWith("~")) list = list.filter((i) => i.subject.includes(subj.slice(1)));
      const total = list.length;
      const { items, offset, limit } = paginate(list, url);
      return this.send(res, 200, { issues: items.map(({ journals: _j, ...rest }) => rest), total_count: total, offset, limit });
    }

    match = p.match(/^\/issues\/(\d+)\.json$/);
    if (match) {
      const issue = this.issues.find((i) => i.id === Number(match![1]));
      if (!issue) return this.send(res, 404, undefined);
      if (m === "GET") {
        const include = (url.searchParams.get("include") ?? "").split(",");
        const { journals, ...rest } = issue;
        return this.send(res, 200, { issue: include.includes("journals") ? { ...rest, journals } : rest });
      }
      if (m === "PUT") {
        const attrs = ((body as { issue?: Record<string, unknown> })?.issue ?? {}) as Record<string, unknown>;
        const errors = this.apply(issue, attrs);
        if (errors.length) return this.send(res, 422, { errors });
        if (typeof attrs.notes === "string" && attrs.notes) {
          issue.journals.push({
            id: this.nextJournalId++,
            user: this.users[1]!,
            notes: attrs.notes,
            created_on: new Date().toISOString(),
            private_notes: attrs.private_notes === true,
            details: [],
          });
        }
        return this.send(res, 204);
      }
    }

    if (m === "POST" && p === "/issues.json") {
      const attrs = ((body as { issue?: Record<string, unknown> })?.issue ?? {}) as Record<string, unknown>;
      const proj = this.projects.find((x) => x.id === attrs.project_id || x.identifier === attrs.project_id);
      if (!attrs.subject) return this.send(res, 422, { errors: ["Subject cannot be blank"] });
      if (!proj) return this.send(res, 422, { errors: ["Project cannot be blank"] });
      const issue = this.seedIssue({ subject: String(attrs.subject), project: { id: proj.id, name: proj.name } });
      const errors = this.apply(issue, attrs);
      if (errors.length) {
        this.issues = this.issues.filter((i) => i !== issue);
        return this.send(res, 422, { errors });
      }
      const { journals: _j, ...rest } = issue;
      return this.send(res, 201, { issue: rest });
    }

    res.writeHead(404, { "Content-Type": "text/html" });
    res.end("<html>Not Found</html>");
  }

  /** Applies issue attributes the way Redmine does, silently skipping blocked ones. */
  private apply(issue: Issue, a: Record<string, unknown>): string[] {
    const errors: string[] = [];
    if (a.project_id !== undefined) {
      const proj = this.projects.find((x) => x.id === a.project_id);
      if (proj) issue.project = { id: proj.id, name: proj.name };
    }
    if (a.subject !== undefined) {
      if (!a.subject) errors.push("Subject cannot be blank");
      else issue.subject = String(a.subject);
    }
    if (a.tracker_id !== undefined) {
      const t = this.trackers.find((x) => x.id === a.tracker_id);
      if (!t) errors.push("Tracker is not included in the list");
      else issue.tracker = t;
    }
    if (a.status_id !== undefined) {
      const s = this.statuses.find((x) => x.id === a.status_id);
      if (s && !(this.options.blockedStatusIds ?? []).includes(s.id)) issue.status = s;
    }
    if (a.priority_id !== undefined) {
      const pr = this.priorities.find((x) => x.id === a.priority_id);
      if (pr) issue.priority = { id: pr.id, name: pr.name };
    }
    if (a.assigned_to_id !== undefined) {
      if (a.assigned_to_id === "") delete issue.assigned_to;
      else {
        const u = this.users[a.assigned_to_id as number];
        if (!u) errors.push("Assignee is invalid");
        else issue.assigned_to = u;
      }
    }
    if (a.parent_issue_id !== undefined) {
      if (a.parent_issue_id === "") delete issue.parent;
      else if (!this.issues.some((i) => i.id === a.parent_issue_id)) errors.push("Parent task is invalid");
      else issue.parent = { id: a.parent_issue_id as number };
    }
    if (a.description !== undefined) issue.description = a.description === "" ? null : String(a.description).replace(/\n/g, "\r\n");
    if (a.start_date !== undefined) issue.start_date = a.start_date === "" ? null : String(a.start_date);
    if (a.due_date !== undefined) {
      if (a.due_date !== "" && issue.start_date && String(a.due_date) < issue.start_date) errors.push("Due date must be greater than start date");
      else issue.due_date = a.due_date === "" ? null : String(a.due_date);
    }
    if (a.estimated_hours !== undefined) issue.estimated_hours = a.estimated_hours === "" ? null : Number(a.estimated_hours);
    if (a.done_ratio !== undefined) issue.done_ratio = Number(a.done_ratio);
    if (a.is_private !== undefined) issue.is_private = Boolean(a.is_private);
    if (Array.isArray(a.custom_fields)) {
      for (const cf of a.custom_fields as { id: number; value: string }[]) {
        const existing = issue.custom_fields.find((c) => c.id === cf.id);
        if (existing) existing.value = cf.value; // unknown custom fields are silently ignored, like Redmine
      }
    }
    issue.updated_on = new Date().toISOString();
    return errors;
  }
}

function paginate<T>(list: T[], url: URL): { items: T[]; offset: number; limit: number } {
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 25), 100);
  return { items: list.slice(offset, offset + limit), offset, limit };
}
