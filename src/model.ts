import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Effort } from './claude.ts';

export interface Config {
  bible: string; // relative to the conference dir
  procedure: string; // relative to the conference dir
  model: string;
  effort: { contribution: Effort; synthesis: Effort; light: Effort };
  quotaBudgetPp: number;
  parallel: number;
  roster: number[] | 'all'; // archetype numbers from the bible
  topLevel: string[] | 'all'; // initial top-level question ids
  rounds: number;
  maxExtraRounds: number;
  maxThreadsPerTopLevel: number;
  slateSize: [number, number];
  research: { setup: number; opening: number; perTurn: number };
  checkpoints: string[]; // any of: setup, openings, each-question
}

const CONFIG_KEYS = ['bible', 'procedure', 'model', 'effort', 'quotaBudgetPp', 'parallel', 'roster', 'topLevel', 'rounds',
  'maxExtraRounds', 'maxThreadsPerTopLevel', 'slateSize', 'research', 'checkpoints'];

export function loadConfig(confDir: string): Config {
  const cfg = JSON.parse(readFileSync(join(confDir, 'conference.json'), 'utf8'));
  const missing = CONFIG_KEYS.filter((k) => !(k in cfg));
  if (missing.length) throw new Error(`conference.json missing keys: ${missing.join(', ')}`);
  return cfg as Config;
}

export type Priority = 'P1' | 'P2' | 'P3';

export interface QNode {
  id: string;
  title: string;
  priority: Priority;
  status: 'open' | 'closed' | 'retired';
  children: QNode[];
}

export interface Archetype {
  n: number;
  slug: string;
  name: string;
  label: string; // short specialty shown beside the persona's surname, e.g. "Natsec"
  description: string;
}

export interface Soul {
  slug: string;
  cluster: string;
  name: string;
  role: string;
  fixed: { background: string; expertise: string; personality: string; interests: string; values: string };
  evolving: Evolving;
}

export interface Evolving {
  positions: { question: string; position: string; confidence: string }[];
  cruxes: string[];
  concerns: string[];
  openQuestions: string[];
  sharpestDisagreement: string;
}

export interface Evidence {
  id: string;
  url: string;
  title: string;
  published: string;
  claim: string;
  excerpt: string;
  read: SourceRead;
  sourceType: SourceType;
  addedBy: string;
  addedAt: string; // step id that added it
}

export type SourceRead = 'full' | 'summary-only';
export type SourceType = 'primary' | 'secondary' | 'tertiary';

export interface NewEvidence {
  key: string;
  url: string;
  title: string;
  published: string;
  claim: string;
  excerpt: string;
  read: SourceRead;
  sourceType: SourceType;
}

// A direct question one persona put to another, tracked across nodes until answered.
export interface DirectQuestion {
  id: number;
  from: string;
  to: string;
  node: string;
  text: string;
  answeredAt: string | null; // step id of the answering turn
}

export interface Nomination {
  by: string;
  at: string;
  action: string;
  target: string;
  proposal: string;
  rationale: string;
}

export interface Turn {
  stepId: string;
  speaker: string;
  round: number;
  turnType: string;
  respondsTo: string[];
  questionsTo: { persona: string; question: string }[];
  text: string;
  withheld: boolean;
}

export interface Consent {
  persona: string;
  decision: 'consent' | 'note' | 'object';
  note: string;
  objection: string;
  proposedText: string;
}

// A text condensed from a longer source and checked for fidelity by reviewers who saw both.
export interface Condensed {
  text: string;
  version: number;
  consents: Consent[];
  dissents: { persona: string; text: string }[];
}

// The attributable items of a summary, kept structured so digests carry them verbatim and reviewers can check
// attributions item by item. Ids ("Q3.1#4") are assigned by the harness.
export interface LedgerItem {
  id: string;
  kind: 'agreement' | 'estimate' | 'open-question' | 'research-priority';
  text: string;
  holders: string[]; // persona slugs: who holds the agreement or estimate, or who raised the question or priority
  strength: string; // agreements only: how strong and among whom
  conditions: string; // conditions a holder attached to accepting it
  supersedes: string[]; // ids of sub-question items this one restates or updates
}

export interface Summary extends Condensed {
  nodeId: string;
  ledger: LedgerItem[];
}

// Reviewer id of the synthesist's fidelity check on a persona's closing statement.
export const FIDELITY_CHECK = 'fidelity-check';

export interface Opening {
  statement: string;
  cruxes: string[];
  interests: { question: string; level: number; why: string }[];
}

export interface FloorRequest {
  by: string;
  node: string;
  reason: string;
}

export interface FinalRecord {
  structure: { id: string; title: string; outline: string };
  html: string;
  version: number;
  consents: Consent[];
  dissents: { persona: string; text: string }[];
  publicationNotes: string;
  retro: string;
}

// Everything the run knows, rebuilt by replaying the step journal on every start.
export interface State {
  confDir: string;
  cfg: Config;
  bible: string;
  procedure: string;
  roster: Archetype[];
  tree: QNode[];
  clusters: Record<string, string>;
  matrix: string;
  souls: Record<string, Soul>;
  updates: Record<string, string[]>;
  research: Record<string, string>;
  evidence: Evidence[];
  openings: Record<string, Opening>;
  digest: string;
  threads: Record<string, Turn[]>;
  folded: Record<string, string[]>; // top-level id -> sub-question ids discussed inside its own thread
  summaries: Record<string, Summary>;
  digests: Record<string, Condensed>; // top-level id -> its summaries condensed for the final stage
  statements: Record<string, Condensed>; // persona slug -> closing statement condensed from its soul doc and update log
  nominations: (Nomination & { id: number; consumed: boolean })[];
  directQuestions: DirectQuestion[];
  drift: Record<string, string>; // persona slug -> the organizer's latest drift reminder (§9)
  floorRequests: FloorRequest[];
  governance: string[];
  final: FinalRecord | null;
}

// "Dr. Lindiwe Sithole-Varga" -> "Varga"
export function surname(fullName: string): string {
  return fullName.trim().split(/[\s-]+/).at(-1)!;
}

// "Varga (Biosecurity)"; just the label before the soul doc exists.
export function displayName(s: State, slug: string): string {
  const a = s.roster.find((r) => r.slug === slug);
  if (!a) throw new Error(`unknown persona ${slug}`);
  const soul = s.souls[slug];
  return soul ? `${surname(soul.name)} (${a.label})` : a.label;
}

export function topLevelOf(id: string): string {
  return id.split('.')[0];
}

const STOPWORDS = new Set(['and', 'or', 'of', 'the', 'a', 'an', 'in', 'for']);

export function slugify(s: string, words = 4): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim().split(/\s+/).filter((w) => !STOPWORDS.has(w)).slice(0, words).join('-');
}

export function parseBible(md: string): { questions: QNode[]; archetypes: Archetype[] } {
  const questions: QNode[] = [];
  const archetypes: Archetype[] = [];
  let inRoster = false;
  for (const line of md.split('\n')) {
    if (line.startsWith('## ')) inRoster = line.startsWith('## Proposed roster');
    const top = line.match(/^### (Q\d+)\. (.+) \((P[123])\)\s*$/);
    if (top) {
      questions.push({ id: top[1], title: top[2], priority: top[3] as Priority, status: 'open', children: [] });
      continue;
    }
    const sub = line.match(/^- (Q\d+(?:\.\d+)+) (.+)$/);
    if (sub) {
      const parent = findNode(questions, sub[1].split('.').slice(0, -1).join('.'));
      if (!parent) throw new Error(`bible: sub-question ${sub[1]} has no parent`);
      parent.children.push({ id: sub[1], title: sub[2], priority: parent.priority, status: 'open', children: [] });
      continue;
    }
    if (inRoster && /^\d+\. \*\*/.test(line)) {
      const arch = line.match(/^(\d+)\. \*\*(.+?)\*\* \[(.+?)\] -- (.+)$/);
      if (!arch) throw new Error(`bible: roster line needs the form "N. **Name** [Label] -- description": ${line}`);
      archetypes.push({ n: Number(arch[1]), slug: slugify(arch[2]), name: arch[2], label: arch[3], description: arch[4] });
    }
  }
  if (!questions.length) throw new Error('bible: no questions found (expected "### Q1. Title (P1)" headings)');
  if (!archetypes.length) throw new Error('bible: no roster archetypes found under "## Proposed roster coverage"');
  const slugs = new Set(archetypes.map((a) => a.slug));
  if (slugs.size !== archetypes.length) throw new Error('bible: archetype names produce duplicate slugs');
  return { questions, archetypes };
}

export function allNodes(tree: QNode[]): QNode[] {
  return tree.flatMap((n) => [n, ...allNodes(n.children)]);
}

export function findNode(tree: QNode[], id: string): QNode | undefined {
  return allNodes(tree).find((n) => n.id === id);
}

export function nextChildId(tree: QNode[], parentId: string | null): string {
  const siblings = parentId ? findNode(tree, parentId)!.children : tree;
  const nums = siblings.map((s) => Number(s.id.split(/[Q.]/).filter(Boolean).at(-1)));
  const next = Math.max(0, ...nums) + 1;
  return parentId ? `${parentId}.${next}` : `Q${next}`;
}

export function renderTree(tree: QNode[], depth = 0): string {
  return tree
    .map((n) => {
      const mark = n.status === 'open' ? '' : ` [${n.status}]`;
      const head = depth === 0 ? `${n.id}. ${n.title} (${n.priority})${mark}` : `${n.id} ${n.title}${mark}`;
      return `${'  '.repeat(depth)}- ${head}\n${renderTree(n.children, depth + 1)}`;
    })
    .join('');
}

const PRIORITY_ORDER: Record<Priority, number> = { P1: 0, P2: 1, P3: 2 };

export function nextTopLevel(tree: QNode[]): QNode | undefined {
  return tree
    .filter((n) => n.status === 'open')
    .sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || Number(a.id.slice(1)) - Number(b.id.slice(1)))[0];
}

// Waits for every worker to settle before rethrowing, so no call is still in flight when a pause or error
// propagates (the CLI may restart the run in the same process, which would otherwise duplicate those calls).
export async function parallelMap<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  const failed = settled.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

// Extracts a markdown section by its heading prefix, up to the next heading of the same or higher level.
// Lines inside ``` fences are not headings (the soul template contains "## Fixed").
export function section(md: string, headingPrefix: string): string {
  const level = headingPrefix.match(/^#+/)![0].length;
  const lines = md.split('\n');
  let fenced = false;
  const isHeading = lines.map((l) => {
    if (l.startsWith('```')) fenced = !fenced;
    return !fenced && /^#+ /.test(l);
  });
  const start = lines.findIndex((l, i) => isHeading[i] && l.startsWith(headingPrefix));
  if (start < 0) throw new Error(`section "${headingPrefix}" not found`);
  const end = lines.findIndex((l, i) => i > start && isHeading[i] && l.match(/^#+/)![0].length <= level);
  return lines.slice(start, end < 0 ? undefined : end).join('\n').trim();
}
