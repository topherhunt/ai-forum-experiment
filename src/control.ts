// The control arms of CONTROL-TEST.md: single-voice white papers on the forum's brief, as journaled steps.
// Arms see only the brief built here, never forum output; evaluate.ts compares them with the forum.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withCanary } from './canary.ts';
import type { Effort, Runner } from './claude.ts';
import { atomicWrite, Journal, type JournalOptions } from './journal.ts';
import { findNode, parallelMap, parseBible, section, type QNode } from './model.ts';
import { REFUSAL_CORRECTION, words } from './program.ts';

export const WEB = ['WebSearch', 'WebFetch'];

export type Arm = 'N' | 'C0' | 'C1' | 'C2';
export const ARMS: Arm[] = ['N', 'C0', 'C1', 'C2'];

export interface ControlConfig {
  bible: string; // paths relative to the control dir
  procedure: string;
  forum: string; // the forum conference dir under test
  model: string;
  effort: { analyst: Effort; naive: Effort; judge: Effort; light: Effort };
  quotaBudgetPp: number;
  parallel: number;
  topLevel: string[];
  roster: number[]; // archetype numbers C2 weighs: the forum's roster
  samples: Record<Arm, number>;
  research: { C0: number; perSubQuestion: number; critique: number; accuracy: number };
  critiqueRounds: number;
  words: { naive: number; notes: number; whitepaper: number };
  probes: Record<string, string>; // pre-registered; only the evaluation sees them
  thresholds: { controlsSuffice: number; forumAdds: number }; // forum-only share bounds
}

const KEYS = ['bible', 'procedure', 'forum', 'model', 'effort', 'quotaBudgetPp', 'parallel', 'topLevel', 'roster', 'samples', 'research',
  'critiqueRounds', 'words', 'probes', 'thresholds'];

export function loadControlConfig(dir: string): ControlConfig {
  const cfg = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8'));
  const missing = KEYS.filter((k) => !(k in cfg));
  if (missing.length) throw new Error(`control.json missing keys: ${missing.join(', ')}`);
  return cfg as ControlConfig;
}

export const sampleIds = (cfg: ControlConfig) => ARMS.flatMap((a) => Array.from({ length: cfg.samples[a] }, (_, i) => `${a}-${i + 1}`));

// --- calls ---

export interface Ask {
  kind: string;
  system: string;
  prompt: string;
  effort: Effort;
  tools: string[];
  schema?: object;
}

const TOO_LONG = 'too long: ';

export function tooLong(text: string, limit: number): string | null {
  const n = words(text);
  const ceiling = Math.floor(limit * 1.25);
  return n > ceiling ? `${TOO_LONG}the text is ${n} words; the limit is ${limit}, hard ceiling ${ceiling}. Cut to about ${Math.floor(limit * 0.9)} words.` : null;
}

// One validated answer per step id, as in program.ts: an invalid answer is re-asked with the objection appended,
// a first refusal once with the §12 reminder. A second refusal returns null, or the shortest overlong answer if there is
// one. An overlong text answer is shortened from that answer, without tools, so its research is not redone. After 3
// overlong answers the shortest stands.
export function makeAsk(j: Journal, model: string, log: (line: string) => void) {
  return function ask<T>(id: string, a: Ask, check: (v: T) => string | null = () => null): Promise<T | null> {
    return j.step(id, async () => {
      let correction = '';
      let tools = a.tools;
      let refusals = 0;
      let overlong: { value: T; words: number } | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const rec = await j.call({ ...a, model, stepId: `${id}/try${attempt}`, prompt: a.prompt + correction, tools });
        if (rec.refused) {
          if (++refusals === 2 || attempt === 3) return overlong ? overlong.value : null;
          log(`${id}: safety refusal; asking once more with the §12 reminder`);
          correction = REFUSAL_CORRECTION;
          tools = a.tools;
          continue;
        }
        const v = (a.schema ? rec.structured : rec.text) as T;
        const err = v === null || v === undefined ? 'no output' : check(v);
        if (!err) return v;
        if (err.startsWith(TOO_LONG)) {
          const n = Number(err.match(/(\d+) words/)![1]);
          if (!overlong || n < overlong.words) overlong = { value: v, words: n };
        }
        if (attempt === 3) break;
        log(`${id}: rejected answer (${err}); asking again`);
        if (err.startsWith(TOO_LONG) && !a.schema) {
          correction = `\n\n# Your answer\n\n${overlong!.value}\n\n# Correction\n\nThe harness rejected your answer above: ${check(overlong!.value)}\nReturn only the shortened answer. Drop secondary points rather than compressing every sentence, and keep the sources of the points you keep. Do not research further.`;
          tools = [];
        } else {
          correction = `\n\n# Correction\n\nThe harness rejected your previous answer: ${err}\nAnswer again, fixing that.`;
          tools = a.tools;
        }
      }
      if (overlong) return overlong.value;
      throw new Error(`${id}: no valid answer after 3 attempts`);
    });
  };
}

// --- the brief ---

// The §12 rule and the §16 bullets that apply to any writer (the persona-only ones are left out).
export function rulesBlock(procedure: string): string {
  const hazard = section(procedure, '## 12.').split('\n\n').slice(0, 2).join('\n\n');
  const style = section(procedure, '## 16.').split('\n').filter((l) => /^## |^- \*\*(Plain language|Numbers)\*\*/.test(l));
  if (style.length !== 3) throw new Error('PROCEDURE §16 lacks the Plain language or Numbers bullet');
  return `${hazard}\n\n${style.join('\n')}`;
}

// The bible's Definitions, Scope, and Info-hazard sections plus the questions in scope. Identity and Goals describe the
// forum (Goal 5 names this comparison), so they stay out; the roster appears only for C2.
export function controlBrief(bible: string, topLevel: string[], roster: number[] | null): string {
  const parts = ['## Definitions', '## Scope', '## Info-hazard tier'].map((h) => section(bible, h));
  parts.push(`## Questions\n\n${topLevel.map((q) => section(bible, `### ${q}.`)).join('\n\n')}`);
  if (roster) {
    const { archetypes } = parseBible(bible);
    const lines = roster.map((n) => {
      const a = archetypes.find((x) => x.n === n);
      if (!a) throw new Error(`control.json roster: no archetype ${n} in the bible`);
      return `- **${a.name}** -- ${a.description}`;
    });
    parts.push(`## Stakeholder perspectives\n\nInformed people who see these questions differently:\n\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

function analystSystem(rules: string, brief: string): string {
  return `You are an independent analyst writing a white paper, alone, on the questions in the brief below, for a thoughtful reader in policy, AI safety, or the informed public. Think hard. Test your own views against evidence. Where informed people disagree, give each side's strongest case rather than splitting the difference.

# Rules

${rules}

# The brief

${brief}`;
}

const contents = (limit: number) => `The white paper is at most ${limit} words, covers every question in the brief, and contains:
- conclusions on each question, with your confidence (a range with its basis, not a point);
- where informed people disagree, and each side's strongest case;
- cruxes: what each disagreement hinges on, and what evidence would settle it;
- open questions;
- research priorities;
- an evidence list: every source cited, with its URL, whether you read it in full or only a summary, and whether it is primary (paper, dataset, statute, official report), secondary (journalism, commentary), or tertiary (encyclopedia, aggregator).
Cite sources in the text as [S1], [S2], ... matching the evidence list. Cite only sources you opened.`;

const research = (n: number) => n > 0 ? `You may use web search and fetch, at most ${n} searches or fetches in total for this request.` : 'No web research for this request.';

const SOURCES = 'End with a Sources list: [S1] title, URL, read in full or summary only, primary/secondary/tertiary. List only sources you opened.';

// What C2 adds to each C1 step: the stakeholder perspectives, weighed one at a time by the same single voice.
const PERSPECTIVES = {
  plan: 'For each sub-question, name which of the stakeholder perspectives in the brief would disagree, and on what.',
  research: 'Look for the strongest case of each stakeholder perspective that bears on this sub-question, not only evidence for your own view.',
  draft: 'Weigh each stakeholder perspective in the brief in turn, and give each its strongest case wherever it bears.',
  critique: 'Critique the draft from each stakeholder perspective in the brief in turn: what would that person object to, and what would they insist the draft leaves out?',
};

// --- the program ---

export async function runControl(dir: string, runner: Runner, opts: Omit<JournalOptions, 'budgetPp'>): Promise<void> {
  const cfg = loadControlConfig(dir);
  const j = new Journal(dir, runner, { ...opts, budgetPp: cfg.quotaBudgetPp });
  const ask = makeAsk(j, cfg.model, opts.log);
  const bible = readFileSync(resolve(dir, cfg.bible), 'utf8');
  const rules = rulesBlock(readFileSync(resolve(dir, cfg.procedure), 'utf8'));
  const { questions } = parseBible(bible);
  const subs: QNode[] = cfg.topLevel.flatMap((q) => {
    const node = findNode(questions, q);
    if (!node) throw new Error(`control.json topLevel: no ${q} in the bible`);
    return node.children;
  });
  const plain = analystSystem(rules, controlBrief(bible, cfg.topLevel, null));
  const withRoster = analystSystem(rules, controlBrief(bible, cfg.topLevel, cfg.roster));
  const W = cfg.words.whitepaper;
  const paperCheck = (limit: number) => (t: string) => (!t.trim() ? 'the text is empty' : tooLong(t, limit));
  const call = (kind: string, system: string, prompt: string, n: number, effort = cfg.effort.analyst): Ask =>
    ({ kind, system, prompt, effort, tools: n > 0 ? WEB : [] });
  const required = (id: string, v: string | null): string => {
    if (v === null) throw new Error(`${id}: refused twice; inspect state/raw/${id}/ and re-run to retry`);
    return v;
  };

  async function loop(id: string, system: string, persp: typeof PERSPECTIVES | null): Promise<string> {
    const extra = (k: keyof typeof PERSPECTIVES) => (persp ? ` ${persp[k]}` : '');
    const plan = required(`control/${id}/plan`, await ask<string>(`control/${id}/plan`, call('control-plan', system,
      `# Task: plan\n\nPlan your research and argument for the white paper. For each sub-question: your starting view and confidence, what would change your mind, and what to look up first.${extra('plan')} At most 800 words. ${research(0)}`, 0),
    paperCheck(800)));
    const notes: string[] = [];
    for (const node of subs) {
      const sid = `control/${id}/research/${node.id}`;
      const note = await ask<string>(sid, call('control-research', system,
        `# Your plan\n\n${plan}\n\n# Your notes so far\n\n${notes.join('\n\n') || '(none yet)'}\n\n# Task: research ${node.id}\n\n${node.id} ${node.title}\n\nResearch this sub-question to test your view: look for the strongest evidence on each side.${extra('research')} ${research(cfg.research.perSubQuestion)} Write notes of at most ${cfg.words.notes} words: findings, estimates with their basis, open questions, and how your view moved. ${SOURCES}`,
        cfg.research.perSubQuestion), paperCheck(cfg.words.notes));
      if (note === null) opts.log(`${sid}: refused twice; notes withheld`);
      notes.push(`## Notes on ${node.id}\n\n${note ?? '[notes withheld: safety refusal]'}`);
    }
    const allNotes = `# Your research notes\n\n${notes.join('\n\n')}`;
    let paper = required(`control/${id}/draft`, await ask<string>(`control/${id}/draft`, call('control-draft', system,
      `# Your plan\n\n${plan}\n\n${allNotes}\n\n# Task: draft\n\nWrite the white paper from your notes. ${contents(W)} Renumber the notes' sources into one list.${extra('draft')} ${research(0)}`, 0),
    paperCheck(W)));
    for (let r = 1; r <= cfg.critiqueRounds; r++) {
      const cid = `control/${id}/critique/r${r}`;
      const critique = await ask<string>(cid, call('control-critique', system,
        `# Current draft\n\n${paper}\n\n# Task: critique (round ${r} of ${cfg.critiqueRounds})\n\nCritique this draft as a demanding reviewer would: its weakest arguments, unsupported or overconfident numbers, missing considerations and positions, disagreements it smooths over, and claims its sources do not support.${extra('critique')} ${research(cfg.research.critique)} At most 1,200 words. ${SOURCES}`,
        cfg.research.critique), paperCheck(1200));
      if (critique === null) {
        opts.log(`${cid}: refused twice; this round's revision is skipped`);
        continue;
      }
      const rid = `control/${id}/revise/r${r}`;
      const revised = await ask<string>(rid, call('control-revise', system,
        `${allNotes}\n\n# Current draft\n\n${paper}\n\n# Critique\n\n${critique}\n\n# Task: revise\n\nRevise the white paper, answering the critique where it is right and holding your ground where it is wrong. Return the whole revised white paper. ${contents(W)} ${research(0)}`, 0),
      paperCheck(W));
      if (revised === null) opts.log(`${rid}: refused twice; the previous draft stands`);
      paper = revised ?? paper;
    }
    return paper;
  }

  async function sample(id: string): Promise<void> {
    const arm = id.split('-')[0] as Arm;
    let paper: string;
    if (arm === 'N') {
      const sid = `control/${id}/answer`;
      paper = required(sid, await ask<string>(sid, call('control-naive', plain,
        `# Task\n\nAnswer the questions in the brief in at most ${cfg.words.naive} words: your conclusions with your confidence, where informed people disagree, the cruxes, and the open questions. ${research(0)}`, 0, cfg.effort.naive),
      paperCheck(cfg.words.naive)));
    } else if (arm === 'C0') {
      const sid = `control/${id}/whitepaper`;
      paper = required(sid, await ask<string>(sid, call('control-single', plain,
        `# Task\n\nWrite the white paper in one pass. Research first to test your views. ${research(cfg.research.C0)} ${contents(W)}`, cfg.research.C0),
      paperCheck(W)));
    } else {
      paper = await loop(id, arm === 'C2' ? withRoster : plain, arm === 'C2' ? PERSPECTIVES : null);
    }
    atomicWrite(join(dir, 'arms', id, 'whitepaper.md'), withCanary(paper));
    opts.log(`${id}: white paper written (${words(paper)} words)`);
  }

  await parallelMap(sampleIds(cfg), cfg.parallel, sample);
  opts.log(`control arms complete; ${j.quotaReport()}`);
}
