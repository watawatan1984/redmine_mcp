/** Fields that must never be passed back to the model, wherever they appear. */
const SECRET_FIELDS = new Set(["api_key", "apikey", "password", "passwd"]);

export function stripSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripSecrets(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELDS.has(k.toLowerCase())) continue;
      out[k] = stripSecrets(v);
    }
    return out as T;
  }
  return value;
}

type Ref = { id: number; name?: string } | undefined | null;

const ref = (r: Ref) => (r ? (r.name ? { id: r.id, name: r.name } : { id: r.id }) : null);

export interface RawIssue {
  id: number;
  project?: Ref;
  tracker?: Ref;
  status?: (Ref & { is_closed?: boolean }) | null;
  priority?: Ref;
  author?: Ref;
  assigned_to?: Ref;
  parent?: { id: number } | null;
  subject?: string;
  description?: string | null;
  start_date?: string | null;
  due_date?: string | null;
  done_ratio?: number;
  estimated_hours?: number | null;
  is_private?: boolean;
  created_on?: string;
  updated_on?: string;
  closed_on?: string | null;
  custom_fields?: unknown[];
  journals?: RawJournal[];
  [key: string]: unknown;
}

export interface RawJournal {
  id: number;
  user?: Ref;
  notes?: string | null;
  created_on?: string;
  private_notes?: boolean;
  details?: unknown[];
}

/** One line per issue in a list: enough to choose which one to open. */
export function summarizeIssue(issue: RawIssue, issueUrl: (id: number) => string) {
  return {
    id: issue.id,
    subject: issue.subject,
    project: ref(issue.project),
    tracker: issue.tracker?.name ?? null,
    status: issue.status?.name ?? null,
    is_closed: issue.status?.is_closed ?? undefined,
    priority: issue.priority?.name ?? null,
    assigned_to: ref(issue.assigned_to),
    author: ref(issue.author),
    start_date: issue.start_date ?? null,
    due_date: issue.due_date ?? null,
    done_ratio: issue.done_ratio,
    updated_on: issue.updated_on,
    url: issueUrl(issue.id),
  };
}

/** The whole issue, with journals reduced to what a reader needs. */
export function detailIssue(issue: RawIssue, issueUrl: (id: number) => string) {
  const { journals, ...rest } = issue;
  const out: Record<string, unknown> = { ...stripSecrets(rest), url: issueUrl(issue.id) };
  if (journals) {
    out.journals = journals.map((j) => ({
      id: j.id,
      user: ref(j.user),
      created_on: j.created_on,
      notes: j.notes ?? "",
      private_notes: j.private_notes ?? false,
      details: j.details ?? [],
    }));
  }
  return out;
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
