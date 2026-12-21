// Pure checks the Dashboard and site scenarios use. No network, no browser.
import type { Comment } from '../lib/analysis.ts';
import { markerOf, time } from '../lib/analysis.ts';
import { PENDING_MARKER } from '../lib/marks.ts';
import { withoutHtmlComments } from '../lib/html-comments.ts';
import { causeCodes } from '../lib/joblog.ts';
import { briefRecord, labelAddedAt, RESOLUTION_CLASSES, resolutionRecord } from '../lib/resolution.ts';
import type { ResolutionRecord } from '../lib/resolution.ts';
import { namesStoppedRun, STOPPED_RESULT } from './stopped-run.ts';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Throws a failure naming the rule, what it expected and what it observed. */
export function fail(rule: string, expected: string, observed: string): never {
  throw new Error(`${rule}: expected ${expected}; observed ${observed}`);
}

export function check(ok: unknown, rule: string, expected: string, observed: string | (() => string)): void {
  if (!ok) fail(rule, expected, typeof observed === 'function' ? observed() : observed);
}

const PROOF = /([#&?]proof=)[^\s&#"']+/g;

/** Removes session proofs and the given secrets from text that may reach a reason or a log. */
export function redact(text: string, secrets: Iterable<string> = []): string {
  let out = text.replace(PROOF, '$1<redacted>');
  for (const s of secrets) if (s) out = out.split(s).join('<redacted>');
  return out;
}

export interface SessionUrl {
  sessionUrl: string;
  origin: string;
  port: number;
  proof: string;
}

/** Finds the Dashboard's session URL in its output; the proof must be only in the fragment (Proposal R9.26). */
export function parseSessionUrl(output: string): SessionUrl | undefined {
  const m = /http:\/\/127\.0\.0\.1:(\d+)\/\S*/.exec(output);
  if (!m) return undefined;
  const url = new URL(m[0]);
  const proof = new URLSearchParams(url.hash.slice(1)).get('proof');
  if (!proof) return undefined;
  if (url.search.includes(proof) || url.pathname.includes(proof)) return undefined;
  return { sessionUrl: url.toString(), origin: url.origin, port: Number(m[1]), proof };
}

// ---- Quiet sandboxes -----------------------------------------------------------

export const STAGE_LABELS = ['request', 'scope', 'shaped', 'delivered'] as const;
export const NIBFIN_LABELS = [...STAGE_LABELS, 'pause', 'pending'] as const;

export interface IssueState {
  number: number;
  title: string;
  labels: string[];
}

export interface QuietInput {
  /** Running Job containers per sandbox. nibfin-host's own container is none: it has no Job labels. */
  containers: { repo: string; ids: string[] }[];
  /** The jobs nibfin-host runs or holds, as text, or why they could not be read in full. */
  jobs: { list: string[] } | { unread: string };
  /** The work the Worker still has, as text, or why its queue could not be read; undefined when it has none. */
  worker: string | { unread: string } | undefined;
  /** Open Issues per sandbox. */
  issues: { repo: string; issues: IssueState[] }[];
  /** Open pull requests of the execution sandbox. */
  pulls: number[];
  /** Exact titles of this Issue's fixtures. */
  fixtures: string[];
}

/** What could start or be a local agent Job outside the fixtures; empty means quiet. A source that could not be read is a problem, never quiet. */
export function quietProblems(input: QuietInput): string[] {
  const out: string[] = [];
  for (const { repo, ids } of input.containers)
    for (const id of ids) out.push(`Job container ${id.slice(0, 12)} of ${repo} is running`);
  if ('unread' in input.jobs) out.push(`nibfin-host's jobs could not be read: ${input.jobs.unread}`);
  else for (const j of input.jobs.list) out.push(`nibfin-host has the ${j}`);
  if (typeof input.worker === 'string') out.push(input.worker);
  else if (input.worker) out.push(`the Worker's queue could not be read: ${input.worker.unread}`);
  for (const { repo, issues } of input.issues) {
    for (const i of issues) {
      if (input.fixtures.includes(i.title)) continue;
      const staged = i.labels.includes('scope') || i.labels.includes('request');
      const held = i.labels.includes('pause') || i.labels.includes('pending');
      if (staged && !held)
        out.push(
          `${repo}#${i.number} is open with ${i.labels.filter((l) => l === 'scope' || l === 'request').join('+')} and neither pause nor pending`,
        );
    }
  }
  for (const p of input.pulls) out.push(`pull request #${p} is open`);
  return out;
}

// ---- Fixtures ------------------------------------------------------------------

export type FixtureKey = 'A' | 'B' | 'C' | 'D' | 'F' | 'N' | 'P' | 'E';

export interface FixtureSpec {
  key: FixtureKey;
  repo: 'execution' | 'peer';
  labels: string[];
  closed?: boolean;
  blockedBy: FixtureKey[];
}

export const fixtureTitle = (key: FixtureKey) => `[e2e #298] Dashboard fixture ${key}`;

/** The fixtures `ensureFixtures` creates; E is created only by `dashboard-updates`. */
export const FIXTURES: FixtureSpec[] = [
  { key: 'A', repo: 'execution', labels: ['scope', 'pause'], blockedBy: [] },
  { key: 'C', repo: 'execution', labels: ['delivered'], closed: true, blockedBy: [] },
  { key: 'P', repo: 'peer', labels: ['scope', 'pause'], blockedBy: [] },
  { key: 'B', repo: 'execution', labels: ['scope', 'shaped', 'pause'], blockedBy: ['A', 'C', 'P'] },
  { key: 'D', repo: 'execution', labels: ['scope', 'pending'], blockedBy: [] },
  { key: 'F', repo: 'execution', labels: ['scope', 'pause'], blockedBy: ['A'] },
  { key: 'N', repo: 'execution', labels: ['pause'], blockedBy: [] },
];

export const FIXTURE_E: FixtureSpec = { key: 'E', repo: 'execution', labels: ['scope'], blockedBy: [] };

export const ALL_FIXTURE_TITLES = [...FIXTURES, FIXTURE_E].map((f) => fixtureTitle(f.key));

/** Nibfin labels that differ from the spec; other labels are ignored. Empty means it matches. */
export function labelMismatch(spec: FixtureSpec, labels: string[]): string | undefined {
  const have = labels.filter((l) => (NIBFIN_LABELS as readonly string[]).includes(l)).sort();
  const want = [...spec.labels].sort();
  return have.join(',') === want.join(',')
    ? undefined
    : `has Nibfin labels [${have.join(', ')}], expected [${want.join(', ')}]`;
}

/** Fixture F's spec, which the pause/resume step restores afterwards. */
export const FIXTURE_F = FIXTURES.find((f) => f.key === 'F') as FixtureSpec;

/** The label writes that make a fixture's Nibfin labels match its spec; other labels are never touched. */
export function fixtureLabelRestore(spec: FixtureSpec, labels: string[]): { add: string[]; remove: string[] } {
  return {
    add: spec.labels.filter((l) => !labels.includes(l)),
    remove: labels.filter((l) => (NIBFIN_LABELS as readonly string[]).includes(l) && !spec.labels.includes(l)),
  };
}

/** What a restore that succeeded did to a fixture's labels, for the scenario's note or failure. */
export function fixtureRestoreNote(spec: FixtureSpec, rewrote: boolean): string {
  const labels = `[${[...spec.labels].sort().join(', ')}]`;
  return `fixture ${spec.key}'s labels ${rewrote ? 'were restored to' : 'already matched'} ${labels}`;
}

/**
 * Why restoring a fixture's labels after the pause/resume step failed, or `undefined` when there
 * was no error and the read-back matches the spec. `before`/`after` are `undefined` when unread.
 */
export function fixtureRestoreProblem(
  spec: FixtureSpec,
  where: { repo: string; number: number },
  before: string[] | undefined,
  after: string[] | undefined,
  error?: unknown,
): string | undefined {
  if (error === undefined && after && !labelMismatch(spec, after)) return undefined;
  const shown = (labels: string[] | undefined) => (labels ? `[${labels.join(', ')}]` : 'unread');
  const cause = error === undefined ? '' : `; ${error instanceof Error ? error.message : String(error)}`;
  return `restoring fixture ${spec.key} (${where.repo}#${where.number}) to [${[...spec.labels].sort().join(', ')}] after the pause/resume step: labels before ${shown(before)}, after ${shown(after)}${cause}`;
}

/** Stage of an open Issue by labels only (Proposal R9.2). */
export function stageOf(labels: string[]): 'Shape' | 'Deliver' | 'Done' | undefined {
  if (labels.includes('delivered')) return 'Done';
  if (labels.includes('scope') && labels.includes('shaped')) return 'Deliver';
  if (labels.includes('scope')) return 'Shape';
  return undefined;
}

// ---- Command schema -------------------------------------------------------------

export interface SchemaInput {
  name: string;
  required: boolean;
  values: string[];
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Reads the inputs with a non-empty `param` per command from a `/api/commands`
 * response. Tolerates a top-level array or an object holding one.
 */
export function commandInputs(json: unknown): Map<string, SchemaInput[]> {
  const list = Array.isArray(json)
    ? json
    : ((Object.values((json ?? {}) as Record<string, unknown>).find((v) => Array.isArray(v)) as
        unknown[] | undefined) ?? []);
  const out = new Map<string, SchemaInput[]>();
  for (const raw of list) {
    const c = raw as Record<string, unknown>;
    const name = String(c.name ?? c.path ?? c.command ?? '').trim();
    if (!name) continue;
    const inputs: SchemaInput[] = [];
    for (const f of [...asArray(c.flags), ...asArray(c.args), ...asArray(c.arguments), ...asArray(c.positionals)]) {
      const i = f as Record<string, unknown>;
      if (typeof i.param !== 'string' || i.param === '') continue;
      const values = asArray(i.values ?? i.enum ?? i.choices ?? i.allowed).map(String);
      inputs.push({ name: String(i.name ?? i.param), required: i.required === true, values });
    }
    out.set(name.replace(/^gh\s+nibfin\s+/, ''), inputs);
  }
  return out;
}

/** One HTTP response from the Dashboard API. */
export interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

/** The session value from the proof exchange's response: a JSON field or a header. */
export function sessionFrom(reply: Reply): string | undefined {
  const header = reply.headers['x-nibfin-session'];
  if (typeof header === 'string' && header) return header;
  try {
    const j = JSON.parse(reply.body) as Record<string, unknown>;
    for (const [k, v] of Object.entries(j)) if (/session|token/i.test(k) && typeof v === 'string' && v) return v;
  } catch {
    // not JSON
  }
  return undefined;
}

/**
 * The command inputs from a `GET /api/commands` reply (Proposal R9.13, R5.23). Fails on a
 * status that is not 2xx, a body that is not JSON, or a response with no commands.
 */
export function commandSchemaFrom(reply: { status: number; body: string }): Map<string, SchemaInput[]> {
  const expected = 'GET /api/commands to return the command schema';
  if (reply.status < 200 || reply.status >= 300)
    fail('R9.13 (R5.23)', expected, `HTTP ${reply.status}: ${reply.body.slice(0, 200)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch (error) {
    fail('R9.13 (R5.23)', expected, `a body that is not JSON (${(error as Error).message})`);
  }
  const schema = commandInputs(parsed);
  if (!schema.size) fail('R9.13 (R5.23)', expected, 'no commands in the response');
  return schema;
}

export const normalizeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface FormField {
  role: string;
  name: string;
  required?: boolean;
  options?: string[];
}

/** A visible required mark in a field's accessible name, such as "provider <provider> (required)". */
export const REQUIRED_MARK = /\(\s*required\s*\)/i;

export const hasRequiredMark = (name: string) => REQUIRED_MARK.test(name);

/** The name with its required mark removed, so the mark plays no part in matching names. */
export const withoutRequiredMark = (name: string) => name.replace(REQUIRED_MARK, ' ').trim();

/**
 * Differences between a dialog's fields and the command's schema inputs (Proposal R9.13).
 * A field counts as marked required when its element has `required` or `aria-required`,
 * or when its name shows a required mark such as "(required)". Fields are matched to
 * inputs by name without that mark; messages name the field as the dialog shows it.
 */
export function fieldProblems(command: string, inputs: SchemaInput[], fields: FormField[]): string[] {
  const out: string[] = [];
  const matches = (input: SchemaInput, f: FormField) => {
    const a = normalizeName(input.name);
    const b = normalizeName(withoutRequiredMark(f.name));
    return a !== '' && b !== '' && (a === b || b.includes(a) || a.includes(b));
  };
  for (const input of inputs) {
    const f = fields.find((x) => matches(input, x));
    if (!f) {
      out.push(`${command}: no field for input ${input.name}`);
      continue;
    }
    const required = hasRequiredMark(f.name) ? true : f.required;
    if (input.required && required === false) out.push(`${command}: field ${f.name} is not marked required`);
    if (!input.required && required === true)
      out.push(`${command}: field ${f.name} is marked required, the schema says optional`);
    if (input.values.length && !f.options)
      out.push(`${command}: field ${f.name} offers no choice of ${input.values.join(', ')}`);
    if (input.values.length && f.options) {
      const opts = f.options.map(normalizeName);
      for (const v of input.values)
        if (!opts.some((o) => o.includes(normalizeName(v))))
          out.push(`${command}: field ${f.name} does not offer ${v}`);
    }
  }
  for (const f of fields)
    if (!inputs.some((i) => matches(i, f))) out.push(`${command}: field ${f.name} is not in the parameter schema`);
  return out;
}

const FIELD_ROLES = ['textbox', 'combobox', 'checkbox', 'spinbutton', 'switch', 'radiogroup', 'listbox', 'searchbox'];

/**
 * Form fields from a Playwright aria snapshot (`- textbox "Repository"`), with the
 * `option` and `radio` lines nested under a field as its options. The required flag
 * is not in a snapshot; the caller reads it from the element.
 */
export function fieldsFromAriaSnapshot(snapshot: string): FormField[] {
  const out: FormField[] = [];
  let current: { field: FormField; indent: number } | undefined;
  for (const line of snapshot.split('\n')) {
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    const m = /^\s*-\s+([a-z]+)(?:\s+"([^"]*)")?/.exec(line);
    if (!m) continue;
    const role = m[1] as string;
    if (current && indent > current.indent && (role === 'option' || role === 'radio') && m[2] !== undefined) {
      (current.field.options ??= []).push(m[2]);
      continue;
    }
    if (current && indent <= current.indent) current = undefined;
    if (!FIELD_ROLES.includes(role) || m[2] === undefined) continue;
    const field: FormField = { role, name: m[2] };
    out.push(field);
    current = { field, indent };
  }
  return out;
}

// ---- Buttons --------------------------------------------------------------------

/**
 * The accessible names of the `button` lines in a `Locator.ariaSnapshot()`, in order.
 * Trailing `[attr]` parts are ignored; a button line without a name reads `(unnamed)`.
 */
export function buttonNamesFromAriaSnapshot(snapshot: string): string[] {
  return buttonsFromAriaSnapshot(snapshot).map((b) => b.name);
}

/** A button read from an aria snapshot: its accessible name and whether the snapshot marks it disabled. */
export interface SnapshotButton {
  name: string;
  disabled: boolean;
}

/**
 * The `button` lines in a `Locator.ariaSnapshot()`, in order, each with its accessible name
 * (`(unnamed)` when it has none) and whether its trailing `[attr]` parts include `disabled`.
 */
export function buttonsFromAriaSnapshot(snapshot: string): SnapshotButton[] {
  const out: SnapshotButton[] = [];
  for (const line of snapshot.split('\n')) {
    const m = /^\s*-\s+([a-z]+)(?:\s+"([^"]*)")?((?:\s*\[[^\]]*\])*)/.exec(line);
    if (m?.[1] !== 'button') continue;
    const attrs = [...(m[3] ?? '').matchAll(/\[([^\]=]*)/g)].map((a) => (a[1] ?? '').trim());
    out.push({ name: m[2] ?? '(unnamed)', disabled: attrs.includes('disabled') });
  }
  return out;
}

const SHOWN_MAX = 15;
const SHOWN_NAME_MAX = 40;

/**
 * The failure when no button matching `name` appears in `where`: the fixed
 * `<rule>: expected a <name> button in <where>; observed none` prefix, then the buttons
 * shown (whitespace-collapsed, each trimmed to `nameMax` (default 40) characters, at most 15), "no buttons
 * shown" for an empty list, or "the buttons shown could not be read" when `shown` is undefined.
 * With `view` (a repo-view lookup), the repository the view shows as open and whether it is
 * marked as not using Nibfin come before the buttons, so a view still on another repository
 * can be told apart from one that misreads the requested repository.
 */
export function missingButtonMessage(
  rule: string,
  name: RegExp,
  where: string,
  shown: string[] | undefined,
  view?: RepoViewState,
): string {
  const state = view ? `${repoViewState(view)}; ` : '';
  return `${rule}: expected a ${name} button in ${where}; observed none; ${state}${shownButtons(shown)}`;
}

/** What the repo view showed when one of its buttons was missing. */
export interface RepoViewState {
  /** The repository the view shows as open, as shown; undefined when none could be read. */
  open?: string;
  /** The view's phrase marking that repository as not using Nibfin, as shown. */
  notInNibfin?: string;
}

/** The repository the repo view shows as open, as a failure states it. */
function openRepoState(open: string | undefined): string {
  return open === undefined ? 'no open repository could be read' : `the view shows ${open} as the open repository`;
}

function repoViewState(view: RepoViewState): string {
  const open = openRepoState(view.open);
  const marker =
    view.notInNibfin === undefined
      ? ', with no not-using-Nibfin marker'
      : `, marked as not using Nibfin ("${view.notInNibfin}")`;
  return open + marker;
}

/**
 * The repository a collapsed repo picker names as open: `Repository` (capitalised, so the
 * "Repositories using Nibfin" heading and lowercase help text do not match), optional
 * whitespace, then `[HOST/]OWNER/REPO`. The Dashboard renders the label and the name as two
 * adjacent spans, so the page text may have no space between them. Returns the name as shown.
 */
export function openRepoFromText(text: string): string | undefined {
  return /\bRepository\s*((?:[\w.-]+\/)?[\w.-]+\/[\w.-]+)/.exec(text)?.[1];
}

/** Whether a shown repository name is `requested`, ignoring case and an optional `HOST/` prefix. */
export function sameRepo(shown: string, requested: string): boolean {
  const s = shown.toLowerCase();
  const r = requested.toLowerCase();
  if (s === r) return true;
  return s.endsWith(`/${r}`) && /^[\w.-]+\/$/.test(s.slice(0, s.length - r.length));
}

const NOT_IN_NIBFIN = /\b(not in Nibfin|does not use Nibfin|no Nibfin workflows)\b/i;

/** The first phrase in `texts` marking a repository as not using Nibfin, quoted as shown. */
export function notInNibfinMarker(texts: string[]): string | undefined {
  for (const t of texts) {
    const m = NOT_IN_NIBFIN.exec(t.replace(/\s+/g, ' '));
    if (m) return m[1];
  }
  return undefined;
}

/** Names quoted for a reason: whitespace-collapsed, each trimmed to 40 characters, at most 15, then "… and N more". */
export function quotedNames(names: string[], nameMax = SHOWN_NAME_MAX): string {
  const trim = (s: string) => {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > nameMax ? `${t.slice(0, nameMax - 1)}…` : t;
  };
  const listed = names
    .slice(0, SHOWN_MAX)
    .map((s) => `"${trim(s)}"`)
    .join(', ');
  const more = names.length > SHOWN_MAX ? ` … and ${names.length - SHOWN_MAX} more` : '';
  return `${listed}${more}`;
}

// ---- Pause/resume below triage (Proposal R9.19, R9.20) --------------------------

/**
 * Page wording for a view that is still loading or that reports an error. "Failed" counts only
 * as a phrase that reports a failure ("Refresh failed: CODE", "failed to read"), never as a bare
 * word, because the dependency graph's run legend (Succeeded, Failed, Skipped or cancelled,
 * Running) shows it as a label. "Reading" counts only as a section's loading label that ends in
 * an ellipsis, such as "Reading open Issues…".
 */
const STATUS_WORDING =
  /\b(?:no data yet|loading|refreshing|error|cannot|could not|unable|not found)\b|\bfailed(?=\s*:|\s+to\b)|\breading\b[^…]{0,60}?(?:…|\.\.\.)/gi;
const SNIPPET_MAX = 80;

/**
 * Up to `max` short excerpts (whitespace collapsed, about 80 characters each) of `text` around
 * wording for loading or an error, in page order, without overlapping repeats.
 */
export function statusSnippets(text: string, max = 3): string[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  const out: string[] = [];
  let covered = -1;
  for (const m of flat.matchAll(STATUS_WORDING)) {
    if (out.length >= max) break;
    const at = m.index ?? 0;
    if (at < covered) continue;
    const start = Math.max(0, at - 20);
    const end = Math.min(flat.length, start + SNIPPET_MAX);
    out.push(flat.slice(start, end).trim());
    covered = end;
  }
  return out;
}

/**
 * The loading or error text a view shows: first the texts of its `role=status` and `role=alert`
 * elements (`roles`), then the {@link statusSnippets} of its page text, each whitespace collapsed
 * and trimmed to about 80 characters, without repeats (a snippet inside an earlier text, or
 * holding one, is left out), at most `max`. Undefined when neither could be read.
 */
export function viewStatus(roles: string[] | undefined, text: string | undefined, max = 3): string[] | undefined {
  if (roles === undefined && text === undefined) return undefined;
  const out: string[] = [];
  const clip = (t: string) => {
    const flat = t.replace(/\s+/g, ' ').trim();
    return flat.length > SNIPPET_MAX ? `${flat.slice(0, SNIPPET_MAX - 1)}…` : flat;
  };
  const key = (t: string) => t.replace(/…$/, '').toLowerCase();
  for (const t of [...(roles ?? []).map(clip), ...(text === undefined ? [] : statusSnippets(text, max))]) {
    if (out.length >= max) break;
    const k = key(t);
    if (!k || out.some((o) => key(o).includes(k) || k.includes(key(o)))) continue;
    out.push(t);
  }
  return out;
}

/**
 * What the repo view showed when the expected Issues were not found (see `readRepoShown`):
 * how many distinct Issue links of the repository it showed and the short texts of up to three
 * of them, its visible section headings, the names of the collapsed disclosures it still showed
 * and the texts of its `role=status` and `role=alert` elements; `elements` is how many list items,
 * articles or rows own an Issue link of any repository, when the read counted them.
 */
export interface RepoShown {
  links: number;
  linkTexts: string[];
  headings: string[];
  collapsed: string[];
  status: string[];
  elements?: number;
}

/** A {@link RepoShown} as a failure states it, with how many Issue groups the read opened. */
function repoShownState(repo: string, shown: RepoShown | undefined, groupsOpened: number): string {
  const opened = `opened ${groupsOpened} Issue group(s)`;
  if (shown === undefined) return `the view's Issue links, sections and disclosures could not be read; ${opened}`;
  const links = shown.links
    ? `the view shows ${shown.links} Issue link(s) of ${repo}${shown.linkTexts.length ? ` (${quotedNames(shown.linkTexts)})` : ''}`
    : `the view shows no Issue links of ${repo}`;
  const sections = shown.headings.length ? `sections: ${quotedNames(shown.headings)}` : 'no section headings';
  const collapsed = shown.collapsed.length ? `collapsed: ${quotedNames(shown.collapsed)}` : 'no collapsed disclosures';
  return `${links}; ${sections}; ${collapsed}; ${opened}`;
}

/** How the repo-view read opened an Issue's element (see `openIssue`). */
export interface RepoIssueOpening {
  /** Whether the element was drawn when `openIssue` returned. */
  drawn: boolean;
  /** Whether the element was a collapsed compact row. */
  collapsed: boolean;
  /** Whether opening that row was tried and worked. */
  opened: RowOpening;
  /** How many collapsed Issue groups were clicked open. */
  groupsOpened: number;
}

/** The outcome of the repo view's read of one Issue's element (see {@link repoIssueRead}). */
export type RepoIssueResult = { found: true; note?: string } | { found: false; expected: string; detail: string };

/**
 * Judges the repo view's read of one Issue's own element (Proposal R9.2): `found` says whether the
 * element was present after a wait of up to `waitMs` that opened collapsed Issue groups and the
 * element's collapsed row. When found, the note names what had to be opened (none when nothing was).
 * When missing, the detail names what the view showed instead (R1.14): the open repository, whether
 * the Issue's graph node is drawn and its text (`node` undefined: unreadable), how many Issue elements
 * the view holds, the groups and row opened, and the view's links, sections, collapsed disclosures and
 * status or alert texts (`shown` undefined: unreadable). When none of these reads worked, it says the
 * view could not be read, with the opening facts only.
 */
export function repoIssueRead(x: {
  repo: string;
  issue: { number: number; title: string };
  opening: RepoIssueOpening;
  found: boolean;
  waitMs: number;
  open?: string;
  node?: { drawn: boolean; text: string };
  shown?: RepoShown;
}): RepoIssueResult {
  const { opening } = x;
  const row =
    opening.opened === 'opened'
      ? 'opened its collapsed row'
      : opening.opened === 'click failed'
        ? 'its collapsed row did not open (click failed)'
        : undefined;
  if (x.found) {
    const parts = [
      ...(opening.groupsOpened ? [`opened ${opening.groupsOpened} Issue group(s)`] : []),
      ...(row ? [row] : []),
    ];
    return parts.length
      ? { found: true, note: `R9.2 repo view: #${x.issue.number} (${x.issue.title}): ${parts.join('; ')}` }
      : { found: true };
  }
  const expected = `${x.repo}#${x.issue.number} (${x.issue.title}) in the repo view`;
  const rowState = row ?? (opening.drawn ? 'its element was not a collapsed row' : 'no element to open a row in');
  const head = `not listed within ${x.waitMs / 1000} s`;
  if (x.open === undefined && x.node === undefined && x.shown === undefined)
    return {
      found: false,
      expected,
      detail: `${head}; the repo view could not be read; opened ${opening.groupsOpened} Issue group(s); ${rowState}`,
    };
  const node =
    x.node === undefined
      ? `its graph node (#${x.issue.number} or its title) could not be read`
      : x.node.drawn
        ? `its graph node is drawn: ${quote(x.node.text)}`
        : `no graph node with #${x.issue.number} or its title is drawn`;
  const elements =
    x.shown?.elements === undefined
      ? 'the number of Issue elements could not be read'
      : `the view holds ${x.shown.elements} Issue element(s)`;
  const status = x.shown === undefined
    ? undefined
    : x.shown.status.length
      ? `status: ${quotedNames(x.shown.status)}`
      : 'no status or alert text';
  const detail = [
    head,
    openRepoState(x.open),
    node,
    elements,
    repoShownState(x.repo, x.shown, opening.groupsOpened),
    rowState,
    ...(status ? [status] : []),
  ].join('; ');
  return { found: false, expected, detail };
}

/** What the below-triage check expected: the repository and its open Issues' titles. */
export interface ExpectedIssues {
  repo: string;
  titles: string[];
}

/**
 * The R9.20 failure when none of the repository's open Issues was drawn in the repo view:
 * the titles expected, the wait, the repository the view shows as open and its
 * not-using-Nibfin marker, given `seen` what the view showed instead (see {@link RepoShown})
 * and how many collapsed Issue groups were opened, and any loading or error text.
 */
export function issuesNotDrawnMessage(
  expected: ExpectedIssues,
  waitMs: number,
  view: RepoViewState,
  status: string[] | undefined,
  seen?: { shown: RepoShown | undefined; groupsOpened: number },
): string {
  const text =
    status === undefined
      ? 'the page text could not be read'
      : status.length
        ? `loading or error text: ${status.map((t) => JSON.stringify(t)).join(', ')}`
        : 'no loading or error text';
  return `R9.20: expected the repo view of ${expected.repo} to draw its open Issues (${quotedNames(expected.titles)}) with pause or resume controls; observed none drawn within ${waitMs / 1000} s; ${repoViewState(view)}; ${seen ? `${repoShownState(expected.repo, seen.shown, seen.groupsOpened)}; ` : ''}${text}`;
}

/** One drawn Issue element read for its buttons; `buttons` is undefined when they could not be read. */
export interface IssueRead {
  title: string;
  buttons: SnapshotButton[] | undefined;
}

/** A drawn Issue's buttons as a failure states them: name and disabled or enabled, at most 15. */
function buttonStates(buttons: SnapshotButton[] | undefined): string {
  if (buttons === undefined) return 'buttons could not be read';
  if (!buttons.length) return 'no buttons';
  const listed = buttons
    .slice(0, SHOWN_MAX)
    .map((b) => `${quotedNames([b.name])} (${b.disabled ? 'disabled' : 'enabled'})`)
    .join(', ');
  const more = buttons.length > SHOWN_MAX ? ` … and ${buttons.length - SHOWN_MAX} more` : '';
  return `buttons ${listed}${more}`;
}

/**
 * The R9.20 failure when Issue elements were drawn but none had a pause or resume control:
 * how many of the expected Issues were drawn, each element read with its title and its
 * buttons (name and disabled or enabled), how many drawn elements were left unread and, given
 * `rowsOpened`, how many collapsed Issue rows were opened to show their full items.
 */
export function noToggleMessage(
  expected: ExpectedIssues,
  drawn: number,
  reads: IssueRead[],
  unread: number,
  rowsOpened?: number,
): string {
  const each = reads.map((r) => `${quotedNames([r.title])}: ${buttonStates(r.buttons)}`);
  return `R9.20: expected the repo view of ${expected.repo} to draw its open Issues with pause or resume controls; observed ${drawn} of ${expected.titles.length} Issues drawn, none with a pause or resume control; ${each.join('; ')}; ${unread} drawn element(s) left unread${rowsOpened === undefined ? '' : `; opened ${rowsOpened} Issue row(s)`}`;
}

/** The buttons a scope showed, as a missing-button reason states them. */
export function shownButtons(shown: string[] | undefined): string {
  if (shown === undefined) return 'the buttons shown could not be read';
  if (!shown.length) return 'no buttons shown';
  return `buttons shown: ${quotedNames(shown)}`;
}

// ---- Login relay ----------------------------------------------------------------

/**
 * The control that starts or continues a Dashboard login (Proposal R6.16). Anchored at
 * the start of the name and ending on a word boundary, so "Close", "Cancel",
 * "Cancel login" and "Restart" never match. A start such as "Preview" leads to the
 * dialog's preview, which the {@link CONFIRM} step then confirms (Proposal R9.21).
 */
export const LOGIN_START = /^(start|log ?in|continue|next|preview|confirm)\b/i;

/**
 * A dialog's confirm control after its preview (Proposal R9.21), such as "Apply".
 * Anchored at the start of the name and ending on a word boundary.
 */
export const CONFIRM = /^(confirm|apply|run|yes|proceed)\b/i;

/** Dialog text that reports an existing login; it needs the word "already", so "not logged in" does not match. */
export const ALREADY_LOGGED_IN = /\balready\s+(logged|signed)\s+in\b|\balready\s+authenticated\b/i;

/**
 * What the login dialog's provider step did: set to claude, claude already selected so
 * nothing was clicked, no provider field, or the error setting it raised.
 */
export type ProviderStep =
  | { kind: 'set' }
  | { kind: 'already' }
  | { kind: 'absent' }
  | { kind: 'failed'; error: string };

/**
 * What the login dialog's start step did: the control it clicked, no click because the
 * dialog already showed a URL or a code field, or no start control within the wait
 * together with the buttons shown (undefined when they could not be read).
 */
export type StartStep =
  | { kind: 'clicked'; name: string }
  | { kind: 'not-needed'; why: 'url' | 'code field' }
  | { kind: 'none'; waitedMs: number; shown: string[] | undefined };

/**
 * What the login dialog's confirm step did: the {@link CONFIRM} control it clicked; no
 * click because there was no start click, the start control itself confirmed, or the
 * dialog already showed a URL or a code field; or no confirm control within the wait
 * together with the buttons shown (undefined when they could not be read).
 */
export type ConfirmStep =
  | { kind: 'clicked'; name: string }
  | { kind: 'not-needed'; why: 'no start click' | 'start confirmed' | 'url' | 'code field' }
  | { kind: 'none'; waitedMs: number; shown: string[] | undefined };

const CONFIRM_NOT_NEEDED: Record<Extract<ConfirmStep, { kind: 'not-needed' }>['why'], string> = {
  'no start click': 'no start control was clicked',
  'start confirmed': 'the start control confirmed',
  url: 'the dialog showed a URL',
  'code field': 'the dialog showed a code field',
};

const LOGGED_IN_LINE_MAX = 120;
const DIALOG_TEXT_TAIL = 300;

export const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/**
 * The observed part of the R6.16 failure when the login dialog relayed no https URL:
 * how long it waited, the provider, start and confirm steps' outcomes, the line reporting an
 * existing login if the text has one, the dialog's buttons and fields (undefined when
 * they could not be read) and the end of its text. It does not redact; the scenario's
 * failure handling redacts every reason.
 */
export function noRelayedUrlObserved(o: {
  provider: ProviderStep;
  start: StartStep;
  confirm: ConfirmStep;
  waitedMs: number;
  buttons: string[] | undefined;
  fields: FormField[] | undefined;
  text: string;
}): string {
  const parts = [`no https URL after ${seconds(o.waitedMs)}`];
  const p = o.provider;
  parts.push(
    `provider: ${
      p.kind === 'set'
        ? 'set to claude'
        : p.kind === 'already'
          ? 'claude already selected'
          : p.kind === 'absent'
            ? 'no provider field'
            : `could not be set: ${p.error}`
    }`,
  );
  const s = o.start;
  parts.push(
    `start: ${
      s.kind === 'clicked'
        ? `clicked "${s.name}"`
        : s.kind === 'not-needed'
          ? `not needed (the dialog showed ${s.why === 'url' ? 'a URL' : 'a code field'})`
          : `no ${LOGIN_START} control appeared within ${seconds(s.waitedMs)}; ${shownButtons(s.shown)}`
    }`,
  );
  const c = o.confirm;
  parts.push(
    `confirm: ${
      c.kind === 'clicked'
        ? `clicked "${c.name}"`
        : c.kind === 'not-needed'
          ? `not needed (${CONFIRM_NOT_NEEDED[c.why]})`
          : `no ${CONFIRM} control appeared within ${seconds(c.waitedMs)}; ${shownButtons(c.shown)}`
    }`,
  );
  const line = o.text.split('\n').find((l) => ALREADY_LOGGED_IN.test(l));
  if (line !== undefined) {
    const t = line.replace(/\s+/g, ' ').trim();
    const quoted = t.length > LOGGED_IN_LINE_MAX ? `${t.slice(0, LOGGED_IN_LINE_MAX - 1)}…` : t;
    parts.push(`the dialog reports an existing login: "${quoted}"`);
  }
  const listed = <T>(xs: T[] | undefined, show: (x: T[]) => string) =>
    xs === undefined ? 'could not be read' : xs.length ? show(xs) : 'none';
  parts.push(`dialog buttons: ${listed(o.buttons, quotedNames)}`);
  parts.push(`dialog fields: ${listed(o.fields, (fs) => fs.map((f) => `${f.role} "${f.name}"`).join(', '))}`);
  parts.push(`dialog text ends: "${o.text.replace(/\s+/g, ' ').trim().slice(-DIALOG_TEXT_TAIL)}"`);
  return parts.join('; ');
}

// ---- Live data ------------------------------------------------------------------

export const TOKEN_PATTERN = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/;
// Keys that would hold the name of a station or of the machine it runs on.
const HOST_KEY = /^(station|station_name|stationname|host|hostname|host_name|machine|machine_name|computer|computer_name|computername)$/i;

/** Walks every value of a JSON document. */
function walk(
  v: unknown,
  visit: (key: string, value: unknown, parentKey: string) => void,
  key = '',
  parentKey = '',
): void {
  visit(key, v, parentKey);
  if (Array.isArray(v)) v.forEach((x) => walk(x, visit, `${key}[]`, parentKey));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, visit, k, key);
}

/**
 * The values of one Live message that say what is being worked on, by the object that holds them: the
 * title of any Issue (an object with a numeric `number` or `issue`), and the Repository (`OWNER/REPO`)
 * and stage of each `runners.jobs` entry. The Live page is meant to show them (Proposal R9.11), so a
 * Runner name that is part of one is no leak.
 */
function liveWork(message: unknown): Map<object, Set<string>> {
  const out = new Map<object, Set<string>>();
  const leave = (o: object, key: string) => out.set(o, (out.get(o) ?? new Set()).add(key));
  walk(message, (key, value, parentKey) => {
    if (!value || typeof value !== 'object') return;
    const o = value as Record<string, unknown>;
    if ((typeof o.number === 'number' || typeof o.issue === 'number') && typeof o.title === 'string') leave(o, 'title');
    if (key !== 'jobs' || parentKey !== 'runners' || !Array.isArray(value)) return;
    for (const job of value as unknown[]) {
      if (!job || typeof job !== 'object') continue;
      const { repo, stage } = job as Record<string, unknown>;
      if (typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo)) leave(job, 'repo');
      if (typeof stage === 'string') leave(job, 'stage');
    }
  });
  return out;
}

/** The Issue titles and job Repositories of one Live message that `liveLeaks` does not search. */
export function liveWorkNames(message: unknown): string[] {
  return [...liveWork(message)].flatMap(([o, keys]) =>
    [...keys].filter((k) => k !== 'stage').map((k) => (o as Record<string, string>)[k] as string),
  );
}

/** Runner, station and host names in one Live message (Proposal R9.11); messages are parsed JSON. */
export function liveLeaks(message: unknown, runnerNames: string[]): string[] {
  const out: string[] = [];
  const work = liveWork(message);
  const text =
    JSON.stringify(message, function (this: object, key: string, value: unknown) {
      return work.get(this)?.has(key) ? '' : value;
    }) ?? '';
  for (const n of runnerNames) if (n && text.includes(n)) out.push(`Runner name ${n} appears`);
  walk(message, (key, value, parentKey) => {
    const filled =
      typeof value === 'string'
        ? value.trim() !== ''
        : value !== null && value !== undefined && typeof value !== 'object';
    if (HOST_KEY.test(key) && filled) out.push(`key ${key} has a value`);
    if (/^runners?(\[\])?$/i.test(parentKey) && /^(name|runner_name|runnerName)$/.test(key) && filled)
      out.push(`a runner entry has ${key}`);
  });
  return out;
}

export function messageKind(m: unknown): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  const k = o.type ?? o.event ?? o.kind;
  return typeof k === 'string' ? k : undefined;
}

/**
 * Open Issue numbers per repository name in a snapshot. Repositories come only from the snapshot's `repos`
 * entries (the same source as `snapshotRepos`), and each repository's numbers come only from its entry's own
 * `issues` array: entries with no `state` or state `open` count. Objects nested in an Issue, such as
 * cross-repository `blockedBy` entries or `runs`, never bind a repository and never add numbers. When several
 * entries name the same repository, the first one wins; repositories with no entry are absent from the map.
 */
export function snapshotOpenIssues(snapshot: unknown, repos: string[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const { id, entry } of snapshotRepoEntries(snapshot)) {
    const repo = REPO_ID.exec(id)?.[1];
    if (!repo || !repos.includes(repo) || out.has(repo)) continue;
    const nums = new Set<number>();
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      for (const [key, list] of Object.entries(entry)) {
        if (!/^issues$/i.test(key) || !Array.isArray(list)) continue;
        for (const i of list) {
          const o = i as Record<string, unknown>;
          if (typeof o?.number !== 'number') continue;
          if (String(o.state ?? 'open').toLowerCase() === 'open') nums.add(o.number);
        }
      }
    }
    out.set(
      repo,
      [...nums].sort((a, b) => a - b),
    );
  }
  return out;
}

/** A repository id of the form `REPO`, `OWNER/REPO` or `HOST/OWNER/REPO`; group 1 is the repository name. */
const REPO_ID = /^(?:[\w.-]+\/)*([\w.-]+)$/;

/**
 * Each entry under a `repos` key in a snapshot, with its id: for an array, the entry's first string among
 * `repo`, `repository`, `full_name`, `nameWithOwner` and `name`; for an object keyed by repository id, the key.
 */
function snapshotRepoEntries(snapshot: unknown): { id: string; entry: unknown }[] {
  const entries: { id: string; entry: unknown }[] = [];
  walk(snapshot, (key, value) => {
    if (!/^repos$/i.test(key)) return;
    if (Array.isArray(value)) {
      for (const r of value) {
        const o = r as Record<string, unknown>;
        const id = [o?.repo, o?.repository, o?.full_name, o?.nameWithOwner, o?.name].find(
          (x) => typeof x === 'string',
        ) as string | undefined;
        if (id !== undefined) entries.push({ id, entry: r });
      }
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) entries.push({ id: k, entry: v });
    }
  });
  return entries;
}

/**
 * Repository names a snapshot covers: the last path segment of each `repos` entry id or `repos` object key,
 * for ids of the form `REPO`, `OWNER/REPO` or `HOST/OWNER/REPO`. Empty ids, ids with whitespace and ids
 * ending in `/` are ignored.
 */
export function snapshotRepos(snapshot: unknown, candidates: RegExp = REPO_ID): string[] {
  const names = new Set<string>();
  for (const { id } of snapshotRepoEntries(snapshot)) {
    const m = candidates.exec(id);
    if (m?.[1]) names.add(m[1]);
  }
  return [...names].sort();
}

// ---- Dates and times ------------------------------------------------------------

const MONTH = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/;
const CLOCK = /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\s*(AM|PM)?\b/i;

/** Date and time texts on a page: texts with a clock time or an English month. */
export function dateTexts(texts: string[]): string[] {
  return texts
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter((t) => t && t.length < 80 && (CLOCK.test(t) || MONTH.test(t)));
}

/** Seconds after midnight of the first clock time in a text; a clock without seconds counts as :00. */
export function clockSeconds(text: string): number | undefined {
  const m = CLOCK.exec(text);
  if (!m) return undefined;
  let h = Number(m[1]);
  const ampm = m[4]?.toUpperCase();
  if (ampm === 'PM' && h < 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  return h * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

/** Minutes after midnight of the first clock time in a text. */
export function clockMinutes(text: string): number | undefined {
  const s = clockSeconds(text);
  return s === undefined ? undefined : Math.floor(s / 60);
}

/** Seconds after midnight of every clock time in a text, in order. */
export function clockValues(text: string): number[] {
  return [...text.matchAll(new RegExp(CLOCK.source, 'gi'))].map((m) => clockSeconds(m[0]) as number);
}

/** Signed difference `to - from` in seconds, taken the short way round the 24 h clock (−12 h to +12 h). */
function clockDiff(from: number, to: number): number {
  const d = (((to - from) % 86_400) + 86_400) % 86_400;
  return d > 43_200 ? d - 86_400 : d;
}

/**
 * How far apart, in seconds, the clock values of two pages may be when each page reads its data
 * from its own Dashboard server: the servers start one after another and each reads on its own,
 * so the same time can show a second or, for texts without seconds, a minute apart.
 */
export const READ_SKEW_SECONDS = 120;

const FULL_MONTH = 'January|February|March|April|June|July|August|September|October|November|December';
const SHORT_MONTH = 'Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec';
const FULL_DAY = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const SHORT_DAY = 'Mon|Tues|Tue|Wed|Thurs|Thu|Fri|Sat|Sun';
const FORMAT_WORD = new RegExp(
  `\\b(?:(May)|(${FULL_MONTH})|(${SHORT_MONTH})|(${FULL_DAY})|(${SHORT_DAY})|(AM|PM|am|pm))\\b`,
  'g',
);

/**
 * The format of a date or time text with its values abstracted: each run of digits becomes {n},
 * an English month name {Month} (full) or {Mon} (abbreviated; May fits both and becomes {May}),
 * an English weekday {Weekday} or {Wkd}, and AM/PM {AP} or {ap} by its case. Everything else,
 * separators, order and any word in another language, stays as it is.
 */
export function dateFormat(text: string): string {
  return text
    .replace(FORMAT_WORD, (_w, may, fullM, shortM, fullD, shortD, ap: string | undefined) =>
      may
        ? '{May}'
        : fullM
          ? '{Month}'
          : shortM
            ? '{Mon}'
            : fullD
              ? '{Weekday}'
              : shortD
                ? '{Wkd}'
                : ap === (ap as string).toUpperCase()
                  ? '{AP}'
                  : '{ap}',
    )
    .replace(/\d+/g, '{n}');
}

/** True when two date texts have the same format once their values are abstracted; May matches either month style. */
export function sameDateFormat(a: string, b: string): boolean {
  const fa = dateFormat(a);
  const fb = dateFormat(b);
  if (fa === fb) return true;
  const fits = (pattern: string, other: string) =>
    new RegExp(
      `^${pattern
        .split('{May}')
        .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('\\{(?:May|Mon|Month)\\}')}$`,
    ).test(other);
  return (fa.includes('{May}') && fits(fa, fb)) || (fb.includes('{May}') && fits(fb, fa));
}

/**
 * Problems with date texts seen under two locales in one time zone (Proposal R9.7): the texts must
 * pair up one to one, have the same English format, and show the same clock values within
 * READ_SKEW_SECONDS, since each locale's page reads its data from its own server.
 */
export function localeProblems(a: string[], b: string[], names: [string, string] = ['first', 'second']): string[] {
  const out: string[] = [];
  if (!a.length) out.push('no date or time text on the page');
  if (a.length !== b.length) {
    const longer = a.length > b.length ? 0 : 1;
    const i = Math.min(a.length, b.length);
    out.push(
      `${a.length} texts under ${names[0]} vs ${b.length} under ${names[1]}; ` +
        `text ${i} "${(longer ? b : a)[i]}" under ${names[longer]} has no partner`,
    );
  }
  const n = Math.min(a.length, b.length);
  let formatReported = false;
  for (let i = 0; i < n; i++) {
    const x = a[i] as string;
    const y = b[i] as string;
    if (!sameDateFormat(x, y)) {
      if (!formatReported)
        out.push(`text ${i} differs in format: "${x}" under ${names[0]} vs "${y}" under ${names[1]}`);
      formatReported = true;
      continue;
    }
    const xs = clockValues(x);
    const ys = clockValues(y);
    const skew = Math.max(0, ...xs.map((s, k) => (k < ys.length ? Math.abs(clockDiff(s, ys[k] as number)) : 0)));
    if (skew > READ_SKEW_SECONDS)
      out.push(`text ${i} "${x}" vs "${y}" differs in clock value by ${skew} s, beyond ${READ_SKEW_SECONDS} s`);
  }
  for (const t of [...a, ...b]) if (/[^\u0020-\u024f\s·–—→]/.test(t)) out.push(`"${t}" is not in an English format`);
  return out;
}

/** Whether some pair of times shows a zone shift, and the pair that came closest to it. */
export interface TimeShift {
  ok: boolean;
  /** The pair whose shift is closest to the expected one; absent when no pair has a clock time on both sides. */
  closest?: { index: number; a: string; b: string; shiftSeconds: number };
}

/**
 * Whether some pair of times in `b` is `offsetMinutes` (mod 24 h) later than in `a`, within
 * `toleranceSeconds`: the two pages read their data from separate servers, so the clock values
 * may straddle a second, minute or midnight boundary.
 */
export function shiftedBy(
  a: string[],
  b: string[],
  offsetMinutes: number,
  toleranceSeconds = READ_SKEW_SECONDS,
): TimeShift {
  let closest: TimeShift['closest'];
  let best = Infinity;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = clockSeconds(a[i] as string);
    const y = clockSeconds(b[i] as string);
    if (x === undefined || y === undefined) continue;
    const off = Math.abs(clockDiff(offsetMinutes * 60, clockDiff(x, y)));
    if (off < best) {
      best = off;
      closest = { index: i, a: a[i] as string, b: b[i] as string, shiftSeconds: (((y - x) % 86_400) + 86_400) % 86_400 };
    }
  }
  return closest ? { ok: best <= toleranceSeconds, closest } : { ok: false };
}

/** True when the shown clock times bracket the job within a minute (UTC times shown in UTC). */
export function intervalMatches(
  shown: string[],
  startedAt: string,
  completedAt: string,
  toleranceMs = 60_000,
): boolean {
  const minuteOf = (iso: string) => {
    const d = new Date(iso);
    return d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  };
  const near = (shownMin: number, iso: string) => {
    const diff = Math.abs(shownMin - minuteOf(iso));
    return Math.min(diff, 1440 - diff) * 60_000 <= toleranceMs;
  };
  const mins = shown.flatMap((t) =>
    [...t.matchAll(new RegExp(CLOCK.source, 'gi'))].map((m) => clockMinutes(m[0]) as number),
  );
  return mins.some((s) => near(s, startedAt)) && mins.some((e) => near(e, completedAt));
}

/** Why fixture F cannot be the R9.20 target: F must be scope+pause without shaped and Blocked by the open, undelivered, paused A. */
export function pauseResumePreconditions(
  F: IssueState,
  A: IssueState & { id: number; state: string },
  fBlockers: { id: number }[],
): string[] {
  const out: string[] = [];
  if (!(F.labels.includes('scope') && F.labels.includes('pause') && !F.labels.includes('shaped')))
    out.push(`F has [${F.labels.join(', ')}]`);
  if (!fBlockers.some((b) => b.id === A.id)) out.push('F is not Blocked by A');
  if (A.state !== 'open' || A.labels.includes('delivered') || !A.labels.includes('pause'))
    out.push(`A is ${A.state} with [${A.labels.join(', ')}]`);
  return out;
}

/** What an Issue element showed about pause: whether it is rendered, its text and its Pause/Resume controls. */
export interface PauseView {
  present: boolean;
  text: string;
  pauseControls: number;
  resumeControls: number;
}

const PAUSE_MARKER = /\bpaused?\b/gi;

/**
 * How many pause markers (R9.2) an Issue element shows, not counting Pause control labels. The
 * element text includes its button labels, so each Pause control adds one "Pause" word that is
 * not a marker; a "Resume" label never matches.
 */
export function pauseMarkers(v: PauseView): number {
  return Math.max(0, (v.text.match(PAUSE_MARKER)?.length ?? 0) - v.pauseControls);
}

/**
 * Why an Issue element is not ready for a pause to be added and detected, or undefined when it
 * is: it must be listed, offer a Pause or Resume control (R9.19) and show no pause marker yet.
 * A `pending` Issue may offer only Resume (R9.55, R5.51), which is accepted.
 */
export function pausePreconditionProblem(v: PauseView): string | undefined {
  if (!v.present || !v.text.trim()) return 'not listed';
  if (v.pauseControls + v.resumeControls === 0) return 'no Pause or Resume control';
  if (pauseMarkers(v) > 0) return 'already shows a pause marker';
  return undefined;
}

/**
 * Whether an Issue element shows a pause that was not there before (R9.2, R9.19, R5.51): a new
 * Resume control or more pause markers than before. A Resume control the element already had
 * before does not count, and Pause control labels are not markers. A missing or empty element,
 * a Pause control that only disappeared, or other new label names never count.
 */
export function pauseAppeared(before: PauseView, after: PauseView): boolean {
  if (!after.present || !after.text.trim()) return false;
  if (after.resumeControls > before.resumeControls) return true;
  return pauseMarkers(after) > pauseMarkers(before);
}

/** A short, one-line description of a PauseView for a failure message. */
export function describePauseView(v: PauseView): string {
  if (!v.present) return 'not listed';
  const t = v.text.replace(/\s+/g, ' ').trim();
  return `${v.pauseControls} Pause and ${v.resumeControls} Resume control(s), text "${t.length > 200 ? `${t.slice(0, 200)}…` : t}"`;
}

/** One read made to diagnose a failed check: its value, or why it could not be read. */
export type Read<T> = { ok: true; value: T } | { ok: false; error: string };

/** D as `gh nibfin status --json` lists it for a view, or that it is not listed there. */
export type StatusIssueRead = { listed: false } | { listed: true; labels: string[]; pause: boolean; pending: boolean };

/**
 * What was read after a view marked Live missed D's pause within its window (R9.24): D's labels
 * on GitHub, D in `gh nibfin status --json`, D in a new server and page on the same view (a
 * fresh status read), and the Live page's update marker, whether its document was kept, and D
 * there; `before` is that view's read before the edit.
 */
export interface LiveMissReads {
  github: Read<{ labels: string[] }>;
  status: Read<StatusIssueRead>;
  fresh: Read<PauseView>;
  liveMarker: Read<'live' | 'manual'>;
  liveSameDocument: Read<boolean>;
  live: Read<PauseView>;
  before: PauseView;
}

export type LiveMissVerdict = 'unreadable' | 'github-lacks' | 'late-live' | 'read-lacks' | 'live-lost';

const readOf = <T>(r: Read<T>, show: (v: T) => string): string =>
  r.ok ? show(r.value) : `unreadable (${r.error})`;

/**
 * Which stage lost a pause added on GitHub that a Live view did not show in time (R9.24, R1.14),
 * and a text naming that verdict followed by every read it rests on. In order: GitHub's labels
 * unreadable, or without `pause` (run state, not an R9.24 verdict); the Live page showing the
 * pause on its last read (a late update, still a miss of the window); the fresh read unreadable,
 * or without the pause (gh-nibfin's read path); otherwise the fresh read has it and the Live page
 * does not (the Live server's poll, its push or the page's redraw). The status `--json` read is
 * listed as evidence only; it does not decide the verdict.
 */
export function liveMissDiagnosis(r: LiveMissReads): { verdict: LiveMissVerdict; text: string } {
  const pick = (): [LiveMissVerdict, string] => {
    if (!r.github.ok) return ['unreadable', `unreadable: GitHub labels not read (${r.github.error})`];
    if (!r.github.value.labels.includes('pause'))
      return ['github-lacks', 'GitHub had no pause yet (run state, not an R9.24 verdict)'];
    if (r.live.ok && pauseAppeared(r.before, r.live.value))
      return ['late-live', 'the Live page showed the pause only after the window (late update of the Live page)'];
    if (!r.fresh.ok) return ['unreadable', `unreadable: fresh read failed (${r.fresh.error})`];
    if (!pauseAppeared(r.before, r.fresh.value)) return ['read-lacks', "gh-nibfin's read lacks the pause"];
    return [
      'live-lost',
      "a fresh read has the pause but the Live page did not show it (the Live server's poll, its push or the page's redraw)",
    ];
  };
  const [verdict, line] = pick();
  const reads = [
    `GitHub labels: ${readOf(r.github, (v) => `[${v.labels.join(', ')}]`)}`,
    `status --json: ${readOf(r.status, (v) =>
      v.listed ? `labels [${v.labels.join(', ')}], pause ${v.pause}, pending ${v.pending}` : 'D not listed',
    )}`,
    `fresh page: ${readOf(r.fresh, describePauseView)}`,
    `Live page marker: ${readOf(r.liveMarker, String)}`,
    `Live page document: ${readOf(r.liveSameDocument, (same) => (same ? 'kept' : 'reloaded'))}`,
    `Live page last read: ${readOf(r.live, describePauseView)}`,
  ];
  return { verdict, text: `${line} — ${reads.join('; ')}` };
}

/**
 * What was read when GitHub did not take a pause or resume clicked on fixture F within its window
 * (R9.20): the last labels read on GitHub and when, the click, F's Issue element before the click
 * and after the window, whether the clicked button left the document, the open dialogs' texts and
 * the status text the page showed.
 */
export interface ToggleMissReads {
  direction: 'pause' | 'resume';
  windowMs: number;
  github: Read<{ labels: string[]; readAt: string }>;
  click: { at: string } | { error: string };
  before: Read<PauseView>;
  after: Read<PauseView>;
  replaced: Read<boolean>;
  dialogs: Read<string[]>;
  status: string[] | undefined;
}

export type ToggleMissVerdict = 'click-failed' | 'unreadable' | 'shown-not-written' | 'not-shown';

const clipTo = (t: string, max = 200) => {
  const flat = t.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** Whether F's element shows the change the click asked for, compared with before the click. */
function toggleShown(direction: 'pause' | 'resume', before: PauseView | undefined, after: PauseView): boolean {
  if (!after.present || !after.text.trim()) return false;
  // Without the earlier read there is nothing to compare, so only the controls themselves count.
  const swapped =
    direction === 'pause'
      ? after.resumeControls > 0 && after.pauseControls === 0
      : after.pauseControls > 0 && after.resumeControls === 0;
  if (before === undefined) return swapped;
  if (direction === 'pause') return pauseAppeared(before, after);
  return swapped || pauseMarkers(after) < pauseMarkers(before);
}

/**
 * Where a pause or resume clicked on F was lost (R9.20, R1.14): a verdict with its next step,
 * followed by every read. Only the click and F's element decide the verdict. Dialog and status
 * texts are quoted as evidence: pause/resume may show a progress or read-back dialog (R9.21), and
 * a cause code the Dashboard shows there is carried as written.
 */
export function toggleMissDiagnosis(r: ToggleMissReads): { verdict: ToggleMissVerdict; text: string } {
  const pick = (): [ToggleMissVerdict, string] => {
    if ('error' in r.click)
      return [
        'click-failed',
        `the ${r.direction} was lost at the click, which failed (${clipTo(r.click.error)}); next step: fix the harness, which could not click the control`,
      ];
    if (!r.after.ok)
      return [
        'unreadable',
        `F's element could not be read after the click (${clipTo(r.after.error)}), so where the ${r.direction} was lost is unknown; next step: rerun, and see the dialog and status reads`,
      ];
    if (toggleShown(r.direction, r.before.ok ? r.before.value : undefined, r.after.value))
      return [
        'shown-not-written',
        `the Dashboard showed the ${r.direction} but GitHub does not have it after ${r.windowMs / 1000} s; next step: route to gh-nibfin with the dialog text below, if any`,
      ];
    return [
      'not-shown',
      `the click went through but the ${r.direction} was neither shown nor written within ${r.windowMs / 1000} s; next step: route to gh-nibfin with the dialog text below, if any (the clicked control line tells whether the harness clicked a control drawn before an earlier change was shown)`,
    ];
  };
  const [verdict, line] = pick();
  const dialogs = !r.dialogs.ok
    ? [`dialogs unreadable (${clipTo(r.dialogs.error)})`]
    : r.dialogs.value.length
      ? r.dialogs.value.map(
          (t) =>
            `dialog shown after the click (R9.21 allows a progress/read-back dialog without a confirmation step): "${clipTo(t)}"`,
        )
      : ['no dialog open'];
  const view = (v: Read<PauseView>) => readOf(v, describePauseView);
  const status =
    r.status === undefined ? 'unreadable' : r.status.length ? r.status.map((t) => `"${t}"`).join(', ') : 'none';
  const reads = [
    ...dialogs,
    `GitHub labels: ${readOf(r.github, (v) => `[${v.labels.join(', ')}] read at ${v.readAt}`)}`,
    `click: ${'at' in r.click ? `at ${r.click.at}` : `failed (${clipTo(r.click.error)})`}`,
    `F before the click: ${view(r.before)}`,
    `F after the window: ${view(r.after)}`,
    `clicked control: ${
      r.replaced.ok
        ? r.replaced.value
          ? 'replaced after the click'
          : 'still in the document'
        : `unknown (${clipTo(r.replaced.error)})`
    }`,
    `status shown (quoted as status text, not a verdict): ${status}`,
  ];
  return { verdict, text: `${line} — ${reads.join('; ')}` };
}

/** How long a manual view may take to show a change after each manual refresh (R9.8), and how often it is read. */
export const MANUAL_REFRESH_WAIT_MS = 60_000;
export const MANUAL_REFRESH_POLL_MS = 2_000;
/** Manual refreshes allowed: the first one and one retry with the same method. */
export const MANUAL_REFRESH_ATTEMPTS = 2;
/** The same bounds, as used for a pause made on GitHub. */
export const MANUAL_PAUSE_WAIT_MS = MANUAL_REFRESH_WAIT_MS;
export const MANUAL_PAUSE_POLL_MS = MANUAL_REFRESH_POLL_MS;
export const MANUAL_PAUSE_REFRESHES = MANUAL_REFRESH_ATTEMPTS;

/** One manual refresh: how it was done and when, in ms after the edit. */
export interface ManualRefresh {
  method: 'Refresh control' | 'fresh view';
  atMs: number;
}

/** What a manual refresh-and-read sequence observed. */
export interface ManualReadOutcome<T> {
  seen: boolean;
  refreshes: ManualRefresh[];
  /** What the last read showed. */
  last: T;
  /** From the first refresh to the last read. */
  waitedMs: number;
}

export type ManualPauseOutcome = ManualReadOutcome<PauseView>;

/**
 * Refreshes a manual view and reads it until `seen` holds for a read or `boundMs` passed since
 * that refresh; then refreshes once more, up to `attempts` refreshes in all. Each refresh's read
 * is made at least once, and `last` is `initial` until the first read. The clock and sleep are
 * injected so the sequence can be tested without real waiting.
 */
export async function afterManualRefresh<T>(o: {
  refresh: () => Promise<ManualRefresh['method']>;
  read: () => Promise<T>;
  seen: (v: T) => boolean;
  initial: T;
  since: number;
  boundMs: number;
  everyMs: number;
  attempts: number;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<ManualReadOutcome<T>> {
  const refreshes: ManualRefresh[] = [];
  let last = o.initial;
  let first: number | undefined;
  let lastRead = o.now();
  for (let i = 0; i < Math.max(1, o.attempts); i++) {
    const method = await o.refresh();
    const at = o.now();
    first ??= at;
    refreshes.push({ method, atMs: at - o.since });
    for (;;) {
      last = await o.read();
      lastRead = o.now();
      if (o.seen(last)) return { seen: true, refreshes, last, waitedMs: lastRead - first };
      if (lastRead - at >= o.boundMs) break;
      await o.sleep(o.everyMs);
    }
  }
  return { seen: false, refreshes, last, waitedMs: lastRead - (first ?? lastRead) };
}

/**
 * Refreshes a manual view and reads the Issue element until it shows a pause that was not
 * there `before` (`pauseAppeared`) or `boundMs` passed since that refresh; then refreshes
 * once more, up to `attempts` refreshes in all. Each refresh's read is made at least once.
 */
export function pauseAfterManualRefresh(o: {
  before: PauseView;
  refresh: () => Promise<ManualRefresh['method']>;
  read: () => Promise<PauseView>;
  since: number;
  boundMs: number;
  everyMs: number;
  attempts: number;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<ManualPauseOutcome> {
  const { before, ...rest } = o;
  return afterManualRefresh({
    ...rest,
    seen: (v) => pauseAppeared(before, v),
    initial: { present: false, text: '', pauseControls: 0, resumeControls: 0 },
  });
}

/** The observed text of an R9.8 failure when a manual view never showed the pause after its refreshes. */
export function manualPauseMissed(o: {
  outcome: ManualPauseOutcome;
  before: PauseView;
  boundMs: number;
  marker: string;
  header: string;
}): string {
  const { refreshes, waitedMs, last } = o.outcome;
  const how = refreshes.map((r) => `${r.method} at +${seconds(r.atMs)}`).join(', ');
  const header = quotedHeader(o.header);
  return (
    `not shown after ${refreshes.length} refresh(es): ${how} after the edit; ` +
    `waited ${seconds(waitedMs)} in total (bound ${seconds(o.boundMs)} after each refresh); ` +
    `update marker after the last read: ${o.marker}; header: ${header}; ` +
    `before the edit: ${describePauseView(o.before)}; after the last read: ${describePauseView(last)}`
  );
}

/** A view's header text for a failure message: whitespace-collapsed, quoted, trimmed to 200 characters, or "(none)". */
function quotedHeader(text: string): string {
  const h = text.replace(/\s+/g, ' ').trim();
  return h ? `"${h.length > 200 ? `${h.slice(0, 200)}…` : h}"` : '(none)';
}

/** An Issue a Dashboard view showed: its number and the text it showed for it. */
export interface ShownIssue {
  number: number;
  title: string;
}

/**
 * The observed text of a failure when a view did not list a newly created Issue (R9.24 for a
 * Live view, R9.8 for a manual one, R1.14): the view's update marker at the start and after the
 * last read, its header, the Issues it showed, any manual refreshes and how long the Issue and
 * its Job had existed. `shown` is undefined when the view's Issues could not be read.
 */
export function issueNotListed(o: {
  marker: string;
  markerAfter: string;
  header: string;
  shown: ShownIssue[] | undefined;
  refreshes?: ManualRefresh[];
  waitedMs?: number;
  boundMs?: number;
  sinceCreatedMs: number;
  sinceJobStartMs: number;
}): string {
  const issues = o.shown === undefined ? 'could not be read' : o.shown.length ? numberedNames(o.shown) : 'none';
  const parts = [
    'not listed',
    `update marker: ${o.marker} (after the last read: ${o.markerAfter})`,
    `header: ${quotedHeader(o.header)}`,
    `Issues shown: ${issues}`,
  ];
  if (o.refreshes?.length) {
    const how = o.refreshes.map((r) => `${r.method} at +${seconds(r.atMs)}`).join(', ');
    parts.push(
      `refreshes: ${how} after E was created; waited ${seconds(o.waitedMs ?? 0)} in total (bound ${seconds(o.boundMs ?? 0)} after each refresh)`,
    );
  }
  parts.push(`E created ${seconds(o.sinceCreatedMs)} ago, its Job started ${seconds(o.sinceJobStartMs)} ago`);
  return parts.join('; ');
}

/** Issues quoted for a reason as `#n "title"`, with the trimming rule of `quotedNames`. */
function numberedNames(issues: ShownIssue[]): string {
  const items = issues.slice(0, SHOWN_MAX).map((i) => `#${i.number} ${quotedNames([i.title])}`);
  const more = issues.length > SHOWN_MAX ? ` … and ${issues.length - SHOWN_MAX} more` : '';
  return `${items.join(', ')}${more}`;
}

/** The repo view's three health lights (Proposal R9.4). */
export type LightKey = 'nibfinRun' | 'image' | 'worker';

/**
 * The state a light should show: `neutral` is neither healthy nor a problem (for example no job yet)
 * and must only not read as good; `stopped` is the neutral state of a run stopped because its Issue
 * was closed, which must not read as bad either (Proposal R9.76).
 */
export type LightState = 'good' | 'bad' | 'neutral' | 'stopped';

/**
 * What `status --json` says a light should show: the fields read (each as `path=value`) and the
 * state derived from them; or the schema paths the light needs that the schema does not define;
 * or why the document's fields give no state.
 */
export type LightExpectation =
  | { fields: string[]; state: LightState }
  | { missing: string[] }
  | { fields: string[]; unreadable: string };

/**
 * Each light's name in failures, the `status --json` schema fields it is derived from, and the
 * wording that reads as good or bad in its text. The wording follows the Dashboard's labels:
 * Nibfin runs "The latest job succeeded", "The latest job failed", "No job in the last 24 hours",
 * "Unknown"; Image "Latest image", "Not the latest image", "Latest not read", "No local host",
 * "Unknown"; Worker connection "Connected", "Not connected", "Connecting", "Host key refused", and
 * without this host's nibfin-host "The Worker answered", "The Worker did not answer", "No Worker
 * found". Text that matches both is bad, so "Not connected" never reads as connected.
 */
export const LIGHTS: Record<LightKey, { label: string; fields: string[][]; good: RegExp; bad: RegExp }> = {
  nibfinRun: {
    label: 'Nibfin run',
    fields: [['lastJob', 'result'], ['lastJobError']],
    good: /\bsucceeded\b/i,
    bad: /\b(unknown|could not|fail(ed|ing|ure)?|error)\b/i,
  },
  image: {
    label: 'Image',
    fields: [
      ['host', 'nibfinHost', 'image'],
      ['latestImage', 'ref'],
    ],
    good: /\blatest image\b/i,
    bad: /\b(not the latest|no local host|unknown|could not|fail(ed|ing|ure)?|error)\b/i,
  },
  worker: {
    label: 'Worker connection',
    fields: [['host', 'nibfinHost', 'link', 'state']],
    good: /\bconnected\b/i,
    bad: /\b(not connected|disconnected|connecting|refused|did not answer|no worker|unknown|could not|fail(ed|ing|ure)?|error)\b/i,
  },
};

/**
 * Text a light shows while its data is still loading: the Dashboard's "Reading the last job…",
 * "Reading the host…" and "Reading the Worker…". No final label matches it; "Connecting" and
 * "Latest not read" are states of their own.
 */
export const LIGHT_LOADING = /\b(reading|comparing|loading)\b/i;

/** An `op.Error`-shaped value as text: `code: message`, the string itself, or its JSON. */
function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  const e = error as { message?: unknown; code?: unknown };
  return [e.code, e.message].filter((x) => typeof x === 'string' && x).join(': ') || JSON.stringify(error);
}

/** A field read for a failure message: `/a/b="text"`, `/a/b=true`, `/a/b=null` or `/a/b=absent`. */
function fieldRead(path: string[], value: unknown): string {
  return `/${path.join('/')}=${value === undefined ? 'absent' : JSON.stringify(value)}`;
}

/** The value at `path` in a status document, following objects only; undefined when any step is missing. */
function fieldAt(doc: unknown, path: string[]): unknown {
  return path.reduce<unknown>(
    (v, key) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>)[key] : undefined),
    doc,
  );
}

const given = (v: unknown) => v !== undefined && v !== null;

/**
 * Each R9.4 light's expected state, derived from the `status -R --json` fields that gh-nibfin's
 * `schema/status.schema.json` defines (Proposal R5.47), never from guessed key names. `hasField`
 * says whether the schema defines a path; a light whose fields the schema lacks gives `missing`
 * with those paths and nothing is guessed.
 *
 * - Nibfin run (the repository's latest finished job): result `success` is good; `ISSUE_CLOSED` is
 *   stopped; another result, or an error reading it, is bad; no job is neutral.
 * - Image (what this host's nibfin-host runs): no image is bad; without a latest image to compare
 *   with it is neutral; the same reference is good and another one bad.
 * - Worker connection (nibfin-host's link): `connected` is good; any other state, or none, is bad.
 */
export function expectedLights(
  hasField: (path: string[]) => boolean,
  doc: unknown,
): Record<LightKey, LightExpectation> {
  const at = (...path: string[]) => fieldAt(doc, path);
  const derive = (key: LightKey, state: () => LightState | string): LightExpectation => {
    const paths = LIGHTS[key].fields;
    const missing = paths.filter((p) => !hasField(p)).map((p) => `/${p.join('/')}`);
    if (missing.length) return { missing };
    const fields = paths.map((p) => fieldRead(p, fieldAt(doc, p)));
    const s = state();
    return s === 'good' || s === 'bad' || s === 'neutral' || s === 'stopped'
      ? { fields, state: s }
      : { fields, unreadable: s };
  };
  return {
    nibfinRun: derive('nibfinRun', () => {
      if (!given(at('lastJob'))) return given(at('lastJobError')) ? 'bad' : 'neutral';
      const result = at('lastJob', 'result');
      if (typeof result !== 'string' || !result) return 'status --json gives a /lastJob without a result';
      if (result === STOPPED_RESULT) return 'stopped';
      return result === 'success' ? 'good' : 'bad';
    }),
    image: derive('image', () => {
      const { ref } = statusImage(doc);
      const latest = at('latestImage', 'ref');
      if (!ref) return 'bad';
      if (typeof latest !== 'string' || !latest) return 'neutral';
      return ref === latest ? 'good' : 'bad';
    }),
    worker: derive('worker', () => (at('host', 'nibfinHost', 'link', 'state') === 'connected' ? 'good' : 'bad')),
  };
}

/**
 * The problem when a light's text does not say the state `status --json` gives (Proposal R9.4),
 * or undefined when it agrees. `text` is the light's text read after its loading wait of
 * `waitedMs`; `schemaPath` names the schema file read. Checked in this order: a light whose
 * fields the schema lacks or whose fields give no state is not judged; text still loading is
 * never judged good or bad; a good state needs good wording and no bad wording; a bad state
 * needs bad wording; a neutral state must not read as good; a stopped state must have neither good
 * nor bad wording. Every failure names the fields read, the derived state and the light text shown.
 */
export function lightProblem(
  key: LightKey,
  text: string,
  expected: LightExpectation,
  o: { schemaPath: string; waitedMs: number },
): string | undefined {
  const { label, good: goodWording, bad: badWording } = LIGHTS[key];
  if ('missing' in expected)
    return `${label}: ${o.schemaPath} defines no ${expected.missing.join(', ')}; R9.4 cannot be judged for this light`;
  const read = `read ${expected.fields.join(', ')}`;
  const says = `the light says ${quote(text, 160)}`;
  if ('unreadable' in expected) return `${label}: ${expected.unreadable}, not judged; ${read}; ${says}`;
  const derived = `${read} → ${expected.state}`;
  if (LIGHT_LOADING.test(text))
    return `${label}: still loading after ${seconds(o.waitedMs)}, not judged; ${derived}; ${says}`;
  const bad = badWording.test(text);
  const good = goodWording.test(text) && !bad;
  const agreement: Record<LightState, boolean> = {
    good,
    bad,
    neutral: !good,
    stopped: !bad && !goodWording.test(text),
  };
  const agrees = agreement[expected.state];
  return agrees ? undefined : `${label}: ${derived}; ${says}`;
}

/**
 * `lightProblem` for a light whose data may change while the view is read: `before` and `after`
 * come from status reads on both sides of it. The light passes when it agrees with either; otherwise
 * the problem quotes both reads, or only one when they say the same.
 */
export function changingLightProblem(
  key: LightKey,
  text: string,
  { before, after }: { before: LightExpectation; after: LightExpectation },
  o: { schemaPath: string; waitedMs: number },
): string | undefined {
  const first = lightProblem(key, text, before, o);
  const second = lightProblem(key, text, after, o);
  if (first === undefined || second === undefined) return undefined;
  return first === second ? first : `status before the view: ${first}; status after it: ${second}`;
}

/** One status read the Dashboard page made: the document it received, or why there is none. */
export type ServedRead = { doc: unknown } | { unreadable: string };

/**
 * One body of the Dashboard's `status/read` answer (NDJSON: `partial` lines, then one final
 * `result` or `error` line) as a `ServedRead`. Blank and non-JSON lines are skipped. Only a final
 * `result` line is data the view draws; a final `error` line is unreadable even when it carries a
 * `result`, because the view ignores that one.
 */
export function servedStatus(ndjson: string): ServedRead {
  let last: Record<string, unknown> | undefined;
  for (const line of ndjson.split('\n')) {
    try {
      const v: unknown = JSON.parse(line);
      if (v && typeof v === 'object' && !Array.isArray(v)) last = v as Record<string, unknown>;
    } catch {
      // a blank or broken line carries nothing
    }
  }
  if (last?.event === 'result') return { doc: last.result };
  if (last?.event === 'error') return { unreadable: `the Dashboard's status read ended with ${errorText(last.error)}` };
  return { unreadable: "the Dashboard's status read ended without a result" };
}

/**
 * The read the repo view drew from, given the page's reads in start order: a failed refresh keeps
 * the earlier complete read, so the last read that has a document is the one drawn, and the
 * reasons of the later failed reads are returned as `skipped`. Without any document the data is
 * unreadable, naming every read's reason.
 */
export function drawnRead(
  reads: ServedRead[],
  repo = 'the repository',
): { doc: unknown; skipped: string[] } | { unreadable: string } {
  const reason = (r: ServedRead) => ('unreadable' in r ? r.unreadable : '');
  for (let i = reads.length - 1; i >= 0; i--) {
    const r = reads[i];
    if (r && 'doc' in r) return { doc: r.doc, skipped: reads.slice(i + 1).map(reason) };
  }
  if (!reads.length)
    return { unreadable: `the page sent no status read for ${repo} before the light was read` };
  return {
    unreadable: `${reads.map((r, i) => `read ${i + 1}: ${reason(r)}`).join('; ')}; the view may show no data`,
  };
}

/**
 * Why a non-2xx `status/read` answer is unreadable: its HTTP status, plus the `code: message` of an
 * error object the body carries (a whole JSON body or its last JSON line). The raw body is never quoted.
 */
export function failedAnswer(status: number, body: string): string {
  let error: unknown;
  for (const t of [body, ...body.split('\n').reverse()]) {
    try {
      const v = fieldAt(JSON.parse(t), ['error']);
      if (given(v)) {
        error = v;
        break;
      }
    } catch {
      // not JSON
    }
  }
  return `the Dashboard's status read answered HTTP ${status}${given(error) ? ` with ${errorText(error)}` : ''}`;
}

const expectationFields = (e: LightExpectation) => ('fields' in e ? e.fields.join(', ') : 'no fields');

/**
 * The Image light judged against the data the Dashboard served for its view, when it disagrees
 * with both status reads. `undefined` passes (the light agrees with status, or with the served
 * data's own read); `runState` is a latest-image read error the light honestly shows; `rule` is an
 * R9.4 problem, including served data that could not be read.
 */
export function servedImageProblem(
  text: string,
  drawn: ReturnType<typeof drawnRead>,
  status: { before: LightExpectation; after: LightExpectation },
  o: { schemaPath: string; waitedMs: number; hasField: (path: string[]) => boolean },
): { runState: string } | { rule: string } | undefined {
  const statusProblem = changingLightProblem('image', text, status, o);
  if (statusProblem === undefined) return undefined;
  if ('unreadable' in drawn)
    return { rule: `${statusProblem}; the Dashboard's served data could not be read: ${drawn.unreadable}` };
  const error = fieldAt(drawn.doc, ['latestImage', 'error']);
  // A failed latest-image read leaves nothing to compare, so the light must not claim a verdict on it.
  const servedProblem =
    lightProblem('image', text, expectedLights(o.hasField, drawn.doc).image, o) ??
    (given(error) && LIGHTS.image.bad.test(text)
      ? `Image: the served latest-image read failed with ${errorText(error)}, not a comparison; the light says ${quote(text, 160)}`
      : undefined);
  const later = drawn.skipped.length
    ? `; later reads ended with ${drawn.skipped.join(' | ')}; the view keeps the earlier complete read`
    : '';
  if (given(error) && servedProblem === undefined)
    return {
      runState: `the Dashboard's own latest-image read failed with ${errorText(error)}; the light says ${quote(text, 160)}; status before the view read ${expectationFields(status.before)}, after it ${expectationFields(status.after)}${later}`,
    };
  if (servedProblem === undefined) return undefined;
  const fields = [
    fieldRead(['host', 'nibfinHost', 'image'], fieldAt(drawn.doc, ['host', 'nibfinHost', 'image'])),
    fieldRead(['latestImage', 'ref'], fieldAt(drawn.doc, ['latestImage', 'ref'])),
    fieldRead(['latestImage', 'error'], error),
  ];
  return { rule: `${statusProblem}; the Dashboard's served data read ${fields.join(', ')} → ${servedProblem}${later}` };
}

/** A finished job as `gh nibfin status -R <repo> --json` lists it for an Issue. */
export interface ListedJob {
  stage: string;
  result: string;
}

/**
 * The finished jobs a `status -R --json` document lists for Issue `number`. `problem` says why the
 * list may lack some: the document does not list the Issue, or the Issue's jobs could not be read.
 */
export function listedJobs(doc: unknown, number: number): { jobs: ListedJob[]; problem?: string } {
  const issues = fieldAt(doc, ['issues']);
  const issue = Array.isArray(issues) ? issues.find((i) => fieldAt(i, ['number']) === number) : undefined;
  if (!issue) {
    const error = fieldAt(doc, ['issuesError']);
    return { jobs: [], problem: `the Issue is not listed${given(error) ? ` (${errorText(error)})` : ''}` };
  }
  const jobs = fieldAt(issue, ['jobs']);
  const error = fieldAt(issue, ['jobsError']);
  return {
    jobs: (Array.isArray(jobs) ? jobs : []).flatMap((j) => {
      const [stage, result] = [fieldAt(j, ['stage']), fieldAt(j, ['result'])];
      return fieldAt(j, ['state']) === 'done' && typeof stage === 'string' && typeof result === 'string'
        ? [{ stage, result }]
        : [];
    }),
    ...(given(error) ? { problem: `its jobs could not be read in full: ${errorText(error)}` } : {}),
  };
}

/**
 * The jobs of `jobs` without a run row of their own in `rows`: each row stands for one job and names
 * its stage and result. A job stopped because its Issue was closed may show the stopped wording in
 * place of its result code (Proposal R9.76).
 */
export function runRowsMissing(jobs: ListedJob[], rows: string[]): ListedJob[] {
  const left = [...rows];
  const names = (text: string, word: string) =>
    new RegExp(`(?<![\\w-])${escapeRe(word)}(?![\\w-])`, 'i').test(text);
  return jobs.filter((j) => {
    const showsResult = (row: string) => (j.result === STOPPED_RESULT ? namesStoppedRun(row) : names(row, j.result));
    const at = left.findIndex((row) => names(row, j.stage) && showsResult(row));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** How a view header marks its updates (Proposal R9.8). */
export type UpdateMarker = 'live' | 'manual' | 'neither' | 'both';

/** An element that says the view updates automatically: exactly `Live`. */
export const LIVE_MARKER = /^live$/i;
/** The Dashboard's manual and live-off wording, matched exactly. */
export const MANUAL_MARKER = /^(updates on refresh|live updates off)$/i;
/** Earlier manual wording, matched anywhere in an element's text. */
export const MANUAL_WORDING = /manual|refresh manually|not live|paused updates/i;

/**
 * Sorts a header's markers (Proposal R9.8). Each item is the visible text of one element;
 * control text such as `Refresh`, tab names or freshness text is neither marker.
 */
export function classifyUpdateMarker(texts: string[]): UpdateMarker {
  let live = false;
  let manual = false;
  for (const raw of texts) {
    const t = raw.replace(/\s+/g, ' ').trim();
    if (LIVE_MARKER.test(t)) live = true;
    else if (MANUAL_MARKER.test(t) || MANUAL_WORDING.test(t)) manual = true;
  }
  return live ? (manual ? 'both' : 'live') : manual ? 'manual' : 'neither';
}

/** Page wording for a view whose first read has not finished, matched anywhere (Proposal R9.34). */
export const NO_DATA_YET = /\bno data yet\b/i;
/** Header wording while a read is in progress, matched against one element's whole text. */
export const REFRESHING = /^refreshing(…|\.\.\.)?$/i;

/**
 * A view's update marker (Proposal R9.8), or `loading` while the view visibly has not
 * finished its first read: no marker, and the page says "No data yet" or a header element
 * says only "Refreshing…". A view that shows a marker is never `loading`.
 */
export function updateMarkerState(headerTexts: string[], pageText: string): UpdateMarker | 'loading' {
  const kind = classifyUpdateMarker(headerTexts);
  if (kind !== 'neither') return kind;
  const refreshing = headerTexts.some((t) => REFRESHING.test(t.replace(/\s+/g, ' ').trim()));
  return refreshing || NO_DATA_YET.test(pageText) ? 'loading' : kind;
}

// ---- Summary tile counts (Proposal R9.1) ----------------------------------------

/**
 * Standalone counts: digit runs that are not part of a longer word, a login, an Issue
 * reference (`#12`, `repo#12`), a path or a decimal (`3.1`).
 */
const COUNT = /(?<![\p{L}\d_#./-])\d+(?![\p{L}\d_]|\.\d)/gu;
/** Most non-digit characters between a word and its count. */
const COUNT_GAP = 16;

/** True when the text shows at least one standalone count. */
export function hasCount(text: string): boolean {
  return new RegExp(COUNT.source, COUNT.flags).test(text);
}

/**
 * The standalone count nearest a whole word in a tile's text: "Open Issues 14", "14 open",
 * "Shape 3 Deliver 2" (3 for Shape, 2 for Deliver). Candidates are the nearest count after
 * and before an occurrence of the word, within 16 non-digit characters; the shorter gap
 * wins, the count after on a tie. The first occurrence with a candidate decides.
 */
export function countNear(text: string, word: RegExp): number | undefined {
  const t = text.replace(/\s+/g, ' ');
  const counts = [...t.matchAll(new RegExp(COUNT.source, COUNT.flags))].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    n: Number(m[0]),
  }));
  const gapOk = (gap: string) => gap.length <= COUNT_GAP && !/\d/.test(gap);
  for (const w of t.matchAll(new RegExp(`\\b(?:${word.source})\\b`, 'gi'))) {
    if (!w[0]) continue;
    const ws = w.index;
    const we = ws + w[0].length;
    const after = counts.find((c) => c.start >= we);
    const before = counts.findLast((c) => c.end <= ws);
    const a = after && gapOk(t.slice(we, after.start)) ? { n: after.n, gap: after.start - we } : undefined;
    const b = before && gapOk(t.slice(before.end, ws)) ? { n: before.n, gap: ws - before.end } : undefined;
    if (a && (!b || a.gap <= b.gap)) return a.n;
    if (b) return b.n;
  }
  return undefined;
}

// ---- Run statistics (Proposal R9.1, R9.2, R9.19) ----------------------------------

/**
 * The Runs summary tile's legend buckets (Proposal R9.1), each with the strip tally names
 * it sums. The tile shows skipped and cancelled runs as one count.
 */
export const RUN_BUCKETS: [string, RegExp, string[]][] = [
  ['succeeded', /succeeded/, ['success']],
  ['failed', /failed/, ['failure']],
  ['running', /running/, ['in progress']],
  ['skipped or cancelled', /skipped or cancell?ed/, ['skipped', 'cancelled']],
];

/** Dashboard text in a failure: whitespace collapsed, trimmed and cut to `max` characters. */
export const quote = (t: string, max = 200) => `"${t.replace(/\s+/g, ' ').trim().slice(0, max)}"`;

/**
 * What the harness read from one listed Issue's run strip. `issue` is `repo#number`.
 * `notRead` says why no conclusions were read; `part` says why the read covers only part of
 * the Issue's runs; `stoppedAsFailure` holds the texts of rows that name a run stopped because
 * its Issue was closed and yet read as a failure.
 */
export interface StripRead {
  issue: string;
  conclusions: string[];
  notRead?: string;
  part?: string;
  stoppedAsFailure?: string[];
}

// Dialog notes that say the list holds only part of the Issue's runs.
const PART_NOTE =
  /older runs may be missing|only the newest|could not be read|were not read|not read in full|cut short|incomplete|\bshowing \d+ of \d+\b|\bmore runs\b/i;
// The run count a strip control's name states, with what follows it: "(3 runs, incomplete)".
const STRIP_COUNT = /\((\d+)\s+runs?\b([^)]*)\)/i;

/**
 * Why a strip's dialog read covers only part of the Issue's runs, or `undefined` when nothing
 * says so. The signs are the strip control's name (an "incomplete" mark, or a stated run count
 * other than the `rows` read) and the dialog's notes outside its title, description and rows.
 * A name that states no count is no sign by itself.
 */
export function stripPart(name: string, rows: number, notes: string[]): string | undefined {
  const m = STRIP_COUNT.exec(name);
  if (m && /\bincomplete\b/i.test(m[2] ?? '')) return `strip control says its runs are incomplete: ${quote(name, 120)}`;
  if (m && Number(m[1]) !== rows) return `dialog listed ${rows} of the ${m[1]} runs the strip names`;
  const note = notes.find((n) => PART_NOTE.test(n));
  return note === undefined ? undefined : `dialog note: ${quote(note, 120)}`;
}

/** The Runs tile as read: its text, the count next to each bucket and the total, and its lower-bound note. */
export interface RunsTile {
  text: string;
  counts: Record<string, number | undefined>;
  lowerBound: boolean;
}

const LOWER_BOUND = /\blower bound\b|\bcut short\b|\bnot read\b/i;

export function runsTile(text: string): RunsTile {
  const counts: Record<string, number | undefined> = { runs: countNear(text, /runs?/) };
  for (const [name, word] of RUN_BUCKETS) counts[name] = countNear(text, word);
  return { text, counts, lowerBound: LOWER_BOUND.test(text) };
}

/** Two tile reads are the same when their counts and lower-bound note are; layout whitespace is ignored. */
export const sameRunsTile = (a: RunsTile, b: RunsTile) =>
  a.lowerBound === b.lowerBound && Object.keys({ ...a.counts, ...b.counts }).every((k) => a.counts[k] === b.counts[k]);

/**
 * Reads the Runs tile, the listed Issues' strips and the tile again, until both tile reads
 * agree, for at most `rounds` rounds; runs that finish while the strips are read would
 * otherwise look like a miscount. Each read is itself bounded in time. Fails R9.1 quoting the
 * last round's two tile reads when the counts kept changing.
 */
export async function settledRunStats(
  readTile: () => Promise<string>,
  readStrips: () => Promise<StripRead[]>,
  rounds = 3,
): Promise<{ reads: StripRead[]; tile: RunsTile }> {
  let before = runsTile('');
  let after = before;
  for (let round = 0; round < rounds; round++) {
    before = runsTile(await readTile());
    const reads = await readStrips();
    after = runsTile(await readTile());
    if (sameRunsTile(before, after)) return { reads, tile: after };
  }
  fail(
    'R9.1',
    "the Runs tile to hold still while the listed Issues' run strips are read",
    `its counts kept changing over ${rounds} rounds (last round, before the strips: ${quote(before.text)}; after: ${quote(after.text)}); rerun once the listed Issues' runs have finished`,
  );
}

const DETAIL_MAX = 1200;

/** Joins `items` as `; `-separated text within `max`, ending with how many were left out. */
export function listWithin(items: string[], max: number, noun: string): string {
  const out: string[] = [];
  let len = 0;
  for (const item of items) {
    const text = item.replace(/\s+/g, ' ').trim();
    if (len + text.length + 2 > max && out.length) break;
    out.push(text.slice(0, max));
    len += text.length + 2;
  }
  const more = items.length - out.length;
  return out.join('; ') + (more ? ` … (${more} more ${noun})` : '');
}

/** One Issue's strip tally in the tile's bucket names, zero buckets left out. */
function stripCounts(r: StripRead): string {
  const parts = RUN_BUCKETS.map(([name, , names]) => [name, r.conclusions.filter((c) => names.includes(c)).length] as const)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${name} ${n}`);
  // Unknown conclusions fail before any tally is quoted, so only stopped runs are in no bucket.
  const stopped = r.conclusions.filter((c) => c === 'stopped').length;
  if (stopped) parts.push(`stopped ${stopped}`);
  return `${r.issue} ${parts.length ? parts.join(', ') : 'no runs'}`;
}

/**
 * The R9.1 run statistics: every listed Issue's strip was read, every run shows a known
 * conclusion, no run stopped by its closed Issue is shown as a failure, and each Runs tile bucket
 * equals the strips' tally. Stopped runs have no bucket of their own and no rule says where they
 * are counted, only that they are not counted as failed (Proposal R9.76): the other buckets may
 * together exceed their tally by at most the number of stopped runs. A mismatch names each
 * Issue's counts, the Issues read in part and whether the tile called its counts a lower bound.
 */
export function checkRunStats(reads: StripRead[], tile: RunsTile): void {
  const notRead = reads.filter((r) => r.notRead !== undefined);
  check(
    !notRead.length,
    'R9.1',
    "every listed Issue's run strip read (the run statistics are compared with their tally)",
    () =>
      `not read: ${listWithin(
        notRead.map((r) => `${r.issue} (${r.notRead})`),
        DETAIL_MAX,
        'Issues',
      )}; this is a gap in the harness's evidence, so the Runs tile was not compared; check that these Issue elements and their run strips render and can be opened (R9.19)`,
  );
  const tally = new Map<string, number>();
  for (const r of reads) for (const c of r.conclusions) tally.set(c, (tally.get(c) ?? 0) + 1);
  const unknown = [...tally.keys()].filter((c) => c.startsWith('unknown:'));
  check(!unknown.length, 'R9.1', 'each listed run to show its conclusion', unknown.join(' | '));
  const stoppedRows = reads.flatMap((r) => (r.stoppedAsFailure ?? []).map((row) => `${r.issue} ${quote(row)}`));
  check(
    !stoppedRows.length,
    'R9.1',
    'no run stopped because its Issue was closed to be shown as a failure (R9.76)',
    () => listWithin(stoppedRows, DETAIL_MAX, 'rows'),
  );
  const stopped = tally.get('stopped') ?? 0;
  // How many runs the buckets judged so far hold above their tally; only stopped runs may be there.
  let excess = 0;
  const part = reads.filter((r) => r.part !== undefined);
  for (const [name, , names] of RUN_BUCKETS) {
    const want = names.reduce((n, c) => n + (tally.get(c) ?? 0), 0);
    const got = tile.counts[name];
    if (want || got !== undefined) {
      const extra = (got ?? 0) - want;
      const spare = name === 'failed' ? 0 : stopped - excess;
      check(
        extra >= 0 && extra <= spare,
        'R9.1',
        `the run statistics to show ${want} ${name} (from the listed Issues' run strips)`,
        () => {
          const elsewhere =
            name === 'failed'
              ? `${stopped} stopped run(s), never counted as failed (R9.76)`
              : `${stopped} stopped run(s) may be counted in buckets other than failed (R9.76), ${excess} of them in the buckets judged before this one`;
          const detail = [
            ...(stopped ? [elsewhere] : []),
            `strips: ${listWithin(reads.map(stripCounts), DETAIL_MAX, 'Issues')}`,
            `read in part: ${part.length ? listWithin(part.map((r) => `${r.issue} (${r.part})`), DETAIL_MAX, 'Issues') : 'none'}`,
            `the tile ${tile.lowerBound ? 'says' : 'does not say'} its counts are a lower bound`,
            part.length
              ? `this is a gap in the harness's evidence for the Issues read in part, not a Dashboard miscount`
              : "next: compare the named Issues' run lists on GitHub with the tile, to decide whether gh-nibfin or R9.1/R9.2 needs a change",
          ];
          return `${got} (tile: ${quote(tile.text)}); ${detail.join('; ')}`;
        },
      );
      excess += extra;
    }
  }
}

// ---- Pending resolution states (Proposal R9.52–R9.56, R9.1) ----------------------

/** The Dashboard's three states of an Issue with `pending` (R9.52): 自動排除中, 等你選擇, 需要你處理. */
export type ResolutionState = 'auto' | 'choose' | 'handle';

/**
 * The state a resolution record gives (R4.49, R9.52): no record yet is 自動排除中, options
 * are 等你選擇, next steps are 需要你處理, and a record with neither gives no state.
 */
export function stateOfRecord(r: ResolutionRecord | undefined): ResolutionState | undefined {
  if (!r) return 'auto';
  if (r.options.length > 0) return 'choose';
  if (r.nextSteps) return 'handle';
  return undefined;
}

/** Terms that each name exactly one state. No rule fixes the wording, so they are loose. */
export const STATE_TERMS: Record<ResolutionState, RegExp> = {
  auto: /自動排除中|\brepairing\b|\bauto[\s-]?repair\w*|\bresolving automatically\b|\bauto[\s-]?resolv\w*/i,
  choose: /等你選擇|\bchoose\b|\byour choice\b|\bwaiting for your decision\b/i,
  handle: /需要你處理|\bneeds your action\b|\baction needed\b|\bact\b/i,
};

/** The single state an element's text names, or undefined when it names none or more than one. */
export function shownState(text: string): ResolutionState | undefined {
  const named = (Object.keys(STATE_TERMS) as ResolutionState[]).filter((s) => STATE_TERMS[s].test(text));
  return named.length === 1 ? named[0] : undefined;
}

/** One read of an Issue's element: whether it was drawn and readable, its text and the texts of its links. */
export interface ElementRead {
  /** False when the element is not drawn or could not be read. */
  present: boolean;
  text: string;
  /** The visible texts of the `a` elements inside the element. */
  linkTexts: string[];
}

/** What an element shows of its resolution: the R9.52 state and the separate R9.2 `pending` marker. */
export interface ShownResolution {
  /** The single state named, or undefined when none or several are. */
  state: ResolutionState | undefined;
  /** Whether any state term is shown, so several terms are not read as none. */
  anyState: boolean;
  /** Whether the word `pending` is shown outside the element's links. */
  pendingMarker: boolean;
  /** The text judged: the element's text without its link texts, whitespace collapsed. */
  judged: string;
}

const PENDING_WORD = /\bpending\b/i;

/**
 * The resolution state and `pending` marker an element shows. Each link text is removed from
 * the element's text once before judging, so a link's wording (such as "pending comment of
 * #7", a link to the record) never reads as a state or as the marker.
 */
export function shownResolution(r: ElementRead): ShownResolution {
  let judged = r.text;
  for (const l of r.linkTexts) if (l.trim()) judged = judged.replace(l, ' ');
  judged = judged.replace(/\s+/g, ' ').trim();
  return {
    state: shownState(judged),
    anyState: Object.values(STATE_TERMS).some((t) => t.test(judged)),
    pendingMarker: PENDING_WORD.test(judged),
    judged,
  };
}

/**
 * Whether an element shows its `pending` removed (R9.54): it is drawn and shows neither a
 * state of R9.52 nor the `pending` marker of R9.2. A missing or empty element never does.
 */
export function resolutionCleared(r: ElementRead): boolean {
  if (!r.present || !r.text.trim()) return false;
  const s = shownResolution(r);
  return !s.anyState && !s.pendingMarker;
}

const STATE_LABEL: Record<ResolutionState, string> = { auto: '自動排除中', choose: '等你選擇', handle: '需要你處理' };

/** What a read shows of the resolution, for messages: the state, the marker, or that the element is missing. */
export function resolutionShown(r: ElementRead): string {
  if (!r.present) return 'no element drawn';
  if (!r.text.trim()) return 'an empty element';
  const s = shownResolution(r);
  const parts: string[] = [];
  if (s.state) parts.push(`state ${STATE_LABEL[s.state]}`);
  else if (s.anyState) parts.push('several state terms');
  if (s.pendingMarker) parts.push('the pending marker');
  return parts.length ? parts.join(' and ') : 'no state and no pending marker';
}

/** A read with what it shows and a quote of the text judged. */
const readText = (r: ElementRead) =>
  `${resolutionShown(r)}${r.present ? `: ${quote(shownResolution(r).judged, 200)}` : ''}`;

/** The labels read from GitHub after the window, with the decision state (see `decisionStateText`); or why they could not be read. */
export type GithubRead = { labels: string[]; state?: string } | { unreadable: string };
/** What the Dashboard server's served data says of one Issue (see `servedIssue`). */
export type ServedIssue = { listed: false } | { listed: true; labels?: string[]; pending?: boolean };
/**
 * The Dashboard server's data for the fixture, read through the page's own status read (the page
 * keeps its session, so the one-time proof of R9.26 is never sent again), with the trigger of that
 * read and its time; or why it could not be read, with the newest earlier passive read.
 */
export type ServerRead =
  | { trigger: string; at: number; issue: ServedIssue }
  | { unreadable: string; trigger: string; lastPassive?: string };
/** One more read of the original page after the window, with its update marker and time. */
export interface LateRead {
  marker: string;
  read: ElementRead;
  at: number;
}

const isoAt = (t: number) => new Date(t).toISOString();

/**
 * Where a `pending` removal the page did not show within its window was lost (R1.14): one
 * verdict line, then the reads it rests on. GitHub is judged first, then the server's data (a
 * fresh page that draws no element for the fixture is unreadable, not a pending shown),
 * and only when both have the change is the original page named. When the original page's
 * extra read shows the change, `late` is added; the window has still failed.
 */
export function postDecisionVerdict(x: { github: GithubRead; server: ServerRead; late: LateRead; dialog?: string }): string {
  const { github, server, late } = x;
  let verdict: string;
  if ('unreadable' in github) verdict = `unreadable: GitHub read failed: ${github.unreadable}`;
  else if (github.labels.includes('pending')) verdict = 'GitHub still had pending';
  else if ('unreadable' in server) verdict = `unreadable: ${server.unreadable}`;
  else if (!server.issue.listed) verdict = 'unreadable: the Dashboard server\'s data does not list the Issue';
  else if (servedPending(server.issue) === true) verdict = 'server data still has pending';
  else if (servedPending(server.issue) === undefined)
    verdict = 'unreadable: the Dashboard server\'s data lists the Issue with neither labels nor pending';
  else verdict = 'server data cleared it but the original page did not redraw';
  const how = (t: string) => `the Dashboard server's data, read through the page's own status read (${t})`;
  const reads = [
    'unreadable' in github
      ? `GitHub labels unreadable: ${github.unreadable}`
      : `GitHub labels after the window: ${github.labels.length ? github.labels.join(', ') : 'none'}${github.state === undefined ? '' : `; ${github.state}`}`,
    'unreadable' in server
      ? `${how(server.trigger)} unreadable: ${server.unreadable}${server.lastPassive === undefined ? '' : `; newest earlier read: ${server.lastPassive}`}`
      : `${how(server.trigger)} at ${isoAt(server.at)}: ${servedIssueText(server.issue)}`,
    `original page (${late.marker}) at ${isoAt(late.at)}: ${readText(late.read)}`,
  ];
  if (x.dialog) reads.push(x.dialog);
  if (resolutionCleared(late.read))
    reads.push(`late: the original page showed the change only at ${isoAt(late.at)}, after the 90 s window`);
  return [`verdict: ${verdict}`, ...reads].join('; ');
}

/** Whether a served Issue has `pending`: its `pending` field, else its labels; undefined when it gives neither. */
function servedPending(i: Extract<ServedIssue, { listed: true }>): boolean | undefined {
  return i.pending ?? (i.labels ? i.labels.includes('pending') : undefined);
}

export function servedIssueText(i: ServedIssue): string {
  if (!i.listed) return 'the Issue is not listed';
  const p = servedPending(i);
  return `listed, labels ${i.labels ? i.labels.join(', ') || 'none' : 'not given'}, pending ${p === undefined ? 'not given' : p ? 'yes' : 'no'}`;
}

/**
 * Issue `number` as a `status -R --json` document lists it (`issues[]` with `number`, `labels` and
 * `pending`): not listed, or its labels and `pending` when the document gives them.
 */
export function servedIssue(doc: unknown, number: number): ServedIssue {
  const issues = fieldAt(doc, ['issues']);
  const issue = Array.isArray(issues) ? issues.find((i) => fieldAt(i, ['number']) === number) : undefined;
  if (!issue) return { listed: false };
  const labels = fieldAt(issue, ['labels']);
  const pending = fieldAt(issue, ['pending']);
  return {
    listed: true,
    ...(Array.isArray(labels)
      ? {
          labels: labels.flatMap((l) => {
            const name = typeof l === 'string' ? l : fieldAt(l, ['name']);
            return typeof name === 'string' ? [name] : [];
          }),
        }
      : {}),
    ...(typeof pending === 'boolean' ? { pending } : {}),
  };
}

/** The buttons a next-steps dialog may offer (R9.55): closing it, or resume. */
export const HANDLE_BUTTONS = /^\s*(close|cancel|done|dismiss|resume|關閉|取消|完成)\b/i;

const RECORD_WORDS_EN =
  /(?<![\p{L}\d])(?:run records?|run logs?|execution logs?|logs?|records?|job|view|open|show|see|for|of|the)(?![\p{L}\d])/giu;
const RECORD_WORDS_CJK = /執行紀錄|執行記錄|紀錄|記錄|日誌|工作|查看|檢視|開啟|打開/g;
const RECORD_SEPARATORS = /[\s·•|:#\-–—…/()[\],.、：（）「」]/g;

/**
 * Whether a dialog button is the run-record opener R9.53 requires (R4.59 labels the run record by
 * its job id): the name carries the record's job id (its first 8 characters will do), or, when the
 * record names none, an explicit `job <hex>`/`工作 <hex>` form; and nothing but record wording
 * (log, record, job, view, open, ...) and separators is left once the id is removed. Any other word
 * (run, re-, execute, stop, retry, ...) makes it an action, which R9.55 forbids.
 */
export function isRunRecordOpener(name: string, job?: string): boolean {
  let rest = name;
  if (job) {
    const ids = [job, job.slice(0, 8)];
    if (!ids.some((id) => name.toLowerCase().includes(id.toLowerCase()))) return false;
    for (const id of ids) rest = rest.replace(new RegExp(escapeRe(id), 'gi'), ' ');
  } else {
    if (!/(?:\bjob|工作)\s*[#:]?\s*[0-9a-f][0-9a-f-]{7,}/i.test(name)) return false;
    rest = rest.replace(/(?<![\p{L}\d])[0-9a-f][0-9a-f-]{7,}/giu, ' ');
  }
  return !rest.replace(RECORD_WORDS_EN, ' ').replace(RECORD_WORDS_CJK, ' ').replace(RECORD_SEPARATORS, '');
}

/** The dialog's button names that are actions rather than closing, resuming or opening the run record (R9.55). */
export function nextStepActions(buttonNames: string[], job?: string): string[] {
  return buttonNames.filter((x) => !HANDLE_BUTTONS.test(x) && !isRunRecordOpener(x, job));
}

/** What the 「排除」 dialog showed after the decision was submitted, as read once before it was closed. */
export interface DialogAfter {
  /** When the dialog was first seen closed. */
  closedAt?: number;
  /** Whether the dialog was visible at the last read; undefined when that could not be read. */
  visible?: boolean;
  step?: string;
  heading?: string;
  /** The texts of its status, alert and progressbar elements. */
  status: string[];
  buttons?: string[];
  text?: string;
}

/** The dialog's state after the submit click, for the R9.54 failures (Proposal R1.14). */
export function dialogAfterSubmit(x: DialogAfter): string {
  const closed = x.closedAt === undefined ? '' : `closed at ${isoAt(x.closedAt)}`;
  if (x.visible === false || (x.visible === undefined && closed))
    return `dialog after submit: ${closed || 'closed'}`;
  if (x.visible === undefined) return 'dialog after submit: its state could not be read';
  return [
    `dialog after submit: still open on step ${x.step === undefined ? 'none shown' : quote(x.step, 120)}`,
    `heading ${x.heading === undefined ? 'none' : quote(x.heading, 120)}`,
    `progress/read-back/error texts ${x.status.length ? x.status.map((t) => quote(t, 160)).join(', ') : 'none'}`,
    shownButtons(x.buttons),
    `text ${x.text === undefined ? 'unreadable' : quote(x.text, 300)}`,
  ].join(', ');
}

/** How opening a collapsed Issue row went: not tried (none was collapsed), opened, or the click failed. */
export type RowOpening = 'not tried' | 'opened' | 'click failed';

/**
 * The R9.53 message for a 「排除」 control that is missing from an Issue's element: whether the
 * element was drawn and was a collapsed row, how opening it went, the buttons shown afterwards
 * and the resolution state the element shows.
 */
export function repairControlMissing(x: {
  where: string;
  drawn: boolean;
  collapsed: boolean;
  opened: RowOpening;
  buttons: string[] | undefined;
  state: string;
  /** The page's session outcome, the write access it shows, whether it was loading and its view. */
  session?: string;
  writeAccess?: string;
  loading?: string;
  view?: string;
}): string {
  const el = !x.drawn ? 'the element was not drawn' : x.collapsed ? 'the element was a collapsed row' : 'the element was not a collapsed row';
  return [
    `expected a 「排除」 button in ${x.where}; observed none`,
    el,
    `opening it: ${x.opened}`,
    shownButtons(x.buttons),
    `state shown: ${x.state}`,
    ...(x.session === undefined ? [] : [`session: ${x.session}`]),
    ...(x.writeAccess === undefined ? [] : [`write access: ${x.writeAccess}`]),
    ...(x.loading === undefined ? [] : [`loading: ${x.loading}`]),
    ...(x.view === undefined ? [] : [`view: ${x.view}`]),
  ].join('; ');
}

export interface LabelEvent {
  event: string;
  created_at: string;
  label?: { name: string };
}

/** The time of the most recent `labeled pending` event while the Issue has `pending`, else undefined. */
export function latestPending(labels: string[], events: LabelEvent[]): number | undefined {
  return labels.includes('pending') ? labelAddedAt(events, 'pending') : undefined;
}

/** How far before the label Nibfin may write its pending comment (nibfin-core#777 writes the comment first). */
export const PENDING_SKEW_MS = 60_000;
/** How far behind GitHub the Dashboard may be: R9.24 polls at most every 60 s, plus a margin. */
export const LAG_MS = 90_000;

const lastWrite = (c: Comment) => Math.max(time(c.created_at), time(c.updated_at));

/**
 * Whether the Issue's latest `pending` is Nibfin's: a `pending` comment written or updated
 * no earlier than `PENDING_SKEW_MS` before the most recent `labeled pending` event. A
 * harness-added `pending` (fixture D) has no such comment.
 */
export function nibfinPending(labels: string[], events: LabelEvent[], comments: Comment[]): boolean {
  const at = latestPending(labels, events);
  if (at === undefined) return false;
  return comments.some((c) => PENDING_MARKER.test(markerOf(c.body) ?? '') && lastWrite(c) >= at - PENDING_SKEW_MS);
}

/**
 * Why an Issue may not show 自動排除中 when read at `readAt`, or undefined when it may: it
 * has `pause`, its latest `pending` is not Nibfin's, or a record written after that
 * `pending` is older than the Dashboard's lag. Records from before it are ignored.
 */
export function autoProblem(
  issue: { labels: string[] },
  events: LabelEvent[],
  comments: Comment[],
  readAt: number,
): string | undefined {
  if (issue.labels.includes('pause')) return 'it has pause';
  const at = latestPending(issue.labels, events);
  if (at === undefined) return `it has no pending label with a labeled event (labels [${issue.labels.join(', ')}])`;
  const since = new Date(at).toISOString();
  if (!nibfinPending(issue.labels, events, comments))
    return `no Nibfin pending comment was written for its pending added at ${since}`;
  const r = resolutionRecord(comments, at);
  if (r && r.at <= readAt - LAG_MS)
    return `its resolution record ${r.url} (written ${new Date(r.at).toISOString()}) is more than ${LAG_MS / 1000} s older than the read at ${new Date(readAt).toISOString()}`;
  return undefined;
}

/** Whether an Issue may show 自動排除中 when read at `readAt` (see `autoProblem`). */
export function autoEligible(
  issue: { labels: string[] },
  events: LabelEvent[],
  comments: Comment[],
  readAt: number,
): boolean {
  return autoProblem(issue, events, comments, readAt) === undefined;
}

/** R9.1's expected needs-intervention Issues: the held ones minus those shown as 自動排除中 and eligible (R9.52). */
export function needsExpected<T extends { html_url: string }>(held: T[], autoShownEligible: T[]): T[] {
  const out = new Set(autoShownEligible.map((i) => i.html_url));
  return held.filter((i) => !out.has(i.html_url));
}

/** Text for loose comparison: no markdown emphasis or code marks, whitespace collapsed, lower case. */
export const normalText = (t: string) => t.replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Whether `text` shows `cause`: its first 20 characters (the Dashboard may shorten the rest). */
export function causeShown(text: string, cause: string): boolean {
  const c = normalText(cause);
  if (!c) return false;
  return normalText(text).includes(c.slice(0, Math.min(20, c.length)));
}

/** The loose next-steps heading list of `scenarios/lib/resolution.ts`. */
const NEXT_STEPS_HEADING = /後續建議|下一步|建議步驟|後續步驟|next[\s-]*steps?|follow[\s-]*up|advice/i;
const plainLine = (line: string) =>
  line
    .replace(/^[\s>#*_-]+/, '')
    .replace(/\*\*|__/g, '')
    .replace(/^\d+\s*[.)、:：]\s*/, '')
    .trim();

/** Whether a line is a heading, and its text: a markdown heading, a wholly bold line, or a label ending in a colon. */
function headingText(line: string): string | undefined {
  const t = line.trim();
  if (/^#{1,6}\s/.test(t) || /^\*\*[^*]+\*\*[:：]?$/.test(t))
    return plainLine(t)
      .replace(/[:：]$/, '')
      .trim();
  const m = /^([^:：]{1,30}?)\s*[:：]\s*$/.exec(plainLine(t));
  return m ? (m[1] ?? '').trim() : undefined;
}

/** The plain lines under a record's next-steps heading (R4.46), numbering and list marks removed. */
export function nextStepLines(body: string): string[] {
  const out: string[] = [];
  let inNext = false;
  for (const line of withoutHtmlComments(body).split(/\r?\n/)) {
    if (!line.trim() || /^\s*(```|~~~)/.test(line)) continue;
    const h = headingText(line);
    if (h !== undefined) {
      inNext = NEXT_STEPS_HEADING.test(h);
      continue;
    }
    const field = /^([^:：]{1,30}?)\s*[:：]\s*(.+)$/.exec(plainLine(line));
    if (!inNext && field && NEXT_STEPS_HEADING.test(field[1] ?? '')) {
      out.push((field[2] ?? '').trim());
      continue;
    }
    if (inNext) {
      const t = plainLine(line);
      if (t) out.push(t);
    }
  }
  return out;
}

/** An option's text without its recommendation mark, for matching what the dialog shows. */
export const optionLabel = (text: string) =>
  text
    .replace(/[（(【[]\s*(建議|推薦|recommended|recommendation)\s*[)）】\]]/gi, '')
    .replace(/\s*[-—–:：]?\s*(建議|推薦|recommended)\s*$/i, '')
    .trim();

/**
 * The option number a dialog choice names: a leading number ("2", "Option 2", "選項 2"),
 * else the option whose label's first 20 characters the choice shows; undefined otherwise.
 */
export function optionOfChoice(name: string, options: { n: number; text: string }[]): number | undefined {
  const lead = /^\s*(?:option|選項)?\s*(\d+)\b/i.exec(name);
  if (lead && options.some((o) => o.n === Number(lead[1]))) return Number(lead[1]);
  return options.find((o) => causeShown(name, optionLabel(o.text)))?.n;
}

/** The option number a decision comment names: `option=N` in its marker, else a text that is only a number. */
export function decisionOption(body: string): number | undefined {
  const marked = /<!--\s*nibfin:[^>]*\boption\s*[=:]\s*(\d+)/i.exec(body);
  if (marked) return Number(marked[1]);
  const text = withoutHtmlComments(body).trim();
  const only = /^(?:option|選項)?\s*(\d+)$/i.exec(text);
  return only ? Number(only[1]) : undefined;
}

// ---- The 等你選擇 dialog (Proposal R9.54, R4.51) -----------------------------------

/**
 * The name of a dialog choice that lets the person reply in their own words instead of
 * picking an option (R4.51). No rule fixes the wording, so it is loose.
 */
export const OWN_WORDS =
  /自己的話|自行輸入|自訂|其他|\bown words\b|\bin your (own )?words\b|\bother\b|\bcustom\b|free[- ]?text|\bwrite (a|your own) (reply|answer)\b/i;

const CONTROL_ROLES = ['button', 'textbox', 'searchbox', 'radio', 'option', 'checkbox', 'combobox', 'switch'];

/**
 * Every control line of a `Locator.ariaSnapshot()`, in order, as `role "name"`, or
 * `role (unnamed)` when the control has no name. Failure messages name a dialog's controls with it.
 */
export function controlsFromAriaSnapshot(snapshot: string): string[] {
  const out: string[] = [];
  for (const line of snapshot.split('\n')) {
    const m = /^\s*-\s+([a-z]+)(?:\s+"([^"]*)")?/.exec(line);
    if (!m || !CONTROL_ROLES.includes(m[1] as string)) continue;
    out.push(m[2] === undefined ? `${m[1]} (unnamed)` : `${m[1]} "${m[2]}"`);
  }
  return out;
}

/** The index of the single choice that is the own-words entry (named as `OWN_WORDS`, matching no option), else undefined. */
export function ownWordsIndex(choices: { name: string }[], r: Pick<ResolutionRecord, 'options'>): number | undefined {
  const found = choices
    .map((ch, i) => ({ ch, i }))
    .filter(({ ch }) => OWN_WORDS.test(ch.name) && optionOfChoice(ch.name, r.options) === undefined);
  return found.length === 1 ? found[0]?.i : undefined;
}

/** What the 等你選擇 dialog shows, as `chooseDialogProblems` judges it. */
export interface ChooseView {
  /** The dialog's text. */
  text: string;
  /** Each radio (or option, when there is no radio) with its accessible name and whether it is selected. */
  choices: { name: string; checked: boolean }[];
  /** How many text fields the dialog shows. */
  textboxes: number;
  /** The dialog's controls, from `controlsFromAriaSnapshot`. */
  controls: string[];
}

const quoteText = (t: string, max = 300) => `"${t.replace(/\s+/g, ' ').trim().slice(0, max)}"`;

/**
 * R9.54's checks on the 等你選擇 dialog of Issue `n`: it lists the record's options (one
 * extra choice is allowed when it is the own-words entry), shows each option, preselects
 * only the recommended one, and offers a way to reply in the person's own words (a text
 * field or an own-words choice). One entry per check, passing or not.
 */
export function chooseDialogProblems(
  view: ChooseView,
  r: Pick<ResolutionRecord, 'options' | 'recommended' | 'url' | 'body'>,
  n: number,
): { rule: 'R9.54'; ok: boolean; message: string }[] {
  const out: { rule: 'R9.54'; ok: boolean; message: string }[] = [];
  const add = (ok: boolean, message: string) => out.push({ rule: 'R9.54', ok, message });
  const dlg = quoteText(view.text);
  const own = ownWordsIndex(view.choices, r);
  const count = view.choices.length;
  add(
    count === r.options.length || (count === r.options.length + 1 && own !== undefined),
    `the 「排除」 dialog of #${n} lists ${count} choices, not the record's ${r.options.length}; dialog: ${dlg}`,
  );
  for (const o of r.options)
    add(
      causeShown(view.text, optionLabel(o.text)),
      `the 「排除」 dialog of #${n} does not show option ${o.n} "${briefRecord(o.text, 80)}"; dialog: ${dlg}`,
    );
  const checked = view.choices
    .map((ch, i) => ({ ch, i }))
    .filter(({ ch }) => ch.checked)
    .map(({ ch, i }) => optionOfChoice(ch.name, r.options) ?? -(i + 1));
  if (r.recommended === undefined)
    add(false, `the record ${r.url} of #${n} marks no option as recommended: ${briefRecord(r.body)}`);
  else
    add(
      checked.length === 1 && checked[0] === r.recommended,
      `the 「排除」 dialog of #${n} preselects ${checked.length ? checked.map((x) => (x > 0 ? `option ${x}` : `choice ${-x} (no option matched)`)).join(', ') : 'nothing'}, not the recommended option ${r.recommended}`,
    );
  add(
    view.textboxes > 0 || own !== undefined,
    `the 「排除」 dialog of #${n} offers no way to reply in your own words (R4.51); controls: ${view.controls.join(', ') || 'none'}; dialog: ${dlg}`,
  );
  return out;
}

/**
 * Whether a comment body holds an own-words reply verbatim (R9.54, R4.51): with Nibfin's
 * hidden markers removed, CRLF read as LF and outer whitespace trimmed, it equals the
 * trimmed reply. Any other added or changed text does not match.
 */
export function ownWordsComment(body: string, reply: string): boolean {
  const text = body
    .replace(/<!--\s*nibfin:[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  return text === reply.replace(/\r\n/g, '\n').trim();
}

/**
 * The latest `pending` comment by last write and the upper-snake cause codes it holds, such as
 * `STAGE_HOST_MEMORY_LOW` (Proposal R4.3, R1.14); undefined when there is no `pending` comment.
 */
export function pendingCause(comments: Comment[]): { url: string; codes: string[] } | undefined {
  const latest = comments
    .filter((c) => PENDING_MARKER.test(markerOf(c.body) ?? ''))
    .sort((a, b) => lastWrite(a) - lastWrite(b) || a.id - b.id)
    .at(-1);
  return latest && { url: latest.html_url, codes: causeCodes(latest.body ?? '') };
}

/**
 * Why R9.54 was not exercised on a product-decision fixture whose finished record has no
 * options: the fixture stopped for some other cause, named from its latest `pending` comment
 * together with the record's class and URL (R1.14).
 */
export function decisionStopNotExercised(
  f: { name: string; n: number },
  r: ResolutionRecord,
  comments: Comment[],
): string {
  const p = pendingCause(comments);
  const cause = !p
    ? 'no pending comment'
    : p.codes.length
      ? `pending cause ${briefRecord(p.codes.join(', '), 120)} (${p.url})`
      : `no cause code in its latest pending comment (${p.url})`;
  const cls = RESOLUTION_CLASSES.find((x) => x.id === r.class)?.name ?? 'no class';
  return `the ${f.name} fixture #${f.n} stopped with ${cause}, and its finished record ${r.url} is classed ${cls} with no options${r.nextSteps ? ' (it gives next steps)' : ''}, so the 等你選擇 dialog was not run`;
}

/** A fixture's Issue element was not found in the view `where` describes (its update marker and refreshes). */
export function elementMissing(f: { name: string; n: number; title: string }, where: string): string {
  return `the ${f.name} fixture #${f.n}'s element "${briefRecord(f.title, 120)}" was not found in the ${where}`;
}

/** The image this host's nibfin-host runs, as `gh nibfin status -R <repo> --json` reports it. */
export interface StatusImage {
  /** The image reference; absent when nibfin-host names none. */
  ref?: string;
  /** The text of the error that kept nibfin-host from being read. */
  error?: string;
}

/**
 * Reads `host.nibfinHost.image` of a `status -R --json` document, with the host's error. It never
 * walks the rest of the document, so `latestImage.ref` (the newest released image) cannot stand in
 * for the image that runs.
 */
export function statusImage(status: unknown): StatusImage {
  const ref = fieldAt(status, ['host', 'nibfinHost', 'image']);
  const error = [
    ['host', 'nibfinHost', 'error'],
    ['nibfin', 'hostError'],
  ]
    .map((path) => fieldAt(status, path))
    .find(given);
  return {
    ...(typeof ref === 'string' && ref ? { ref } : {}),
    ...(given(error) ? { error: errorText(error) } : {}),
  };
}

/** The first 12 hex characters after `sha256:` in an image reference or digest, as the views show them. */
export function digestHex12(refOrDigest: string): string | undefined {
  const m = /sha256:([0-9a-f]{12})/i.exec(refOrDigest);
  return m?.[1]?.toLowerCase();
}

const IMAGE_TEXT = /[\w.\-/:]*@?sha256:[0-9a-f]{7,64}/gi;

/**
 * Names the image text a view shows: every image reference or digest found, or, when there is
 * none, the text that starts at the first "image" word (such as "Image Reading the host…" or
 * "Image Unknown"), so a failure says what the view showed instead.
 */
export function shownImageText(pageText: string): string {
  const found = [...new Set(pageText.match(IMAGE_TEXT) ?? [])];
  if (found.length) return listWithin(found, 300, 'image texts');
  const at = pageText.search(/\bimage\b/i);
  return at < 0 ? 'no image or digest text found' : `no image or digest text found, near ${quote(pageText.slice(at), 120)}`;
}

/** How a status image reads in a failure: its reference, or that there is none with the host's error. */
export function describeStatusImage(s: StatusImage): string {
  if (s.ref) return s.ref;
  return `no image${s.error ? ` (error ${quote(s.error, 200)})` : ''}`;
}

/**
 * Every problem with the repo view's image (Proposal R9.15) judged against the image
 * `status --json` reports and the digest provisioning recorded. The display problem and the
 * agreement problem are both evaluated, so neither hides the other. The view is expected to
 * show the status image; the provisioning digest is used only when status names no digest.
 */
export function repoImageProblems(o: { shown: string; status: StatusImage; provisioned: string }): string[] {
  const problems: string[] = [];
  const statusHex = o.status.ref ? digestHex12(o.status.ref) : undefined;
  const provisionedHex = o.provisioned ? digestHex12(o.provisioned) : undefined;
  const provisioned = o.provisioned || 'no image digest (the provisioning fact is missing)';
  const status = describeStatusImage(o.status);
  const expected = statusHex ?? provisionedHex;
  if (!expected)
    problems.push(
      `no image to look for in the repo view: status --json reports ${status}; provisioning recorded ${provisioned}`,
    );
  else if (!o.shown.toLowerCase().includes(expected))
    problems.push(
      `the repo view shows ${shownImageText(o.shown)}; status --json reports ${status}; provisioning recorded ${provisioned}`,
    );
  if (!statusHex || statusHex !== provisionedHex)
    problems.push(`status --json reports ${status} for this host's nibfin-host, provisioning recorded ${provisioned}`);
  return problems;
}

// ---- The repo view's dependency graph by accessible name (Proposal R9.3) -------------

/** A fixture Issue as the R9.3 graph check knows it. */
export interface GraphFixture {
  key: FixtureKey;
  /** Its repository as `owner/name`; an Issue is told by repository and number together. */
  repo: string;
  number: number;
  title: string;
  /** Its `html_url`, which the Issue link in its node points to. */
  url: string;
  /** The fixtures it is blocked by. */
  blockedBy: FixtureKey[];
  closed: boolean;
}

/** The fixtures `FIXTURES` sets up, with the repository, number, title and URL of each created Issue. */
export function graphFixtures(
  issues: Record<Exclude<FixtureKey, 'E'>, { repo: string; number: number; title: string; html_url: string }>,
): GraphFixture[] {
  return FIXTURES.map((spec) => {
    const i = issues[spec.key as Exclude<FixtureKey, 'E'>];
    return {
      key: spec.key,
      repo: i.repo,
      number: i.number,
      title: i.title,
      url: i.html_url,
      blockedBy: spec.blockedBy,
      closed: !!spec.closed,
    };
  });
}

/** The fixtures of the graph and the repository (`owner/name`) the repo view shows. */
export interface GraphIssues {
  fixtures: GraphFixture[];
  viewed: string;
}

/** The Issues and numbers a name or a text mentions (see `readName`). */
export interface NameReading {
  /** Whether it writes any Issue as `#n`; its other numbers are then plain numbers, such as a count. */
  hashed: boolean;
  /** The Issues mentioned, in order; `null` is an Issue that is no fixture. */
  issues: (GraphFixture | null)[];
  /** The whole numbers not written as `#n`, in order. Without any `#n`, `issues` reads these same numbers. */
  numbers: number[];
}

/**
 * `text` without any fixture's full title (case-insensitive, not followed by a word character,
 * longest first) and without the `[e2e #298]` tag a shortened title leaves, so neither a title nor
 * a number inside one is ever read as naming an Issue.
 */
export function withoutTitles(text: string, fixtures: GraphFixture[]): string {
  let rest = text;
  for (const { title } of [...fixtures].sort((a, b) => b.title.length - a.title.length))
    if (title) rest = rest.replace(new RegExp(`${escapeRe(title)}(?!\\w)`, 'gi'), ' ');
  return rest.replace(/\[e2e #298\]/gi, ' ');
}

/**
 * Reads which Issues `name` mentions, by repository and number:
 * - titles are removed first (see `withoutTitles`);
 * - `owner/repo#n` and `repo#n` are that repository's Issue, ignoring case;
 * - a bare `#n` is the viewed repository's fixture with that number, else another repository's;
 * - when no Issue is written as `#n`, each whole number is read as a bare Issue number;
 * - digits inside a repository name are never numbers;
 * - any other reference is an unknown Issue.
 */
export function readName(name: string, { fixtures, viewed }: GraphIssues): NameReading {
  const inViewed = (fx: GraphFixture) => sameRepo(fx.repo, viewed);
  const bare = (n: number) =>
    fixtures.find((fx) => fx.number === n && inViewed(fx)) ?? fixtures.find((fx) => fx.number === n) ?? null;
  const qualified = (repo: string, n: number) => {
    const named = fixtures.filter(
      (fx) =>
        fx.number === n &&
        (repo.includes('/') ? sameRepo(repo, fx.repo) : fx.repo.split('/').pop()?.toLowerCase() === repo.toLowerCase()),
    );
    return named.find(inViewed) ?? named[0] ?? null;
  };
  const refs: (GraphFixture | null)[] = [];
  let rest = withoutTitles(name, fixtures).replace(
    /((?:[\w.-]+\/)*[\w.-]+)?#(\d+)(?!\d)/g,
    (_all, prefix: string | undefined, digits: string) => {
      // A prefix of punctuation alone, as in `#1-#2`, is a connector and not a repository.
      refs.push(prefix && /\w/.test(prefix) ? qualified(prefix, Number(digits)) : bare(Number(digits)));
      return ' ';
    },
  );
  const repos = new Set(fixtures.flatMap((fx) => [fx.repo, fx.repo.split('/').pop() as string]).concat(viewed));
  for (const repo of [...repos].sort((a, b) => b.length - a.length))
    rest = rest.replace(new RegExp(`(?<![\\w.-])${escapeRe(repo)}(?![\\w-])`, 'gi'), ' ');
  const numbers = [...rest.matchAll(/\b\d+\b/g)].map((m) => Number(m[0]));
  return refs.length ? { hashed: true, issues: refs, numbers } : { hashed: false, issues: numbers.map(bare), numbers };
}

/** Whether a reading names exactly the Issues `x` and `y`, in either order, and no other number. */
function namesPair(r: NameReading, x: GraphFixture, y: GraphFixture): boolean {
  return (
    x !== y &&
    !(r.hashed && r.numbers.length) &&
    r.issues.every((i) => i === x || i === y) &&
    r.issues.includes(x) &&
    r.issues.includes(y)
  );
}

/**
 * Whether the accessible name `name` names exactly the edge between the two fixtures of `pair`
 * (Proposal R9.3: an edge's name contains the numbers of the dependent and the blocker; their order
 * and the connecting words are free). A name that also mentions a third Issue or another number,
 * such as one naming several edges, is not this edge's.
 */
export function edgeNamesPair(name: string, pair: [GraphFixture, GraphFixture], issues: GraphIssues): boolean {
  return namesPair(readName(name, issues), ...pair);
}

/** One element of the browser's accessibility tree (see `readNames` in views.ts). */
export interface NameEntry {
  role: string;
  /** Its accessible name; '' when it has none. */
  name: string;
  /** The index of its parent in the same list; absent for the root. */
  parent?: number;
  /** A link's target. */
  url?: string;
  /** Whether it is a button or disclosure, or can be focused, expanded or opens a popup. */
  control: boolean;
  /** The browser's id of its DOM node. */
  node?: number;
}

/** Entries that are the document or its text rather than named elements. */
const NOT_ELEMENTS = new Set(['RootWebArea', 'StaticText', 'InlineTextBox']);

/** The collapsed count R9.3 puts in a dependent's marker: how many of its blockers are closed. */
export function closedBlockers(b: GraphFixture, fixtures: GraphFixture[]): GraphFixture[] {
  return fixtures.filter((fx) => fx.closed && b.blockedBy.includes(fx.key));
}

/**
 * The graph's nodes, edges and collapsed markers among the accessibility entries, found by
 * accessible name alone (Proposal R9.3). Each method returns the matching indexes in tree order.
 * - A fixture's node is an element, not a link or heading, whose name mentions that fixture first
 *   and which contains a link to its Issue, as every Issue offers in every view (R9.19). So a
 *   mention, such as a "Waiting on" link or a heading, is never a node.
 * - An edge is an element, not a link or heading, neither a node nor inside one, whose name names
 *   exactly its two Issues.
 * - A dependent's collapsed marker is an element whose own name mentions the dependent, no other
 *   Issue but its closed blockers, and the collapsed count. It is never a node, a holder of a node
 *   or of an open fixture's Issue link, a link or heading, inside a link, or a pause or resume
 *   control or inside one, because pausing needs no confirmation (R9.21).
 * A name without any `#n` that fits both an edge and a marker is the marker on a control and the
 * edge on anything else.
 */
export function graphNames(entries: NameEntry[], issues: GraphIssues) {
  const { fixtures } = issues;
  const readings = entries.map((e) => readName(e.name, issues));
  const above = (i: number): number[] => {
    const out: number[] = [];
    for (let p = entries[i]?.parent; p !== undefined; p = entries[p]?.parent) out.push(p);
    return out;
  };
  const linksTo = (url: string | undefined, fx: GraphFixture) =>
    url === fx.url || !!url?.startsWith(`${fx.url}?`) || !!url?.startsWith(`${fx.url}#`);
  /** The fixtures each element holds a link to. */
  const holds = entries.map(() => new Set<GraphFixture>());
  entries.forEach((e, i) => {
    if (e.role !== 'link') return;
    for (const fx of fixtures) if (linksTo(e.url, fx)) for (const p of above(i)) holds[p]?.add(fx);
  });
  const element = (i: number) => {
    const e = entries[i] as NameEntry;
    return !NOT_ELEMENTS.has(e.role) && !!e.name;
  };
  const plain = (i: number) => element(i) && !['link', 'heading'].includes(entries[i]?.role ?? '');
  const nodeOf = entries.map((_, i) => {
    const first = readings[i]?.issues[0];
    return plain(i) && first && holds[i]?.has(first) ? first : undefined;
  });
  const isNode = (i: number) => nodeOf[i] !== undefined;
  const holdsNode = new Set(entries.flatMap((_, i) => (isNode(i) ? above(i) : [])));
  const pauses = (i: number) => {
    const e = entries[i] as NameEntry;
    return e.control && /\b(pause|resume)\b/i.test(withoutTitles(e.name, fixtures));
  };
  const fitsEdge = (i: number, x: GraphFixture, y: GraphFixture) =>
    plain(i) && ![i, ...above(i)].some(isNode) && namesPair(readings[i] as NameReading, x, y);
  const fitsMarker = (i: number, b: GraphFixture) => {
    if (!plain(i) || isNode(i) || holdsNode.has(i)) return false;
    if ([...(holds[i] ?? [])].some((fx) => !fx.closed)) return false;
    if (above(i).some((p) => entries[p]?.role === 'link') || [i, ...above(i)].some(pauses)) return false;
    const r = readings[i] as NameReading;
    const closed = closedBlockers(b, fixtures);
    const at = r.numbers.indexOf(closed.length);
    if (at < 0) return false;
    // Without any `#n` one of the numbers is the count; the others are the Issues mentioned.
    const mentioned = r.hashed ? r.issues : r.issues.filter((_, k) => k !== at);
    return mentioned.includes(b) && mentioned.every((m) => m === b || (!!m && closed.includes(m)));
  };
  const all = (fits: (i: number) => boolean) => entries.flatMap((_, i) => (fits(i) ? [i] : []));
  return {
    entries,
    readings,
    nodes: (fx: GraphFixture) => all((i) => nodeOf[i] === fx),
    edges: (x: GraphFixture, y: GraphFixture) =>
      all(
        (i) =>
          fitsEdge(i, x, y) &&
          !(!readings[i]?.hashed && entries[i]?.control && [x, y].some((b) => fitsMarker(i, b))),
      ),
    markers: (b: GraphFixture) =>
      all(
        (i) =>
          fitsMarker(i, b) &&
          !(!readings[i]?.hashed && !entries[i]?.control && b.blockedBy.some((k) => {
            const blocker = fixtures.find((fx) => fx.key === k);
            return !!blocker && fitsEdge(i, b, blocker);
          })),
      ),
    /** Whether the entry is a named element that is not the document or its text. */
    element,
  };
}
export type GraphNames = ReturnType<typeof graphNames>;

/** How an R9.3 failure names a fixture's Issue: `#n` in the viewed repository, else `owner/repo#n`. */
export function graphRef(fx: GraphFixture, viewed: string): string {
  return sameRepo(fx.repo, viewed) ? `#${fx.number}` : `${fx.repo}#${fx.number}`;
}

/** How many accessible names an R9.3 failure lists before it counts the rest. */
export const GRAPH_NAMES_MAX = 20;

/** An accessibility entry as a failure writes it: its role and its name, cut to 60 characters. */
export const entryText = (e: NameEntry) => `${e.role} ${quote(e.name, 60)}`;

/**
 * What an R9.3 failure says it found: the accessible names with their roles, those mentioning one
 * of the `expected` Issues first, then the other named elements that are not links or headings,
 * up to `GRAPH_NAMES_MAX` and a count of the rest, or that there were none.
 */
export function namesDetail(graph: GraphNames, expected: GraphFixture[]): string {
  const named = graph.entries.flatMap((e, i) => (graph.element(i) ? [{ e, i }] : []));
  const mentions = ({ i }: { i: number }) => !!graph.readings[i]?.issues.some((x) => !!x && expected.includes(x));
  const listed = [
    ...named.filter(mentions),
    ...named.filter((n) => !mentions(n) && !['link', 'heading'].includes(n.e.role)),
  ];
  if (!listed.length) return 'no accessible names found';
  const shown = listed.slice(0, GRAPH_NAMES_MAX).map(({ e }) => entryText(e));
  const more = listed.length - shown.length;
  return `accessible names found: ${shown.join(', ')}${more ? ` …(${more} more)` : ''}`;
}
