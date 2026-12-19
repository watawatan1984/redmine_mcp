import { RedmineClient, RedmineError } from "./redmine.js";

/** A name the user gave could not be turned into a Redmine id. The message lists what is available. */
export class ResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResolveError";
  }
}

export interface Named {
  id: number;
  name: string;
}

export interface ProjectRef extends Named {
  identifier: string;
}

export interface StatusRef extends Named {
  is_closed?: boolean;
}

export interface MemberRef extends Named {
  kind: "user" | "group";
  roles: string[];
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const PAGE = 100;
const MAX_PAGES = 100; // 10,000 rows is far beyond any sane project/member list

interface CacheEntry<T> {
  at: number;
  value: Promise<T>;
}

export class Resolver {
  private readonly cache = new Map<string, CacheEntry<unknown>>();

  constructor(
    private readonly client: RedmineClient,
    private readonly now: () => number = Date.now,
  ) {}

  /** Drop cached lookups (after a name was not found, the list may simply be stale). */
  invalidate(key?: string): void {
    if (key) this.cache.delete(key);
    else this.cache.clear();
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key) as CacheEntry<T> | undefined;
    if (hit && this.now() - hit.at < CACHE_TTL_MS) return hit.value;
    const value = load();
    this.cache.set(key, { at: this.now(), value });
    value.catch(() => this.cache.delete(key));
    return value;
  }

  private async getAll<T>(path: string, field: string, query: Record<string, string | number> = {}): Promise<T[]> {
    const out: T[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.client.get<Record<string, unknown>>(path, { ...query, limit: PAGE, offset: page * PAGE });
      const items = (res?.[field] as T[] | undefined) ?? [];
      out.push(...items);
      const total = typeof res?.total_count === "number" ? res.total_count : undefined;
      if (items.length === 0 || total === undefined || out.length >= total) break;
    }
    return out;
  }

  projects(): Promise<ProjectRef[]> {
    return this.cached("projects", async () =>
      (await this.getAll<ProjectRef>("/projects.json", "projects")).map((p) => ({ id: p.id, name: p.name, identifier: p.identifier })),
    );
  }

  trackers(): Promise<Named[]> {
    return this.cached("trackers", async () => {
      const r = await this.client.get<{ trackers?: Named[] }>("/trackers.json");
      return (r?.trackers ?? []).map((t) => ({ id: t.id, name: t.name }));
    });
  }

  statuses(): Promise<StatusRef[]> {
    return this.cached("statuses", async () => {
      const r = await this.client.get<{ issue_statuses?: StatusRef[] }>("/issue_statuses.json");
      return (r?.issue_statuses ?? []).map((s) => ({ id: s.id, name: s.name, is_closed: s.is_closed }));
    });
  }

  priorities(): Promise<Named[]> {
    return this.cached("priorities", async () => {
      const r = await this.client.get<{ issue_priorities?: (Named & { active?: boolean })[] }>("/enumerations/issue_priorities.json");
      return (r?.issue_priorities ?? []).filter((p) => p.active !== false).map((p) => ({ id: p.id, name: p.name }));
    });
  }

  members(projectId: number): Promise<MemberRef[]> {
    return this.cached(`members:${projectId}`, async () => {
      type M = { user?: Named; group?: Named; roles?: { name: string }[] };
      let rows: M[];
      try {
        rows = await this.getAll<M>(`/projects/${projectId}/memberships.json`, "memberships");
      } catch (err) {
        if (err instanceof RedmineError && err.kind === "forbidden") {
          throw new ResolveError('このユーザーにはプロジェクトのメンバー一覧を見る権限がありません。担当者はユーザーIDか "me" で指定してください。');
        }
        throw err;
      }
      const out: MemberRef[] = [];
      for (const m of rows) {
        const who = m.user ?? m.group;
        if (!who) continue;
        out.push({ id: who.id, name: who.name, kind: m.user ? "user" : "group", roles: (m.roles ?? []).map((r) => r.name) });
      }
      return out;
    });
  }

  /** Accepts a numeric id, a project identifier (e.g. "pest-ops") or the project's display name. */
  async projectId(input: string | number): Promise<number> {
    if (typeof input === "number") return input;
    const text = input.trim();
    if (/^\d+$/.test(text)) return Number(text);
    const find = (list: ProjectRef[]) =>
      list.find((p) => p.identifier === text) ?? uniqueBy(list, (p) => norm(p.name) === norm(text), "プロジェクト", text);
    let list = await this.projects();
    let hit = find(list);
    if (!hit) {
      this.invalidate("projects");
      list = await this.projects();
      hit = find(list);
    }
    if (!hit) {
      // Archived or otherwise unlisted projects can still be addressed by identifier.
      try {
        const r = await this.client.get<{ project?: ProjectRef }>(`/projects/${encodeURIComponent(text)}.json`);
        if (r?.project?.id) return r.project.id;
      } catch (err) {
        if (!(err instanceof RedmineError && err.kind === "not_found")) throw err;
      }
      throw new ResolveError(
        `プロジェクト「${text}」が見つかりません。使えるプロジェクト: ${list.map((p) => `${p.name} (${p.identifier}, id ${p.id})`).slice(0, 30).join(", ") || "なし"}`,
      );
    }
    return hit.id;
  }

  trackerId(input: string | number): Promise<number> {
    return this.namedId("トラッカー", "trackers", () => this.trackers(), input);
  }

  priorityId(input: string | number): Promise<number> {
    return this.namedId("優先度", "priorities", () => this.priorities(), input);
  }

  statusId(input: string | number): Promise<number> {
    return this.namedId("ステータス", "statuses", () => this.statuses(), input);
  }

  /** For the issue list filter: open / closed / all, or a status name/id. */
  async statusFilter(input: string | number | undefined): Promise<string | number> {
    if (input === undefined) return "open";
    if (typeof input === "string") {
      const t = norm(input);
      if (t === "open" || t === "未完了") return "open";
      if (t === "closed" || t === "完了") return "closed";
      if (t === "all" || t === "*" || t === "すべて" || t === "全て") return "*";
    }
    return this.statusId(input);
  }

  /**
   * Resolves an assignee for create/update: "me", a user/group id, or a member name of the project.
   * null clears the assignee (Redmine expects an empty string).
   */
  async assigneeId(input: string | number | null, projectId: number): Promise<number | ""> {
    if (input === null) return "";
    if (typeof input === "number") return input;
    const text = input.trim();
    if (/^\d+$/.test(text)) return Number(text);
    if (norm(text) === "me" || text === "自分") return (await this.client.ensureAuthenticated()).id;
    const find = (list: MemberRef[]) => uniqueMember(list, text);
    let list = await this.members(projectId);
    let hit = find(list);
    if (!hit) {
      this.invalidate(`members:${projectId}`);
      list = await this.members(projectId);
      hit = find(list);
    }
    if (!hit) {
      throw new ResolveError(
        `担当者「${text}」がこのプロジェクトのメンバーに見つかりません。メンバー: ${list.map((m) => `${m.name} (id ${m.id})`).slice(0, 30).join(", ") || "なし"}`,
      );
    }
    return hit.id;
  }

  /** For the issue list filter: "me" or a numeric user id is passed through; a name needs a project. */
  async assigneeFilter(input: string | number | undefined, projectId: number | undefined): Promise<string | number | undefined> {
    if (input === undefined) return undefined;
    if (typeof input === "number") return input;
    const text = input.trim();
    if (/^\d+$/.test(text)) return Number(text);
    if (norm(text) === "me" || text === "自分") return "me";
    if (projectId === undefined) {
      throw new ResolveError("担当者を名前で絞り込むときは project も指定してください (または assigned_to に \"me\" かユーザーIDを指定)。");
    }
    return this.assigneeId(text, projectId);
  }

  private async namedId(label: string, key: string, load: () => Promise<Named[]>, input: string | number): Promise<number> {
    if (typeof input === "number") return input;
    const text = input.trim();
    if (/^\d+$/.test(text)) return Number(text);
    let list = await load();
    let hit = uniqueBy(list, (x) => norm(x.name) === norm(text), label, text);
    if (!hit) {
      this.invalidate(key);
      list = await load();
      hit = uniqueBy(list, (x) => norm(x.name) === norm(text), label, text);
    }
    if (!hit) {
      throw new ResolveError(`${label}「${text}」が見つかりません。使える${label}: ${list.map((x) => `${x.name} (id ${x.id})`).join(", ") || "なし"}`);
    }
    return hit.id;
  }
}

function norm(s: string): string {
  return s.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function uniqueBy<T extends Named>(list: T[], pred: (x: T) => boolean, label: string, text: string): T | undefined {
  const hits = list.filter(pred);
  if (hits.length > 1) {
    throw new ResolveError(`${label}「${text}」に当てはまるものが複数あります。ID で指定してください: ${hits.map((h) => `${h.name} (id ${h.id})`).join(", ")}`);
  }
  return hits[0];
}

function uniqueMember(list: MemberRef[], text: string): MemberRef | undefined {
  const target = norm(text);
  const squash = (s: string) => norm(s).replace(/ /g, "");
  const exact = list.filter((m) => norm(m.name) === target || squash(m.name) === squash(text));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new ResolveError(`担当者「${text}」に当てはまる人が複数います。ID で指定してください: ${exact.map((m) => `${m.name} (id ${m.id})`).join(", ")}`);
  }
  const partial = list.filter((m) => squash(m.name).includes(squash(text)));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new ResolveError(`担当者「${text}」に当てはまる人が複数います。ID で指定してください: ${partial.map((m) => `${m.name} (id ${m.id})`).join(", ")}`);
  }
  return undefined;
}
