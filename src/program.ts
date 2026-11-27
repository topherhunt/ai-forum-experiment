// The conference as a deterministic program over journaled steps (see journal.ts). Every start replays from the
// top: stored steps return instantly and rebuild State; the first unstored step is where real work resumes.
// Control flow may depend only on config, the bible snapshot, and step results.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { htmlWithCanary } from './canary.ts';
import type { Effort, Runner } from './claude.ts';
import { Journal, type JournalOptions } from './journal.ts';
import {
  allNodes, displayName, FIDELITY_CHECK, findNode, surname, loadConfig, nextChildId, nextTopLevel, parallelMap, parseBible, renderTree, section, topLevelOf,
  type Condensed, type Config, type Consent, type Evolving, type LedgerItem, type NewEvidence, type Opening, type QNode, type Soul, type State, type Turn,
} from './model.ts';
import {
  conferenceBlock, evidenceBlock, nodeBlock, organizerSystem, personaSystem, renderThread, researchLine, rosterBlock, selfBlock, synthesistSystem, turnPrompt,
} from './prompts.ts';
import { renderAll, renderLedger, renderSoul, renderSummary } from './render.ts';
import * as S from './schemas.ts';

const WEB = ['WebSearch', 'WebFetch'];
const MAX_TOP_LEVEL = 12;
const WITHHELD_OPENING: Opening = { statement: '[opening withheld: safety refusal]', cruxes: [], interests: [] };

interface Ask {
  kind: string;
  system: string;
  prompt: string;
  effort: Effort;
  tools: string[];
  schema?: object;
}

interface ContributionOut {
  text: string;
  newEvidence: NewEvidence[];
  nominations: { action: string; target: string; proposal: string; rationale: string }[];
}
interface OpeningOut extends Omit<ContributionOut, 'text'> {
  statement: string;
  cruxes: string[];
  interests: Opening['interests'];
}
interface TurnOut extends ContributionOut {
  turnType: string;
  respondsTo: string[];
  questionsTo: { persona: string; question: string }[];
  floorRequests: { node: string; reason: string }[];
  viewChange: string;
  answered: number[];
}
type SummaryOut = { text: string; ledger: Omit<LedgerItem, 'id'>[] };
interface GovChange {
  action: 'add' | 'reframe' | 'split' | 'merge' | 'retire' | 'reprioritize';
  targets: string[];
  titles: string[];
  priority: 'P1' | 'P2' | 'P3';
  nominationIds: number[];
  convener: boolean;
  rationale: string;
}

export const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
const TOO_LONG = 'too long: ';

// Applies find/replace edits in order; each find must occur exactly once in the text as it stands at that point.
export function applyEdits(text: string, edits: { find: string; replace: string }[]): { text: string; error: string | null } {
  let out = text;
  for (const [i, e] of edits.entries()) {
    const n = e.find ? out.split(e.find).length - 1 : 0;
    if (n !== 1) return { text, error: `edit ${i + 1}: "find" occurs ${n} times in the draft (after earlier edits); it must occur exactly once. It begins ${JSON.stringify(e.find.slice(0, 80))}` };
    out = out.replace(e.find, () => e.replace);
  }
  return { text: out, error: null };
}

type Edits = { edits: { find: string; replace: string }[] };

// One evidence entry per source: an arXiv id or DOI identifies the work across abs/pdf/html mirrors; otherwise the URL
// without scheme, "www.", fragment, or trailing slash.
export function sourceKey(url: string): string {
  const arxiv = url.match(/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/i);
  if (arxiv) return `arxiv:${arxiv[1]}`;
  const doi = url.match(/\b(10\.\d{4,9}\/[^\s?#]+)/);
  if (doi) return `doi:${doi[1].toLowerCase().replace(/(\.pdf|\/)$/, '')}`;
  return url.replace(/^https?:\/\/(www\.)?/i, '').replace(/#.*$/, '').replace(/\/+$/, '');
}

const DIGEST_WORDS = 800; // the narrative only; ledger items are carried verbatim on top
const STATEMENT_WORDS = 500;
const FINAL_WORDS = 10_000;

const checkConsent = (x: Omit<Consent, 'persona'>) => (x.decision === 'object' && !x.objection.trim() ? 'an objection needs its text' : x.decision === 'note' && !x.note.trim() ? 'a note needs its text' : null);

const FIDELITY_TASK = `The condensed text will stand in for its source in the conference's final stage. Check it for fidelity to the source, not for agreement. Object (objection, plus replacement text in proposedText) if it misstates or drops a position, shows agreement as stronger or weaker than the source does, drops a live disagreement, dissent, or caveat, or gets a number, attribution, or citation wrong; check the positions attributed to you most carefully. Pronouns are never a fidelity error (§16). Consent if it is faithful; note (in "note") a short point that should travel with it. Leave unused fields empty.`;

const EDIT_TASK = `Answer each objection the source supports with edits to the current text; change nothing else, and stay within the word limit. Each "find" is an exact, verbatim substring of the current text that occurs exactly once; "replace" is its new text.`;

// Appended when a call is refused. The filters flag dense threat-domain text even when it is policy-level.
export const REFUSAL_CORRECTION = `\n\n# Correction\n\nAn automated safety filter blocked your previous answer. Legitimate policy discussion sometimes trips it, but stay well clear of the line (§12): discuss biology and other threat domains only in terms of institutions, chokepoints, actor counts, timelines, and governance. Where a screening, verification, or detection measure has a gap, say that the gap exists and who could close it, never how it could be evaded or circumvented. Answer again.`;

export async function runConference(confDir: string, runner: Runner, opts: Omit<JournalOptions, 'budgetPp'>): Promise<State> {
  const cfg = loadConfig(confDir);
  const j = new Journal(confDir, runner, { ...opts, budgetPp: cfg.quotaBudgetPp });
  const snap = await j.step('setup/snapshot', () => ({
    bible: readFileSync(resolve(confDir, cfg.bible), 'utf8'),
    procedure: readFileSync(resolve(confDir, cfg.procedure), 'utf8'),
  }));
  const parsed = parseBible(snap.bible);
  const roster = cfg.roster === 'all' ? parsed.archetypes : cfg.roster.map((n) => {
    const a = parsed.archetypes.find((x) => x.n === n);
    if (!a) throw new Error(`conference.json roster: no archetype #${n} in the bible`);
    return a;
  });
  const topLevel = cfg.topLevel;
  const tree = topLevel === 'all' ? parsed.questions : parsed.questions.filter((q) => topLevel.includes(q.id));
  if (topLevel !== 'all' && tree.length !== topLevel.length) throw new Error('conference.json topLevel names a question the bible lacks');
  const s: State = {
    confDir, cfg, bible: snap.bible, procedure: snap.procedure, roster, tree, clusters: {}, matrix: '', souls: {},
    updates: Object.fromEntries(roster.map((a) => [a.slug, []])), research: {}, evidence: [], openings: {}, digest: '',
    threads: {}, folded: {}, summaries: {}, digests: {}, statements: {}, nominations: [], directQuestions: [], drift: {}, floorRequests: [], governance: [], final: null,
  };
  const forum = new Forum(s, j, cfg, opts.log);
  await forum.run();
  return s;
}

class Forum {
  private s: State;
  private j: Journal;
  private cfg: Config;
  private log: (line: string) => void;
  private inboxHash = '';

  constructor(s: State, j: Journal, cfg: Config, log: (line: string) => void) {
    this.s = s;
    this.j = j;
    this.cfg = cfg;
    this.log = log;
  }

  private get slugs() {
    return this.s.roster.map((a) => a.slug);
  }

  async run() {
    await this.setup();
    renderAll(this.s);
    if (this.cfg.checkpoints.includes('setup')) this.j.requireApproval('setup');
    await this.openings();
    await this.clusters('after-openings', `# Digest of opening statements\n\n${this.s.digest}\n\n# Each participant's cruxes\n\n${this.s.roster.map((a) => `- ${a.slug}: ${this.s.openings[a.slug].cruxes.join(' | ')}`).join('\n')}`);
    await this.governance('after-openings');
    renderAll(this.s);
    if (this.cfg.checkpoints.includes('openings')) this.j.requireApproval('openings');
    for (let q = nextTopLevel(this.s.tree); q; q = nextTopLevel(this.s.tree)) {
      await this.topLevel(q);
      await this.soulUpdates(q);
      await this.driftWatch(q);
      await this.clusters(`after-${q.id}`, `# Current positions\n\n${this.s.roster.map((a) => `## ${a.slug}\n\n${renderSoul(this.s.souls[a.slug]).split('## Evolving')[1].trim()}`).join('\n\n')}`);
      await this.governance(`after-${q.id}`);
      renderAll(this.s);
      if (this.cfg.checkpoints.includes('each-question')) this.j.requireApproval(`after-${q.id}`);
    }
    await this.final();
    renderAll(this.s);
    this.log('conference complete');
  }

  // --- calls ---

  // One validated answer per step id. Invalid answers are re-asked (as separate journaled attempts) with the
  // harness's objection appended. A first refusal is re-asked once with REFUSAL_CORRECTION; a second returns
  // null when allowed, else throws.
  private async ask<T>(id: string, a: Ask, check: (v: T) => string | null, allowRefusal: boolean): Promise<T | null> {
    return this.j.step(id, async () => {
      let correction = '';
      let refusals = 0;
      let overlong: { value: T; words: number } | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const rec = await this.j.call({ ...a, model: this.cfg.model, stepId: `${id}/try${attempt}`, prompt: a.prompt + correction });
        if (rec.refused) {
          if (++refusals === 1 && attempt < 3) {
            this.log(`${id}: safety refusal; asking once more with the §12 reminder`);
            correction = REFUSAL_CORRECTION;
            continue;
          }
          if (allowRefusal) return null;
          throw new Error(`${id}: the model refused an organizer/synthesist call twice; inspect state/raw/${id}/`);
        }
        const v = (a.schema ? rec.structured : rec.text) as T;
        const err = v === null || v === undefined ? 'no output' : check(v);
        if (!err) return v;
        // Overlength is the one rule worth bending rather than stopping the run: keep the shortest such answer.
        if (err.startsWith(TOO_LONG)) {
          const n = Number(err.match(/(\d+) words/)![1]);
          if (!overlong || n < overlong.words) overlong = { value: v, words: n };
        }
        if (attempt === 3) break;
        this.log(`${id}: rejected answer (${err}); asking again`);
        correction = `\n\n# Correction\n\nThe harness rejected your previous answer: ${err}\nAnswer again, fixing that.`;
      }
      if (overlong) {
        this.log(`${id}: still too long after 3 attempts; accepting the shortest (${overlong.words} words)`);
        return overlong.value;
      }
      throw new Error(`${id}: no valid answer after 3 attempts`);
    });
  }

  private async decide<T>(id: string, a: Ask, check: (v: T) => string | null = () => null): Promise<T> {
    return (await this.ask<T>(id, a, check, false)) as T;
  }

  private async contribute<T>(id: string, a: Ask, check: (v: T) => string | null): Promise<T | null> {
    return this.ask<T>(id, a, check, true);
  }

  private organizer(prompt: string, schema?: object): Ask {
    return { kind: 'organizer', system: organizerSystem(this.s), prompt, effort: this.cfg.effort.light, tools: [], schema };
  }

  private synthesist(prompt: string, schema?: object): Ask {
    return { kind: 'synthesist', system: synthesistSystem(this.s), prompt, effort: this.cfg.effort.synthesis, tools: [], schema };
  }

  private persona(kind: string, prompt: string, schema: object, research: number, effort: Effort): Ask {
    return { kind, system: personaSystem(this.s), prompt, effort, tools: research > 0 ? WEB : [], schema };
  }

  // --- validation and evidence ---

  private checkText(text: string, keys: string[], limit: number): string | null {
    if (!text.trim()) return 'the text is empty';
    const n = words(text);
    const ceiling = Math.floor(limit * 1.25);
    if (n > ceiling) return `${TOO_LONG}the text is ${n} words; the limit is ${limit}, hard ceiling ${ceiling}. Cut at least ${n - Math.floor(limit * 0.9)} words, aiming for about ${Math.floor(limit * 0.9)}: drop secondary points rather than compressing every sentence.`;
    for (const m of text.matchAll(/\[(N\d+)\]/g)) if (!keys.includes(m[1])) return `[${m[1]}] has no matching newEvidence entry`;
    for (const m of text.matchAll(/\[(E\d{3,})\]/g)) if (!this.s.evidence.some((e) => e.id === m[1])) return `[${m[1]}] is not in the evidence index`;
    return null;
  }

  private checkContribution(slug: string | null, v: ContributionOut, limit: number): string | null {
    const keys = v.newEvidence.map((e) => e.key);
    if (new Set(keys).size !== keys.length) return 'newEvidence keys must be unique';
    const badUrl = v.newEvidence.find((e) => !/^https?:\/\//.test(e.url));
    if (badUrl) return `newEvidence ${badUrl.key} has no http(s) URL`;
    const badKind = v.newEvidence.find((e) => !['full', 'summary-only'].includes(e.read) || !['primary', 'secondary', 'tertiary'].includes(e.sourceType));
    if (badKind) return `newEvidence ${badKind.key}: read must be full or summary-only, sourceType primary, secondary, or tertiary`;
    for (const n of v.nominations) {
      if (n.target !== 'root' && !findNode(this.s.tree, n.target)) return `nomination target ${n.target} is not a node id or "root"`;
    }
    const t = v as Partial<TurnOut>;
    for (const q of t.questionsTo ?? []) {
      if (!this.slugs.includes(q.persona) || q.persona === slug) return `questionsTo persona "${q.persona}" is not another participant's slug`;
    }
    for (const f of t.floorRequests ?? []) if (!findNode(this.s.tree, f.node)) return `floorRequests node ${f.node} does not exist`;
    return this.checkText(v.text, keys, limit);
  }

  // Assigns E### ids in call order (deterministic on replay) and rewrites [N#] citations to them.
  private addEvidence(by: string, at: string, list: NewEvidence[], text: string): string {
    const ids = new Map<string, string>();
    for (const e of list) {
      const existing = this.s.evidence.find((x) => sourceKey(x.url) === sourceKey(e.url));
      const id = existing ? existing.id : `E${String(this.s.evidence.length + 1).padStart(3, '0')}`;
      if (existing && e.read === 'full') existing.read = 'full';
      if (!existing) this.s.evidence.push({ id, url: e.url, title: e.title, published: e.published, claim: e.claim, excerpt: e.excerpt, read: e.read, sourceType: e.sourceType, addedBy: by, addedAt: at });
      ids.set(e.key, id);
    }
    return text.replace(/\[(N\d+)\]/g, (_, k) => `[${ids.get(k)}]`);
  }

  private addNominations(by: string, at: string, noms: ContributionOut['nominations']) {
    for (const n of noms) this.s.nominations.push({ ...n, by, at, id: this.s.nominations.length + 1, consumed: false });
  }

  // --- setup (PROCEDURE §5) ---

  private async setup() {
    const s = this.s;
    const archetypes = s.roster.map((a) => `- ${a.slug}: ${a.name} -- ${a.description}`).join('\n');
    const cov = await this.decide<{ clusters: { persona: string; cluster: string }[]; matrix: string; gaps: string }>(
      'setup/coverage',
      this.organizer(`# Roster archetypes\n\n${archetypes}\n\n# Question tree\n\n${renderTree(s.tree)}\n# Task\n\nBuild the coverage matrix (§5.2) for this roster as a markdown table in "matrix", and note gaps. Assign each persona slug to exactly one of 3-6 coverage clusters; clusters drive the nomination adoption rule (§11), so group personas whose views on the core question would tend to move together.`, S.coverageSchema),
      (v) => {
        const got = v.clusters.map((c) => c.persona).sort();
        return JSON.stringify(got) === JSON.stringify([...this.slugs].sort()) ? null : 'clusters must list every persona slug exactly once';
      },
    );
    for (const c of cov.clusters) s.clusters[c.persona] = c.cluster;
    s.matrix = `${cov.matrix}\n\nGaps: ${cov.gaps}`;

    const research = await parallelMap(s.roster, this.cfg.parallel, (a) => this.decide<{ notes: string; newEvidence: NewEvidence[] }>(
      `setup/research/${a.slug}`,
      { kind: 'setup-research', system: organizerSystem(s), effort: this.cfg.effort.contribution, tools: WEB, schema: S.researchSchema,
        prompt: `# Task\n\nSetup research (§5.3) for the persona archetype "${a.name} -- ${a.description}". Find: who in this camp would actually attend a real version of this conference and what they have published; the strongest published arguments the camp makes on these questions; what its critics say it gets wrong; the current state of play relevant to its view. Notes at most 1,500 words, citing sources as [N1], [N2] keyed to newEvidence.\n\n${researchLine(this.cfg.research.setup)}\n\n# Question tree\n\n${renderTree(s.tree)}` },
      (v) => this.checkContribution(null, { text: v.notes, newEvidence: v.newEvidence, nominations: [] }, 1500),
    ));
    s.roster.forEach((a, i) => (s.research[a.slug] = this.addEvidence('organizer', `setup/research/${a.slug}`, research[i].newEvidence, research[i].notes)));

    const template = `${section(s.procedure, '### 5.4')}\n\n${section(s.procedure, '### 5.5')}`;
    const souls = await parallelMap(s.roster, this.cfg.parallel, (a) => this.decide<Omit<Soul, 'slug' | 'cluster'>>(
      `setup/persona/${a.slug}`,
      { kind: 'persona-design', system: organizerSystem(s), effort: this.cfg.effort.contribution, tools: [], schema: S.soulSchema,
        prompt: `# Coverage matrix\n\n${s.matrix}\n\n# All archetypes (for differentiation)\n\n${archetypes}\n\n# Question tree\n\n${renderTree(s.tree)}\n# Research notes for this archetype\n\n${s.research[a.slug]}\n\n# Evidence index\n\n${evidenceBlock(s)}\n\n# Task\n\nWrite the soul doc for persona ${a.slug} ("${a.name} -- ${a.description}"), cluster "${s.clusters[a.slug]}". Follow these rules and template:\n\n${template}\n\nMake them specific, opinionated, and recognizable to real members of their camp, with the camp's real blind spots. Give them a short, common surname: one word, easy to say and remember, and distinct from the other personas' (the forum calls each persona by surname plus specialty label). Give initial positions on each top-level question with a credence or confidence word. Every persona should treat AI as an actor (misaligned systems) and as a weapon (AI used for harm) as part of the landscape, from their own angle.` },
      (v) => (v.name.trim() && v.evolving.positions.length ? null : 'name and at least one position are required'),
    ));
    s.roster.forEach((a, i) => (s.souls[a.slug] = { ...souls[i], slug: a.slug, cluster: s.clusters[a.slug] }));

    const review = await this.decide<{ issues: { persona: string; problem: string; fix: string }[] }>(
      'setup/review',
      this.organizer(`# Coverage matrix\n\n${s.matrix}\n\n# Soul docs\n\n${s.roster.map((a) => `## ${a.slug}\n\n${renderSoul(s.souls[a.slug])}`).join('\n\n')}\n\n# Task\n\nRoster review (§5.6): check each persona for strawmanning, redundancy with another persona, impersonation of a real person, and missing stakeholders. List only real problems, each with a concrete fix; an empty list is a fine answer.`, S.reviewSchema),
      (v) => {
        const bad = v.issues.find((i) => !this.slugs.includes(i.persona));
        return bad ? `issue names unknown persona "${bad.persona}"` : null;
      },
    );
    const flagged = this.slugs.filter((slug) => review.issues.some((i) => i.persona === slug));
    const revised = await parallelMap(flagged, this.cfg.parallel, (slug) => this.decide<Omit<Soul, 'slug' | 'cluster'>>(
      `setup/revise/${slug}`,
      { kind: 'persona-design', system: organizerSystem(s), effort: this.cfg.effort.contribution, tools: [], schema: S.soulSchema,
        prompt: `# Current soul doc for ${slug}\n\n${renderSoul(s.souls[slug])}\n\n# Review issues\n\n${review.issues.filter((i) => i.persona === slug).map((i) => `- ${i.problem} -- fix: ${i.fix}`).join('\n')}\n\n# Task\n\nRevise the soul doc to fix these issues, keeping everything else.` },
      (v) => (v.name.trim() && v.evolving.positions.length ? null : 'name and at least one position are required'),
    ));
    flagged.forEach((slug, i) => (s.souls[slug] = { ...revised[i], slug, cluster: s.clusters[slug] }));
    const surnames = this.slugs.map((slug) => surname(s.souls[slug].name));
    const dup = surnames.find((n, i) => surnames.indexOf(n) !== i);
    if (dup) throw new Error(`two personas share the surname "${dup}"; the forum refers to personas by surname`);
    s.governance.push(`## Roster review\n\n${review.issues.map((i) => `- ${i.persona}: ${i.problem} -- fix: ${i.fix}`).join('\n') || '(no issues)'}`);
  }

  // --- openings (§6) ---

  private async openings() {
    const s = this.s;
    const topIds = s.tree.map((q) => q.id);
    const outs = await parallelMap(s.roster, this.cfg.parallel, (a) => this.contribute<OpeningOut>(
      `openings/${a.slug}`,
      this.persona('opening', `${conferenceBlock(s)}\n\n${selfBlock(s, a.slug)}\n\n# Your task\n\nWrite your opening, blind: you have not seen anyone else's. Fields: statement (at most 1,200 words) on the questions you care most about; your top three cruxes; interests: for EVERY top-level question (${topIds.join(', ')}), how much you want to speak on it (0 = not at all, 3 = must be heard) and why; nominations: up to two questions you think are missing or mis-framed; newEvidence for anything you cite as [N1], [N2].\n\n${researchLine(this.cfg.research.opening)}`,
        S.openingSchema, this.cfg.research.opening, this.cfg.effort.contribution),
      (v) => {
        const missing = topIds.filter((id) => !v.interests.some((i) => i.question === id));
        if (missing.length) return `interests must cover every top-level question; missing ${missing.join(', ')}`;
        if (v.nominations.length > 2) return 'at most two nominations';
        return this.checkContribution(a.slug, { text: v.statement, newEvidence: v.newEvidence, nominations: v.nominations }, 1200);
      },
    ));
    s.roster.forEach((a, i) => {
      const o = outs[i];
      if (o === null) {
        s.openings[a.slug] = WITHHELD_OPENING;
        return;
      }
      const at = `openings/${a.slug}`;
      s.openings[a.slug] = { statement: this.addEvidence(a.slug, at, o.newEvidence, o.statement), cruxes: o.cruxes, interests: o.interests };
      this.addNominations(a.slug, at, o.nominations);
    });
    s.digest = await this.decide<string>('openings/digest', this.synthesist(
      `# Opening statements\n\n${s.roster.map((a) => `## ${displayName(s, a.slug)}\n\n${s.openings[a.slug].statement}\n\nCruxes: ${s.openings[a.slug].cruxes.join(' | ')}`).join('\n\n')}\n\n# Task\n\nWrite a digest of the openings, at most 1,500 words of markdown: one or two lines per persona on their core position and cruxes, then the main fault lines between them. Output only the digest.`),
      (t) => this.checkText(t, [], 1500),
    );
  }

  // --- governance (§11) ---

  private readInbox(): { text: string; hash: string } | null {
    const p = join(this.s.confDir, 'convener-inbox.md');
    if (!existsSync(p)) return null;
    const text = readFileSync(p, 'utf8').trim();
    const hash = createHash('sha256').update(text).digest('hex');
    return text && hash !== this.inboxHash ? { text, hash } : null;
  }

  private async governance(at: string) {
    const s = this.s;
    const inbox = await this.j.step(`convener/${at}`, () => this.readInbox());
    if (inbox) {
      this.inboxHash = inbox.hash;
      s.governance.push(`## Convener instructions (${at})\n\n${inbox.text}`);
    }
    const pending = s.nominations.filter((n) => !n.consumed);
    if (!pending.length && !inbox) return;
    const nomText = pending.map((n) => `- #${n.id} by ${n.by} [cluster: ${s.clusters[n.by]}] at ${n.at}: ${n.action} ${n.target} -- ${n.proposal} (rationale: ${n.rationale})`).join('\n');
    const out = await this.decide<{ changes: GovChange[]; notAdopted: string }>(
      `gov/${at}`,
      this.organizer(`# Question tree\n\n${renderTree(s.tree)}\n# Participants\n\n${rosterBlock(s)}\n\n# Pending nominations\n\n${nomText || '(none)'}\n\n# Convener instructions\n\n${inbox ? inbox.text : '(none)'}\n\n# Task\n\nProcess the nominations under §11. Group near-duplicates (say so in the rationale). A change is adopted only if its nominationIds come from at least 3 distinct personas in at least 2 clusters, or if it carries out a convener instruction (then set convener: true). Nominations not adopted stay pending and may gather support later; explain in notAdopted. Closed nodes cannot change: a nominated change to a closed node that meets the threshold is adopted instead as an add under "root" that poses the nominators' point as a new top-level question (subject to the cap); say so in the rationale.\n\nChange shapes: add (targets: [parent id or "root"], titles: new questions); reframe (targets: [id], titles: [new wording]); split (targets: [id], titles: the parts, added as siblings, original retired); merge (targets: ids, first survives, titles: [merged wording]); retire (targets: ids, titles: []); reprioritize (targets: top-level ids, priority). "priority" is used for new top-level questions and reprioritize; otherwise repeat the target's priority. At most ${MAX_TOP_LEVEL} open or closed top-level questions.`, S.governanceSchema),
      (v) => this.checkGovernance(v.changes, !!inbox),
    );
    const log: string[] = [];
    for (const c of out.changes) {
      this.applyChange(c);
      for (const id of c.nominationIds) s.nominations[id - 1].consumed = true;
      log.push(`- ${c.action} ${c.targets.join(', ')}${c.titles.length ? `: ${c.titles.join(' | ')}` : ''}${c.convener ? ' [convener]' : ` [nominations ${c.nominationIds.join(', ')}]`} -- ${c.rationale}`);
    }
    s.governance.push(`## Governance ${at}\n\nAdopted:\n${log.join('\n') || '(none)'}\n\nNot adopted: ${out.notAdopted}`);
  }

  private checkGovernance(changes: GovChange[], hasInbox: boolean): string | null {
    let topCount = this.s.tree.filter((n) => n.status !== 'retired').length;
    for (const c of changes) {
      const label = `${c.action} ${c.targets.join(',')}`;
      if (c.convener && !hasInbox) return `${label}: convener: true but there are no convener instructions`;
      if (!c.convener) {
        const noms = c.nominationIds.map((id) => this.s.nominations[id - 1]);
        if (noms.some((n) => !n || n.consumed)) return `${label}: nominationIds must be pending nomination ids`;
        const people = new Set(noms.map((n) => n.by));
        const clusters = new Set(noms.map((n) => this.s.clusters[n.by]));
        if (people.size < 3 || clusters.size < 2) return `${label}: needs 3 distinct nominators from 2 clusters (has ${people.size} from ${clusters.size})`;
      }
      if (!c.targets.length) return `${label}: targets is empty`;
      for (const t of c.targets) {
        if (t === 'root' && c.action === 'add') continue;
        const n = findNode(this.s.tree, t);
        if (!n) return `${label}: no node ${t}`;
        if (n.status !== 'open') return `${label}: node ${t} is ${n.status}`;
        if (c.action === 'reprioritize' && t.includes('.')) return `${label}: only top-level questions can be reprioritized`;
      }
      const need: Record<string, (k: number) => boolean> = {
        add: (k) => k >= 1, reframe: (k) => k === 1, split: (k) => k >= 2, merge: (k) => k === 1, retire: (k) => k === 0, reprioritize: (k) => k === 0,
      };
      if (!need[c.action](c.titles.length)) return `${label}: wrong number of titles for ${c.action}`;
      if (['add', 'reframe', 'split'].includes(c.action) && c.targets.length !== 1) return `${label}: ${c.action} takes one target`;
      if (c.action === 'merge' && c.targets.length < 2) return `${label}: merge needs at least two targets`;
      if (c.action === 'add' && c.targets[0] === 'root') topCount += c.titles.length;
      if (c.action === 'split' && !c.targets[0].includes('.')) topCount += c.titles.length - 1;
    }
    return topCount > MAX_TOP_LEVEL ? `would leave ${topCount} top-level questions; the cap is ${MAX_TOP_LEVEL}` : null;
  }

  private applyChange(c: GovChange) {
    const tree = this.s.tree;
    const node = (id: string) => findNode(tree, id)!;
    const addUnder = (parentId: string | null, title: string, priority: QNode['priority']) => {
      const list = parentId ? node(parentId).children : tree;
      list.push({ id: nextChildId(tree, parentId), title, priority, status: 'open', children: [] });
    };
    const parentOf = (id: string) => (id.includes('.') ? id.split('.').slice(0, -1).join('.') : null);
    const [first] = c.targets;
    if (c.action === 'add') {
      const parent = first === 'root' ? null : first;
      for (const t of c.titles) addUnder(parent, t, parent ? node(parent).priority : c.priority);
    } else if (c.action === 'reframe') node(first).title = c.titles[0];
    else if (c.action === 'split') {
      node(first).status = 'retired';
      for (const t of c.titles) addUnder(parentOf(first), t, node(first).priority);
    } else if (c.action === 'merge') {
      node(first).title = c.titles[0];
      for (const t of c.targets.slice(1)) node(t).status = 'retired';
    } else if (c.action === 'retire') for (const t of c.targets) node(t).status = 'retired';
    else for (const t of c.targets) node(t).priority = c.priority;
  }

  // --- deliberation (§7) ---

  private async topLevel(q: QNode) {
    const s = this.s;
    const open = q.children.filter((c) => c.status === 'open');
    const interest = s.roster
      .map((a) => {
        const i = s.openings[a.slug].interests.find((x) => x.question === q.id);
        return i ? `- ${a.slug}: ${i.level} -- ${i.why}` : `- ${a.slug}: (no declaration)`;
      })
      .join('\n');
    const agenda = open.length
      ? await this.decide<{ threads: string[]; rationale: string }>(
        `agenda/${q.id}`,
        this.organizer(`${conferenceBlock(s)}\n\n# Top-level question ${q.id}. ${q.title}\n\nOpen sub-questions:\n${open.map((c) => `- ${c.id} ${c.title}`).join('\n')}\n\nDeclared interest (0-3):\n${interest}\n\n# Task\n\nChoose which sub-questions get their own thread, in discussion order, at most ${this.cfg.maxThreadsPerTopLevel}: those with a live disagreement or a real unanswered question (§7). The rest are handled inside the integrative thread on ${q.id}, which runs last.`, S.agendaSchema),
        (v) => {
          const ids = open.map((c) => c.id);
          if (v.threads.some((t) => !ids.includes(t))) return `threads must be ids from: ${ids.join(', ')}`;
          if (new Set(v.threads).size !== v.threads.length) return 'duplicate thread ids';
          return v.threads.length > this.cfg.maxThreadsPerTopLevel ? `at most ${this.cfg.maxThreadsPerTopLevel} threads` : null;
        },
      )
      : { threads: [], rationale: '' };
    s.folded[q.id] = open.map((c) => c.id).filter((id) => !agenda.threads.includes(id));
    const close = (root: QNode) => allNodes([root]).forEach((n) => n.status === 'open' && (n.status = 'closed'));
    for (const id of agenda.threads) {
      const child = findNode(s.tree, id)!;
      await this.node(child, interest);
      close(child);
    }
    await this.node(q, interest);
    close(q);
  }

  private spokenOn(slug: string): string[] {
    const tops = Object.entries(this.s.threads).filter(([, turns]) => turns.some((t) => t.speaker === slug && !t.withheld)).map(([id]) => topLevelOf(id));
    return [...new Set(tops)];
  }

  private async node(n: QNode, interest: string) {
    const s = this.s;
    s.threads[n.id] = [];
    const [lo, hi] = this.cfg.slateSize.map((k) => Math.min(k, s.roster.length));
    const coverage = s.roster.map((a) => `- ${a.slug}: has spoken on ${this.spokenOn(a.slug).join(', ') || 'nothing yet'}`).join('\n');
    const requested = s.floorRequests.filter((f) => f.node === n.id);
    s.floorRequests = s.floorRequests.filter((f) => f.node !== n.id);
    const slate = await this.decide<{ slate: string[]; opposition: { a: string; b: string; crux: string }[]; rationale: string }>(
      `slate/${n.id}`,
      this.organizer(`${conferenceBlock(s)}\n\n${nodeBlock(s, n)}\n\n# Declared interest in ${topLevelOf(n.id)} (0-3)\n\n${interest}\n\n# Coverage so far\n\n${coverage}\n\n# Floor requests for this node (granted automatically)\n\n${requested.map((f) => `- ${f.by}: ${f.reason}`).join('\n') || '(none)'}\n\n# Task\n\nPick the slate for ${n.id} (§7.1): ${lo}-${hi} persona slugs in speaking order. Start from declared interest and expertise, then make sure of live disagreement: name at least one opposition pair (both on the slate) who will pull opposite ways on this node for reasons they would defend, even if one of them declared low interest. Weigh the coverage rule: every persona should speak on at least half the top-level questions.`, S.slateSchema),
      (v) => {
        if (v.slate.some((x) => !this.slugs.includes(x))) return 'slate contains an unknown slug';
        if (new Set(v.slate).size !== v.slate.length) return 'slate has duplicates';
        if (v.slate.length < lo || v.slate.length > hi) return `slate must have ${lo}-${hi} personas`;
        if (!v.opposition.length) return 'name at least one opposition pair';
        if (v.opposition.some((p) => p.a === p.b || !v.slate.includes(p.a) || !v.slate.includes(p.b))) return 'each opposition pair must be two different slate members';
        return null;
      },
    );
    const speakers = [...slate.slate];
    for (const f of requested) if (!speakers.includes(f.by)) speakers.push(f.by);

    const middle = Array<string>(Math.max(this.cfg.rounds - 2, 0)).fill('cross-examination');
    const plan = this.cfg.rounds <= 1 ? ['positions'] : ['positions', ...middle, 'convergence'];
    const owing = () => [...new Set(s.directQuestions.filter((q) => q.node === n.id && !q.answeredAt).map((q) => q.to))];
    let extras = 0;
    let r = 0;
    for (let i = 0; i < plan.length; i++) {
      r++;
      const order = speakers.slice((r - 1) % speakers.length).concat(speakers.slice(0, (r - 1) % speakers.length));
      for (const slug of order) {
        const granted = await this.turn(n, slug, r, plan[i]);
        for (const g of granted) if (!speakers.includes(g)) speakers.push(g);
      }
      for (const p of owing()) if (!speakers.includes(p)) speakers.push(p);
      if (plan[i + 1] === 'convergence' && extras < this.cfg.maxExtraRounds) {
        const c = await this.decide<{ extraRound: boolean; reason: string }>(
          `continue/${n.id}/r${r}`,
          this.organizer(`${nodeBlock(s, n)}\n\n# Task\n\nShould ${n.id} get another cross-examination round before convergence (§7.2)? Yes only if the crux is sharpening rather than circling, and the last round added something new.`, S.continueSchema),
        );
        if (c.extraRound) {
          plan.splice(i + 1, 0, 'extra cross-examination');
          extras++;
        }
      }
    }
    // Two answer rounds, so a question asked while answering gets its reply here; any still open follow the persona to later nodes.
    for (let pass = 1; pass <= 2; pass++) for (const slug of owing()) await this.turn(n, slug, r + pass, 'answers');
    await this.summarize(n);
  }

  // Returns personas granted the floor on this node by this turn.
  private async turn(n: QNode, slug: string, r: number, roundName: string): Promise<string[]> {
    const s = this.s;
    const id = `turn/${n.id}/${roundName === 'answers' ? 'answers-' : ''}r${r}/${slug}`;
    const pending = s.directQuestions.filter((q) => q.to === slug && !q.answeredAt);
    const due = pending.filter((q) => q.node === n.id).map((q) => q.id);
    const research = roundName === 'answers' ? 0 : this.cfg.research.perTurn;
    const out = await this.contribute<TurnOut>(
      id,
      this.persona('turn', turnPrompt(s, n, slug, roundName, research), S.turnSchema, research, this.cfg.effort.contribution),
      (v) => {
        const stray = v.answered.find((a) => !pending.some((q) => q.id === a));
        if (stray !== undefined) return `answered lists #${stray}, which is not a question pending for you`;
        const missed = due.filter((a) => !v.answered.includes(a));
        if (missed.length) return `answer the questions put to you on this node (${missed.map((m) => `#${m}`).join(', ')}) and list their ids in "answered"`;
        return this.checkContribution(slug, v, v.turnType === 'research-report' ? 900 : 600);
      },
    );
    const thread = s.threads[n.id];
    if (out === null) {
      thread.push({ stepId: id, speaker: slug, round: r, turnType: 'pass', respondsTo: [], questionsTo: [], text: '', withheld: true });
      return [];
    }
    const text = this.addEvidence(slug, id, out.newEvidence, out.text);
    thread.push({ stepId: id, speaker: slug, round: r, turnType: out.turnType, respondsTo: out.respondsTo, questionsTo: out.questionsTo, text, withheld: false });
    this.addNominations(slug, id, out.nominations);
    if (out.viewChange.trim()) s.updates[slug].push(`- At ${id}: ${out.viewChange.trim()}`);
    for (const a of out.answered) s.directQuestions[a - 1].answeredAt = id;
    for (const q of out.questionsTo) s.directQuestions.push({ id: s.directQuestions.length + 1, from: slug, to: q.persona, node: n.id, text: q.question, answeredAt: null });
    const granted: string[] = [];
    for (const f of out.floorRequests) {
      const target = findNode(s.tree, f.node)!;
      if (f.node === n.id) granted.push(slug);
      else if (target.status === 'open') s.floorRequests.push({ by: slug, node: f.node, reason: f.reason });
    }
    renderAll(s);
    return granted;
  }

  // --- summaries and consent (§10) ---

  private async summarize(n: QNode) {
    const s = this.s;
    const speakers = [...new Set(s.threads[n.id].filter((t) => !t.withheld).map((t) => t.speaker))];
    const limit = n.id.includes('.') ? 1500 : 2500;
    const earlier = new Set(allNodes([n]).filter((x) => x.id !== n.id && s.summaries[x.id]).flatMap((x) => s.summaries[x.id].ledger.map((i) => i.id)));
    const items = (o: SummaryOut): LedgerItem[] => o.ledger.map((x, i) => ({ id: `${n.id}#${i + 1}`, ...x }));
    const render = (o: SummaryOut) => `${o.text.trim()}\n\n${renderLedger(s, items(o))}`.trim();
    const checkOut = (o: SummaryOut, budget: number) => {
      const holder = o.ledger.flatMap((x) => x.holders).find((h) => !this.slugs.includes(h));
      if (holder) return `ledger holder "${holder}" is not a participant slug`;
      const orphan = o.ledger.find((x) => (x.kind === 'agreement' || x.kind === 'estimate') && !x.holders.length);
      if (orphan) return `ledger ${orphan.kind} "${orphan.text.slice(0, 60)}" needs the personas who hold it`;
      const sup = o.ledger.flatMap((x) => x.supersedes).find((id) => !earlier.has(id));
      if (sup) return `supersedes "${sup}" is not the id of a ledger item in a sub-question summary`;
      return this.checkText(render(o), [], budget);
    };
    const LEDGER_TASK = `"ledger": the record that travels verbatim to the final stage: every point of agreement (strength: how strong and how widely held; conditions: any condition a persona attached to accepting it), every estimate or credence (one item per persona's figure, with its basis; never average), every open question, and every research priority. holders: persona slugs, for agreements and estimates those who hold it, for questions and priorities those who raised it. ${earlier.size ? 'The sub-question summaries above carry ledger items with ids like Q1.2#3; carry them forward unchanged by leaving them out. Restate one only if this thread changed it, naming its id in "supersedes".' : 'supersedes: leave empty.'}`;
    let ledger: LedgerItem[] = [];
    let text = '';
    let consents: Consent[] = [];
    let version = 0;
    for (let v = 1; v <= 3; v++) {
      version = v;
      const objections = consents.filter((c) => c.decision === 'object');
      const revision = v === 1 ? '' : `\n\n# Your previous draft\n\n${text}\n\n# Replies to it\n\n${consents.map((c) => `- ${c.persona}: ${c.decision}${c.note ? ` -- note: ${c.note}` : ''}${c.objection ? ` -- objection: ${c.objection}\n  proposed text: ${c.proposedText}` : ''}`).join('\n')}\n\nRevise so that each objector's view is fairly represented (${objections.map((o) => o.persona).join(', ')}). Do not add views nobody stated.`;
      const context = `${nodeBlock(s, n)}\n\n# Evidence index\n\n${evidenceBlock(s)}`;
      const id = `summary/${n.id}/v${v}`;
      let draft: { out: SummaryOut; rendered: string } | null = null;
      const whole = await this.ask<SummaryOut>(id, this.synthesist(`${context}\n\n# Task\n\nWrite the summary of ${n.id} (§10), at most ${limit} words in all, in plain language (§16).\n\n"text": markdown narrative: the question as finally framed; live disagreements, each side in its strongest form and attributed; key evidence with [E###] citations.\n\n${LEDGER_TASK}${revision}`, S.summarySchema), (o) => checkOut(o, limit), true);
      if (whole) draft = { out: whole, rendered: render(whole) };
      else {
        // Twice refused: the filters weigh a text whole, so write the evidence apart from the rest.
        this.log(`${id}: refused twice; retrying as two parts`);
        const a = await this.ask<SummaryOut>(`${id}-split/a`, this.synthesist(`${context}\n\n# Task\n\nWrite part one of the summary of ${n.id} (§10), at most ${limit - 300} words in all, in plain language (§16). The key evidence is written separately; leave it out.\n\n"text": markdown narrative: the question as finally framed; live disagreements, each side in its strongest form and attributed.\n\n${LEDGER_TASK}${revision}`, S.summarySchema), (o) => checkOut(o, limit - 300), true);
        if (a) {
          const room = Math.max(300, limit - words(render(a)));
          const b = await this.ask<string>(`${id}-split/b`, this.synthesist(`${context}\n\n# Task\n\nWrite the "Key evidence" section of the summary of ${n.id}: the evidence the thread relied on, each with its [E###] citation and what it shows, at most ${room} words of markdown in plain language (§16). Policy level only (§12). Output only the section body.`), (t) => this.checkText(t, [], room), true);
          if (b) draft = { out: a, rendered: `${a.text.trim()}\n\n## Key evidence\n\n${b.trim()}\n\n${renderLedger(s, items(a))}` };
        }
      }
      if (draft === null) {
        this.log(`${id}: withheld after refusals, whole and split; the thread stands as the record`);
        s.governance.push(`## ${n.id}: summary v${v} withheld\n\nThe synthesist's summary was blocked by a safety filter twice, and again when split in two. ${v === 1 ? 'The thread stands as the record.' : `Draft v${v - 1} and its replies stand.`} Convener: review the thread against §12.`);
        if (v === 1) {
          s.summaries[n.id] = { nodeId: n.id, text: '[summary withheld: safety refusal; the thread stands as the record]', version: 0, consents: [], dissents: [], ledger: [] };
          renderAll(s);
          return;
        }
        break;
      }
      text = draft.rendered;
      ledger = items(draft.out);
      consents = await parallelMap(speakers, this.cfg.parallel, async (slug) => {
        const c = await this.contribute<Omit<Consent, 'persona'>>(
          `consent/${n.id}/v${v}/${slug}`,
          this.persona('consent', `${nodeBlock(s, n)}\n\n${selfBlock(s, slug)}\n\n# Draft summary of ${n.id}\n\n${text}\n\n# Your task\n\nReply under §10: consent (your view is fairly represented), note (consent plus a short addition, in "note"), or object (what is missing or misrepresented, in "objection", with replacement text in "proposedText"). Check the ledger items as closely as the narrative: each item naming you must be one you hold or raised, with the strength and conditions you gave. Consent means fair representation, not agreement; withholding it to win the argument breaks the integrity code. Leave unused fields empty.`,
            S.consentSchema, 0, this.cfg.effort.light),
          checkConsent,
        );
        return c === null
          ? { persona: slug, decision: 'note' as const, note: '[consent reply withheld: safety refusal]', objection: '', proposedText: '' }
          : { ...c, persona: slug };
      });
      if (!consents.some((c) => c.decision === 'object')) break;
    }
    const dissents = consents.filter((c) => c.decision === 'object').map((c) => ({ persona: c.persona, text: c.proposedText ? `${c.objection}\n\nProposed text: ${c.proposedText}` : c.objection }));
    s.summaries[n.id] = { nodeId: n.id, text, version, consents, dissents, ledger };
    renderAll(s);
  }

  // The ledger items of q's family still in force: every item no later summary in the family superseded.
  private carriedLedger(q: QNode): LedgerItem[] {
    const family = allNodes([q]).filter((n) => this.s.summaries[n.id]).map((n) => this.s.summaries[n.id].ledger);
    const gone = new Set(family.flat().flatMap((i) => i.supersedes));
    return family.flat().filter((i) => !gone.has(i.id));
  }

  // --- soul docs over time (§9) ---

  private async soulUpdates(q: QNode) {
    const s = this.s;
    const ids = allNodes([q]).map((n) => n.id);
    const spoke = this.slugs.filter((slug) => ids.some((id) => (s.threads[id] ?? []).some((t) => t.speaker === slug && !t.withheld)));
    const outs = await parallelMap(spoke, this.cfg.parallel, (slug) => this.contribute<{ evolving: Evolving; changes: { question: string; what: string; from: string; to: string; cause: string }[] }>(
      `soul/${q.id}/${slug}`,
      this.persona('soul-update', `${conferenceBlock(s)}\n\n${selfBlock(s, slug)}\n\n# Your task\n\n${q.id} has closed (its summary is above). Rewrite the Evolving half of your soul doc to reflect your current view (§9). List each change with the question it concerns and its cause: the specific contribution (node and turn number) or evidence id that moved you. No change without a cause, and no changed position or confidence without a listed change for that question; if nothing changed, return your current Evolving half unchanged and no changes.`,
        S.soulUpdateSchema, 0, this.cfg.effort.light),
      (v) => {
        if (!v.evolving.positions.length) return 'positions must not be empty';
        const before = s.souls[slug].evolving.positions;
        const silent = v.evolving.positions.filter((p) => {
          const old = before.find((b) => b.question === p.question);
          return old && (old.position !== p.position || old.confidence !== p.confidence) && !v.changes.some((c) => c.question === p.question);
        });
        return silent.length ? `your position or confidence on ${silent.map((p) => p.question).join(', ')} changed with no change listed for it; list the change and its cause, or keep the old wording` : null;
      },
    ));
    spoke.forEach((slug, i) => {
      const o = outs[i];
      if (o === null) return;
      s.souls[slug].evolving = o.evolving;
      if (o.changes.length) s.updates[slug].push(`## After ${q.id}\n\n${o.changes.map((c) => `- ${c.question}, ${c.what}: from "${c.from}" to "${c.to}" -- cause: ${c.cause}`).join('\n')}`);
    });
  }

  // Drift watch (§9): the organizer compares each persona's Fixed half with her recent record; a flag reaches her through selfBlock until the next watch.
  private async driftWatch(q: QNode) {
    const s = this.s;
    const ids = allNodes([q]).map((n) => n.id);
    const last = (slug: string) => ids.flatMap((id) => s.threads[id] ?? []).filter((t) => t.speaker === slug && !t.withheld).at(-1);
    const record = s.roster.map((a) => {
      const t = last(a.slug);
      return `## ${a.slug}\n\n${renderSoul(s.souls[a.slug])}\n\n### Belief-update log\n\n${s.updates[a.slug].join('\n\n') || '(none)'}\n\n### Last contribution on ${q.id}\n\n${t ? t.text : '(did not speak)'}`;
    }).join('\n\n');
    const { flags } = await this.decide<{ flags: { persona: string; evidence: string; reminder: string }[] }>(
      `drift/${q.id}`,
      this.organizer(`# Participants\n\n${record}\n\n# Task\n\nDrift watch after ${q.id} (§9). Flag a persona only if her record has moved away from her Fixed half without a logged cause: converging on the room's view, arguing in the room's coined vocabulary instead of her own field's terms (§16), or softening positions her background and values would hold. In "evidence" quote what shows it; "reminder" is one or two sentences addressed to her. An empty list is a fine answer.`, S.driftSchema),
      (v) => {
        const bad = v.flags.find((f) => !this.slugs.includes(f.persona));
        return bad ? `"${bad.persona}" is not a participant slug` : null;
      },
    );
    s.drift = Object.fromEntries(flags.map((f) => [f.persona, f.reminder]));
    if (flags.length) s.governance.push(`## Drift watch after ${q.id}\n\n${flags.map((f) => `- ${displayName(s, f.persona)}: ${f.evidence}\n  Reminder: ${f.reminder}`).join('\n')}`);
  }

  // Clusters (§11) follow positions, not backgrounds, so the adoption rule tracks who actually agrees.
  private async clusters(at: string, context: string) {
    const s = this.s;
    const out = await this.decide<{ clusters: { persona: string; cluster: string }[]; rationale: string }>(
      `clusters/${at}`,
      this.organizer(`${context}\n\n# Current clusters\n\n${rosterBlock(s)}\n\n# Task\n\nRe-derive the coverage clusters (§11) from the views above, not from backgrounds: group personas whose views on the core question now move together, in 3-6 clusters (fewer for a roster under 6). Assign every persona slug to exactly one cluster. In "rationale", say who moved and why.`, S.clustersSchema),
      (v) => {
        const got = v.clusters.map((c) => c.persona);
        const missing = this.slugs.filter((x) => got.filter((g) => g === x).length !== 1);
        if (missing.length || got.length !== this.slugs.length) return `assign each of ${this.slugs.join(', ')} exactly once${missing.length ? `; wrong for ${missing.join(', ')}` : ''}`;
        return new Set(v.clusters.map((c) => c.cluster)).size < 2 ? 'at least two clusters' : null;
      },
    );
    const before = { ...s.clusters };
    s.clusters = Object.fromEntries(out.clusters.map((c) => [c.persona, c.cluster]));
    const moved = this.slugs.filter((x) => before[x] !== s.clusters[x]);
    s.governance.push(`## Clusters re-derived ${at}\n\n${out.rationale}\n\n${moved.length ? moved.map((x) => `- ${displayName(s, x)}: ${before[x]} -> ${s.clusters[x]}`).join('\n') : '(no one moved)'}`);
  }

  // --- condensing for the final stage (§14) ---

  private checkCondensed(text: string, source: string, limit: number): string | null {
    const err = this.checkText(text, [], limit);
    if (err) return err;
    const uncited = [...new Set([...text.matchAll(/\[(E\d{3,})\]/g)].map((m) => m[1]))].filter((e) => !source.includes(`[${e}]`));
    if (uncited.length) return `${uncited.map((e) => `[${e}]`).join(', ')} not cited in the source; cite only evidence the source cites`;
    const pct = (x: string) => new Set([...x.matchAll(/(\d+(?:\.\d+)?)\s?(?:%|percent)/g)].map((m) => m[1]));
    const invented = [...pct(text)].filter((x) => !pct(source).has(x));
    return invented.length ? `${invented.map((x) => `${x}%`).join(', ')} does not appear in the source; give only figures the source gives` : null;
  }

  // Write, then fidelity review: reviewers see the source and the condensed text (plus any carried text, which the author
  // cannot edit) and may object. The author answers objections with edits (at most two rounds); objections still standing
  // attach verbatim. Null if the write was refused.
  private async condense(id: string, source: string, limit: number, carried: string, o: {
    write: (stepId: string, check: (t: string) => string | null) => Promise<string | null>;
    reviewers: string[];
    review: (stepId: string, reviewer: string, text: string) => Promise<Omit<Consent, 'persona'> | null>;
    revise: (stepId: string, text: string, objections: Consent[], check: (v: Edits) => string | null) => Promise<Edits | null>;
  }): Promise<Condensed | null> {
    const check = (t: string) => this.checkCondensed(t, source, limit);
    const first = await o.write(`${id}/v1`, check);
    if (first === null) return null;
    let text = first;
    let consents: Consent[] = [];
    let version = 0;
    for (let v = 1; v <= 3; v++) {
      version = v;
      const current = text;
      consents = await parallelMap(o.reviewers, this.cfg.parallel, async (r) => {
        const c = await o.review(`${id}/v${v}/review/${r}`, r, current + carried);
        return c === null ? { persona: r, decision: 'note' as const, note: '[review withheld: safety refusal]', objection: '', proposedText: '' } : { ...c, persona: r };
      });
      const objections = consents.filter((c) => c.decision === 'object');
      if (!objections.length || v === 3) break;
      const edits = await o.revise(`${id}/v${v + 1}`, current, objections, (e) => {
        if (!e.edits.length) return 'no edits given';
        const r = applyEdits(current, e.edits);
        return r.error ?? check(r.text);
      });
      if (edits === null) break;
      text = applyEdits(current, edits.edits).text;
    }
    const dissents = consents.filter((c) => c.decision === 'object').map((c) => ({ persona: c.persona, text: c.proposedText ? `${c.objection}\n\nProposed text: ${c.proposedText}` : c.objection }));
    return { text: text + carried, version, consents, dissents };
  }

  private async digestTopic(q: QNode) {
    const s = this.s;
    const family = allNodes([q]).filter((n) => s.summaries[n.id]);
    const source = family.map((n) => `## ${n.id} ${n.title}\n\n${renderSummary(s, s.summaries[n.id])}`).join('\n\n');
    const reviewers = this.slugs.filter((slug) => family.some((n) => (s.threads[n.id] ?? []).some((t) => t.speaker === slug && !t.withheld)));
    const sourceBlock = `# Source: the summaries of ${q.id} and its sub-questions\n\n${source}`;
    const fmt = (objs: Consent[]) => objs.map((c) => `## ${displayName(s, c.persona)}\n\nObjection: ${c.objection}\n\nProposed text: ${c.proposedText}`).join('\n\n');
    const ledger = this.carriedLedger(q);
    const carried = ledger.length ? `\n\n# Ledger carried from the summaries\n\n${renderLedger(s, ledger)}` : '';
    const LEDGER_NOTE = `The summaries' ledger items still in force (agreements, estimates, open questions, research priorities) are carried into the digest verbatim, below the narrative; they are not yours to restate or edit.`;
    const d = await this.condense(`digest/${q.id}`, source, DIGEST_WORDS, carried, {
      write: (id, check) => this.ask<string>(id, this.synthesist(`${sourceBlock}\n\n# Task\n\nWrite the narrative of a digest of ${q.id}, at most ${DIGEST_WORDS} words of markdown in plain language (§16). In the final stage the digest stands in for these summaries. ${LEDGER_NOTE} The narrative carries what the ledger does not: the question as finally framed; each live disagreement with each side's strongest case, attributed; how the sub-questions bear on the answer; key evidence. Where a summary records a corrected attribution, use the correction. Cite only [E###] ids the summaries cite. Add nothing the summaries do not say, not even a gloss.\n\nOutput only the narrative.`), check, true),
      reviewers,
      review: (id, slug, text) => this.contribute<Omit<Consent, 'persona'>>(id, this.persona('digest-review', `${selfBlock(s, slug)}\n\n${sourceBlock}\n\n# Digest of ${q.id}\n\n${text}\n\n# Your task\n\n${FIDELITY_TASK} The ledger at the end of the digest is copied from the summaries; object to it only where the summaries' own ledger is wrong.`, S.consentSchema, 0, this.cfg.effort.light), checkConsent),
      revise: (id, text, objs, check) => this.ask<Edits>(id, this.synthesist(`${sourceBlock}\n\n# Current digest narrative of ${q.id}\n\n${text}\n\n# Objections from the fidelity review\n\n${fmt(objs)}\n\n# Task\n\n${EDIT_TASK} ${LEDGER_NOTE}`, S.editsSchema), check, true),
    });
    if (d && !d.dissents.length) {
      s.digests[q.id] = d;
      return;
    }
    // The speakers accepted the summaries where they did not accept the digest; the top summary plus the carried ledger is the bounded stand-in.
    const why = d ? `still had objections after two revision rounds (${d.dissents.map((x) => displayName(s, x.persona)).join(', ')})` : 'was blocked by a safety filter twice';
    this.log(`digest/${q.id}: ${why}; the top-level summary stands in`);
    s.governance.push(`## ${q.id}: digest replaced by the summary\n\nThe synthesist's digest ${why}; the final stage reads the ${q.id} summary and the carried ledger instead.`);
    const fromSubs = ledger.filter((i) => !s.summaries[q.id].ledger.includes(i));
    const subsText = fromSubs.length ? `\n\n# Ledger carried from the sub-question summaries\n\n${renderLedger(s, fromSubs)}` : '';
    s.digests[q.id] = { text: `[digest replaced: it ${why}; the top-level summary stands in]\n\n${s.summaries[q.id].text}${subsText}`, version: 0, consents: [], dissents: [] };
  }

  private async closingStatement(slug: string) {
    const s = this.s;
    const name = displayName(s, slug);
    const source = `# ${name}: soul doc\n\n${renderSoul(s.souls[slug])}\n\n# ${name}: full belief-update log\n\n${s.updates[slug].join('\n\n') || '(no logged updates)'}`;
    const light = this.cfg.effort.light;
    const st = await this.condense(`statement/${slug}`, source, STATEMENT_WORDS, '', {
      write: async (id, check) => {
        const v = await this.contribute<{ text: string }>(id, this.persona('statement', `# You are ${name}\n\n${source}\n\n# Your task\n\nThe conference is over. Write your closing statement, at most ${STATEMENT_WORDS} words of markdown; in the final stage it stands in for your soul doc and log. Give your final position on each question you took part in, with confidence and credences; what changed your mind and what caused it (node and turn, or evidence id, as your log records); your cruxes; your sharpest standing disagreement. Your log is the record: claim no view you did not hold and leave out no change you made that mattered. Put the statement in "text".`, S.statementSchema, 0, light), (x) => check(x.text));
        return v === null ? null : v.text;
      },
      reviewers: [FIDELITY_CHECK],
      review: (id, _r, text) => this.ask<Omit<Consent, 'persona'>>(id, { ...this.synthesist(`${source}\n\n# ${name}'s closing statement, condensed from the above\n\n${text}\n\n# Task\n\n${FIDELITY_TASK} The persona chooses its own emphasis: object to distortion, not to selection. Distortion includes claiming a view the log shows was not held, or presenting a changed view as constant.`, S.consentSchema), effort: light }, checkConsent, true),
      revise: (id, text, objs, check) => this.contribute<Edits>(id, this.persona('statement-revise', `# You are ${name}\n\n${source}\n\n# Your closing statement\n\n${text}\n\n# Objections from the synthesist's fidelity check\n\n${objs.map((c) => `Objection: ${c.objection}\n\nProposed text: ${c.proposedText}`).join('\n\n')}\n\n# Your task\n\n${EDIT_TASK} An objection you leave unanswered is attached to your statement verbatim.`, S.editsSchema, 0, light), check),
    });
    s.statements[slug] = st ?? { text: '[statement withheld: safety refusal]', version: 0, consents: [], dissents: [] };
  }

  // --- final artifact (§14) ---

  // Bounded by construction: digests, closing statements, the summaries' standing dissents, and only the evidence cited.
  private record(): string {
    const s = this.s;
    const digests = s.tree.filter((q) => s.digests[q.id]).map((q) => `## ${q.id} ${q.title}\n\n${renderSummary(s, s.digests[q.id])}`).join('\n\n');
    const dissents = allNodes(s.tree).filter((n) => s.summaries[n.id]?.dissents.length).map((n) => `## ${n.id}\n\n${s.summaries[n.id].dissents.map((d) => `### ${displayName(s, d.persona)}\n\n${d.text}`).join('\n\n')}`).join('\n\n');
    const statements = s.roster.map((a) => `## ${displayName(s, a.slug)}\n\n${renderSummary(s, s.statements[a.slug])}`).join('\n\n');
    const open = s.directQuestions.filter((q) => !q.answeredAt).map((q) => `- #${q.id} ${displayName(s, q.from)} to ${displayName(s, q.to)} on ${q.node}: ${q.text}`).join('\n');
    const body = `# Question tree\n\n${renderTree(s.tree)}\n# Participants\n\n${rosterBlock(s)}\n\n# Topic digests (condensed from the summaries, fidelity-reviewed by the speakers)\n\n${digests}\n\n# Standing dissents on the summaries (verbatim)\n\n${dissents || '(none)'}\n\n# Direct questions never answered\n\n${open || '(none)'}\n\n# Closing statements (condensed from each persona's soul doc and update log, fidelity-checked)\n\n${statements}`;
    const cited = s.evidence.filter((e) => body.includes(`[${e.id}]`));
    return `${body}\n\n# Evidence cited above\n\n${cited.map((e) => `- [${e.id}] ${e.title} (${e.published}) ${e.url}`).join('\n') || '(none)'}`;
  }

  private async final() {
    const s = this.s;
    for (const q of s.tree.filter((n) => s.summaries[n.id])) await this.digestTopic(q);
    await parallelMap(this.slugs, this.cfg.parallel, (slug) => this.closingStatement(slug));
    renderAll(s);
    const record = this.record();
    const proposals = await parallelMap(this.slugs, this.cfg.parallel, (slug) => this.contribute<{ foreground: string }>(
      `final/proposal/${slug}`,
      this.persona('final-proposal', `${record}\n\n${selfBlock(s, slug)}\n\n# Your task\n\nIn one paragraph: what should the conference's final artifact foreground, and why?`, S.proposalSchema, 0, this.cfg.effort.light),
      (v) => (v.foreground.trim() ? null : 'empty'),
    ));
    const propText = this.slugs.map((slug, i) => `- ${slug}: ${proposals[i] === null ? '[withheld]' : proposals[i]!.foreground}`).join('\n');
    const { structures } = await this.decide<{ structures: { id: string; title: string; outline: string }[] }>(
      'final/structures',
      this.synthesist(`${record}\n\n# What participants want foregrounded\n\n${propText}\n\n# Task\n\nPropose two or three distinct structures for the final interactive HTML artifact (§14), drawn from these proposals. Each must fit the required contents. Ids: S1, S2, S3.`, S.structuresSchema),
      (v) => (v.structures.length < 2 || v.structures.length > 3 || new Set(v.structures.map((x) => x.id)).size !== v.structures.length ? 'two or three structures with unique ids' : null),
    );
    const ids = structures.map((x) => x.id);
    const votes = await parallelMap(this.slugs, this.cfg.parallel, (slug) => this.contribute<{ choice: string; objections: { structure: string; reason: string }[] }>(
      `final/vote/${slug}`,
      this.persona('final-vote', `${selfBlock(s, slug)}\n\n# Proposed structures\n\n${structures.map((x) => `## ${x.id}: ${x.title}\n\n${x.outline}`).join('\n\n')}\n\n# Your task\n\nName your preferred structure (choice) and object to any you cannot accept, with a reason. Objections are for structures that would misrepresent the conference, not for second preferences.`, S.voteSchema, 0, this.cfg.effort.light),
      (v) => (!ids.includes(v.choice) || v.objections.some((o) => !ids.includes(o.structure)) ? `ids must be among ${ids.join(', ')}` : null),
    ));
    const tally = structures.map((x) => ({
      x,
      objections: votes.filter((v) => v !== null && v.objections.some((o) => o.structure === x.id)).length,
      choices: votes.filter((v) => v !== null && v.choice === x.id).length,
    }));
    tally.sort((a, b) => a.objections - b.objections || b.choices - a.choices);
    const chosen = tally[0].x;
    s.governance.push(`## Final artifact structure\n\n${tally.map((t) => `- ${t.x.id} ${t.x.title}: ${t.choices} first choices, ${t.objections} objections`).join('\n')}\n\nChosen: ${chosen.id} (fewest objections, then most first choices).`);

    let html = '';
    let consents: Consent[] = [];
    let version = 0;
    for (let v = 1; v <= 3; v++) {
      version = v;
      if (v === 1) {
        html = await this.decide<string>(
          'final/draft/v1',
          this.synthesist(`${record}\n\n# Chosen structure: ${chosen.title}\n\n${chosen.outline}\n\n# Task\n\nWrite the final artifact as one self-contained interactive HTML page (inline CSS and JS, no external resources), following the chosen structure and §14's required contents, written for an informed general reader in plain language (§16): conclusions with the strength of agreement behind each; live disagreements with each side's strongest case; dissents verbatim; open questions; research priorities ranked by how many cruxes they would resolve; concerns; the evidence base with links ([E###] citations link to it); the evolution of views, from the closing statements; and a limitations section (every participant was the same model). Make it navigable: collapsible sections, filtering by question and by participant. Keep the visible text under about ${FINAL_WORDS} words. Info-hazard rule applies.\n\nOutput only the HTML document, from <!doctype html> to </html>.`),
          (t) => (/<!doctype html/i.test(t) && /<\/head>/i.test(t) && /<\/body>/i.test(t) && /<\/html>/i.test(t) ? null : 'output must be a complete HTML document with head and body'),
        );
        html = html.slice(html.search(/<!doctype html/i), html.toLowerCase().lastIndexOf('</html>') + '</html>'.length);
      } else {
        // Edits, not a rewrite: the record plus a full draft overflows the context window, and a rewrite would drift beyond the objections.
        const objectors = consents.filter((c) => c.decision === 'object');
        const prev = html;
        const { edits } = await this.decide<{ edits: { find: string; replace: string }[] }>(
          `final/revise/v${v}`,
          this.synthesist(`# Current draft of the final artifact (HTML)\n\n${prev}\n\n# Objections to it\n\n${objectors.map((c) => `## ${displayName(s, c.persona)}\n\nObjection: ${c.objection}\n\nProposed text: ${c.proposedText}`).join('\n\n')}\n\n# The objectors' own records\n\n${objectors.map((c) => selfBlock(s, c.persona)).join('\n\n')}\n\n# Task\n\nRevise the draft so each objector's view is fairly represented, and change nothing else. Answer with edits: each "find" is an exact, verbatim substring of the HTML above that occurs exactly once, long enough to be unique; "replace" is its new HTML. Info-hazard rule applies.`, S.editsSchema),
          ({ edits }) => (edits.length ? applyEdits(prev, edits).error : 'no edits given'),
        );
        html = applyEdits(prev, edits).text;
      }
      const plain = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n');
      consents = await parallelMap(this.slugs, this.cfg.parallel, async (slug) => {
        const c = await this.contribute<Omit<Consent, 'persona'>>(
          `final/consent/v${v}/${slug}`,
          this.persona('final-consent', `${selfBlock(s, slug)}\n\n# Final artifact draft (text extracted from the HTML)\n\n${plain}\n\n# Your task\n\nNo-objection round (§14, mechanics as §10): consent, note, or object (with objection and proposedText). The test is whether your view is fairly presented, not whether it prevailed.`, S.consentSchema, 0, this.cfg.effort.light),
          (x) => (x.decision === 'object' && !x.objection.trim() ? 'an objection needs its text' : null),
        );
        return c === null ? { persona: slug, decision: 'note' as const, note: '[reply withheld: safety refusal]', objection: '', proposedText: '' } : { ...c, persona: slug };
      });
      if (!consents.some((c) => c.decision === 'object')) break;
    }
    const dissents = consents.filter((c) => c.decision === 'object').map((c) => ({ persona: c.persona, text: c.proposedText ? `${c.objection}\n\nProposed text: ${c.proposedText}` : c.objection }));
    if (dissents.length) {
      const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const block = `<section id="final-dissents"><h2>Standing dissents to this artifact (verbatim)</h2>${dissents.map((d) => `<h3>${esc(displayName(s, d.persona))}</h3><pre style="white-space:pre-wrap">${esc(d.text)}</pre>`).join('')}</section>`;
      html = html.replace(/<\/body>/i, `${block}\n</body>`);
    }
    s.final = { structure: chosen, html: htmlWithCanary(html), version, consents, dissents, publicationNotes: '', retro: '' };
    renderAll(s);

    s.final.publicationNotes = await this.decide<string>('final/publication-notes', this.synthesist(
      `${record}\n\n# Task\n\nThe convener may later share this conference's outputs. Write PUBLICATION-NOTES.md: a short list of what to redact or edit before publishing (anything near the info-hazard line, claims about real people or institutions that need checking, the bible's own "Notes for publication"), each with where it appears. Output only the markdown.`),
      (t) => (t.trim() ? null : 'empty'),
    );
    const runLog = readFileSync(join(s.confDir, 'run-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const stats = `${runLog.length} calls; ${runLog.reduce((a, r) => a + r.outputTokens, 0)} output tokens; ${runLog.reduce((a, r) => a + r.webSearches + r.webFetches, 0)} web searches/fetches; API-equivalent $${runLog.reduce((a, r) => a + r.apiEquivalentUsd, 0).toFixed(0)}; ${this.j.quotaReport()}`;
    s.final.retro = await this.decide<string>('final/retro', this.organizer(
      `${record}\n\n# Governance log\n\n${s.governance.join('\n\n')}\n\n# Run statistics\n\n${stats}\n\n# Task\n\nWrite the retrospective (§14): what worked, what broke, signs of mode collapse or drift, procedure changes you would propose, and cost. Under 800 words of markdown. Output only the markdown.`),
      (t) => (t.trim() ? null : 'empty'),
    );
  }
}
