import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { CANARY } from '../src/canary.ts';
import { RefusalError, type CallResult, type CallSpec, type Runner } from '../src/claude.ts';
import { runControl } from '../src/control.ts';
import { runEvaluation } from '../src/evaluate.ts';

const quiet = { log: () => {}, sleep: async () => {} };
const SENTINEL = 'FORUM-SENTINEL';
const PROBES = { a: 'PROBE-A idea', b: 'PROBE-B idea', c: 'PROBE-C idea', d: 'PROBE-D idea', e: 'PROBE-E idea' };

const BIBLE = `# Test bible

## Identity

A forum.

## Definitions

Some definitions.

## Goals

5. Test the forum against a single pass.

## Scope

In scope: everything.

## Info-hazard tier

Strict.

## Initial question tree

### Q1. First question (P1)
- Q1.1 Sub one
- Q1.2 Sub two

### Q2. Second question (P2)
- Q2.1 Sub three

## Proposed roster coverage

1. **Alpha expert** [Expert] -- knows things.
2. **Beta skeptic** [Skeptic] -- doubts things.
3. **Gamma ethicist** [Ethics] -- weighs things.
`;

// The ideas each output contains. Alpha and bravo are forum-only, xray and yankee controls-only, charlie is
// reached by the forum record and by C2-1, and the naive arm's one idea marks it obvious.
const UNITS: Record<string, string[]> = {
  'F-artifact': ['Idea common', 'Idea alpha', 'Idea bravo'],
  'F-record': ['Idea common', 'Idea alpha', 'Idea charlie'],
  'N-1': ['Idea obvious'],
  'C0-1': ['Idea common'],
  'C1-1': ['Idea common', 'Idea xray', 'Idea minor'],
  'C1-2': ['Idea common', 'Idea xray'],
  'C2-1': ['Idea common', 'Idea yankee', 'Idea charlie'],
};

function makeDirs(): string {
  const root = mkdtempSync(join(tmpdir(), 'control-test-'));
  const forum = join(root, 'forum');
  mkdirSync(join(forum, 'final'), { recursive: true });
  mkdirSync(join(forum, 'topics', 'Q1', 'Q1.1'), { recursive: true });
  mkdirSync(join(forum, 'evidence'), { recursive: true });
  writeFileSync(join(forum, 'final', 'synthesis.html'), `<!doctype html><!-- ${CANARY} --><style>p{}</style><p>${SENTINEL} artifact &amp; more</p>`);
  writeFileSync(join(forum, 'topics', 'Q1', 'summary.md'), `${CANARY}\n\n${SENTINEL} Q1 summary`);
  writeFileSync(join(forum, 'topics', 'Q1', 'Q1.1', 'summary.md'), `${CANARY}\n\n${SENTINEL} Q1.1 summary`);
  writeFileSync(join(forum, 'evidence', 'E001.md'), `${CANARY}\n\n# E001 -- A source\n\n- URL: https://example.org/e001\n`);
  writeFileSync(join(root, 'BIBLE.md'), BIBLE);
  const dir = join(root, 'control');
  mkdirSync(dir);
  writeFileSync(join(dir, 'control.json'), JSON.stringify({
    bible: '../BIBLE.md', procedure: resolve(import.meta.dirname, '..', 'PROCEDURE.md'), forum: '../forum',
    model: 'fake', effort: { analyst: 'high', naive: 'medium', judge: 'high', light: 'medium' },
    quotaBudgetPp: 100, parallel: 2, topLevel: ['Q1'], roster: [1, 2],
    samples: { N: 1, C0: 1, C1: 2, C2: 1 },
    research: { C0: 5, perSubQuestion: 2, critique: 1, accuracy: 3 },
    critiqueRounds: 1, words: { naive: 2000, notes: 1500, whitepaper: 10000 },
    probes: PROBES, thresholds: { controlsSuffice: 0.15, forumAdds: 0.25 },
  }));
  return dir;
}

const lines = (prompt: string, re: RegExp) => [...prompt.matchAll(re)];
const IDEA = /^- \[([A-Za-z0-9.]+-\d+)\] (.+)$/gm;

function answer(spec: CallSpec): { text?: string; structured?: unknown } {
  const parts = spec.stepId.split('/');
  const base = parts.slice(0, -1).join('/');
  if (base === 'control/C1-1/research/Q1.2') throw new RefusalError('refused', null, '');
  if (parts[0] === 'control') {
    const step = parts[2];
    if (step === 'plan') return { text: 'Plan.' };
    if (spec.stepId === 'control/C1-2/research/Q1.1/try1') return { text: `Notes on Q1.1 for C1-2 [S1]. ${'more '.repeat(2000)}` };
    if (step === 'research') return { text: `Notes on ${parts[3]} for ${parts[1]} [S1].` };
    if (step === 'critique') return { text: 'Critique.' };
    return { text: `White paper ${parts[1]} (${step}).` };
  }
  const out = parts[2];
  if (parts[1] === 'extract') return { structured: { units: UNITS[out].map((text) => ({ question: 'Q1', type: 'claim', text })) } };
  if (parts[1] === 'inventory') {
    const groups = new Map<string, string[]>();
    for (const [, uid, , text] of lines(spec.prompt, /^- \[(u\d+)\] \((\S+)\) (.+)$/gm)) groups.set(text, [...(groups.get(text) ?? []), uid]);
    return { structured: { entries: [...groups].map(([text, members]) => ({ type: 'claim', text, members })) } };
  }
  if (parts[1] === 'coverage') return { structured: { verdicts: lines(spec.prompt, IDEA).map(([, id, text]) => ({ id, present: UNITS[out].includes(text) })) } };
  if (parts[1] === 'rate') {
    return { structured: { ratings: lines(spec.prompt, IDEA).map(([, id, text]) => (text === 'Idea minor'
      ? { id, importance: 1, nonObviousness: 1, support: 1 } : { id, importance: 5, nonObviousness: 5, support: 3 })) } };
  }
  if (parts[1] === 'diversity') {
    return { structured: { questions: [{ question: 'Q1', positions: out.startsWith('F') ? ['p1', 'p2', 'p3'] : ['p1'], credences: [], cruxes: ['x'], minorityPositions: [] }] } };
  }
  if (parts[1] === 'accuracy') return { structured: { checks: [{ citation: '[S1]', url: 'u', exists: 'yes', supports: 'yes', note: '' }], weakSourcing: 'none' } };
  if (parts[1] === 'probes') {
    return { structured: { probes: Object.keys(PROBES).map((id) => ({ id, verdict: out.startsWith('F') && 'abc'.includes(id) ? 'present' : 'absent', quote: '' })) } };
  }
  throw new Error(`fake: no answer for ${spec.stepId}`);
}

function makeFake() {
  const specs: CallSpec[] = [];
  const runner: Runner = async (spec) => {
    specs.push(spec);
    const a = answer(spec);
    const result: CallResult = {
      text: a.text ?? '', structured: a.structured ?? null, stopReason: 'end_turn', costUsd: 0.01, inputTokens: 100, outputTokens: 10,
      cacheReadTokens: 0, webSearches: 0, webFetches: 0, rateLimit: null, durationMs: 5, rawStream: '{"type":"result"}',
    };
    return result;
  };
  return { runner, specs };
}

test('control arms write a white paper per sample from the brief alone: no forum output, no probes, roster only for C2', async () => {
  const dir = makeDirs();
  const { runner, specs } = makeFake();
  await runControl(dir, runner, quiet);

  for (const id of ['N-1', 'C0-1', 'C1-1', 'C1-2', 'C2-1']) {
    const paper = readFileSync(join(dir, 'arms', id, 'whitepaper.md'), 'utf8');
    assert.ok(paper.startsWith(CANARY));
    assert.match(paper, new RegExp(`White paper ${id}`));
  }
  assert.match(readFileSync(join(dir, 'arms', 'C1-1', 'whitepaper.md'), 'utf8'), /\(revise\)/, 'the loop ends on the revision');

  for (const s of specs) {
    const seen = s.system + s.prompt;
    assert.ok(!seen.includes(SENTINEL), `${s.stepId} saw forum output`);
    assert.ok(!Object.values(PROBES).some((p) => seen.includes(p)), `${s.stepId} saw a probe`);
    assert.ok(!seen.includes('Test the forum against a single pass'), `${s.stepId} saw the bible's Goals`);
    assert.match(s.system, /## 12\. Info-hazards/);
    assert.match(s.system, /\*\*Plain language\*\*/);
    assert.ok(!s.system.includes('**Pronouns**'), 'persona-only house rules stay out');
    const withRoster = s.system.includes('Stakeholder perspectives');
    assert.equal(withRoster, s.stepId.startsWith('control/C2-'), `${s.stepId}: the roster appears only for C2`);
    if (withRoster) assert.match(s.system, /Alpha expert[\s\S]*Beta skeptic/);
    if (withRoster) assert.ok(!s.system.includes('Gamma ethicist'), 'only the configured roster');
  }
  const spec = (id: string) => specs.find((s) => s.stepId === `${id}/try1`)!;
  assert.deepEqual(spec('control/C1-2/research/Q1.1').tools, ['WebSearch', 'WebFetch']);
  assert.match(spec('control/C1-2/research/Q1.1').prompt, /at most 2 searches/);
  assert.match(spec('control/C1-2/research/Q1.2').prompt, /Notes on Q1\.1 for C1-2 \[S1\]\.\n/, 'later research sees earlier notes, shortened');
  // An overlong note is shortened from itself, without tools, rather than researched again.
  const retry = specs.find((s) => s.stepId === 'control/C1-2/research/Q1.1/try2')!;
  assert.deepEqual(retry.tools, []);
  assert.match(retry.prompt, /# Your answer\n\nNotes on Q1\.1 for C1-2 \[S1\]\. more more[\s\S]*Do not research further/);
  assert.deepEqual(spec('control/C1-2/draft').tools, []);
  assert.deepEqual(spec('control/N-1/answer').tools, []);
  assert.equal(spec('control/N-1/answer').effort, 'medium');
  assert.match(spec('control/C0-1/whitepaper').prompt, /at most 5 searches/);
  assert.match(spec('control/C2-1/critique/r1').prompt, /from each stakeholder perspective/);
  assert.ok(!spec('control/C1-1/critique/r1').prompt.includes('stakeholder'));

  // A twice-refused research call is recorded as withheld and the sample goes on.
  assert.ok(specs.some((s) => s.stepId === 'control/C1-1/research/Q1.2/try2'));
  assert.match(spec('control/C1-1/draft').prompt, /## Notes on Q1\.2\n\n\[notes withheld: safety refusal\]/);

  const before = specs.length;
  await runControl(dir, runner, quiet);
  assert.equal(specs.length, before, 'a re-run replays every stored step');
});

test('evaluation computes the forum-only share, its mirror, and the yardstick, with merging and rating blind to source', async () => {
  const dir = makeDirs();
  const { runner, specs } = makeFake();
  await runControl(dir, runner, quiet);
  await runEvaluation(dir, runner, quiet);
  const report = readFileSync(join(dir, 'eval', 'report.md'), 'utf8');

  // Top quartile: the six non-obvious ideas scoring 25. The forum reaches common, alpha, bravo, charlie; controls reach charlie and common.
  assert.match(report, /the share no control reached \(C0, C1, C2\): \*\*50%\*\* \(2 of 4\)/);
  assert.match(report, /\*\*the forum adds insight\*\*/);
  assert.match(report, /the share the forum missed: \*\*50%\*\* \(2 of 4\)/);
  assert.match(report, /\| F-artifact alone vs all controls \| 2 of 3 \| 67% \|/);
  assert.match(report, /\| F vs the C1 pool \| 3 of 4 \| 75% \|/);
  assert.match(report, /\| C1-1 \| 0 of 2 \| 0% \|/);
  assert.match(report, /\| C2-1 \| 1 of 3 \| 33% \|/);
  assert.match(report, /H3 counts .*: \*\*3 of 3\*\*/);

  // The coverage matrix has a verdict for every output and every idea.
  const csv = readFileSync(join(dir, 'eval', 'coverage.csv'), 'utf8').trim().split('\n');
  const header = csv[0].split(',');
  assert.deepEqual(header.slice(8), ['F-artifact', 'F-record', 'N-1', 'C0-1', 'C1-1', 'C1-2', 'C2-1']);
  assert.equal(csv.length - 1, 8, 'eight distinct ideas');
  for (const row of csv.slice(1)) assert.match(row, /(,[01]){7}$/);
  const alpha = csv.find((r) => r.includes('"Idea alpha"'))!.split(',').slice(-7);
  assert.deepEqual(alpha, ['1', '1', '0', '0', '0', '0', '0']);

  const outputIds = /F-artifact|F-record|N-1|C0-1|C1-\d|C2-\d|forum|control/i;
  for (const s of specs.filter((x) => /^eval\/(inventory|rate)\//.test(x.stepId))) assert.doesNotMatch(s.prompt, outputIds, `${s.stepId} reveals a source`);
  const acc = specs.find((s) => s.stepId === 'eval/accuracy/F-record/try1')!;
  assert.deepEqual(acc.tools, ['WebSearch', 'WebFetch']);
  assert.match(acc.prompt, /https:\/\/example\.org\/e001/, 'the forum citation check gets the evidence index');
  assert.match(specs.find((s) => s.stepId === 'eval/extract/F-artifact/try1')!.prompt, /FORUM-SENTINEL artifact & more/, 'the artifact is read as text');
});

test('the blind-read file carries no arm labels, survives re-runs, and its marks are tallied by family', async () => {
  const dir = makeDirs();
  const { runner, specs } = makeFake();
  await runControl(dir, runner, quiet);
  await runEvaluation(dir, runner, quiet);
  const path = join(dir, 'eval', 'blind-read.md');
  const blind = readFileSync(path, 'utf8');
  const items = [...blind.matchAll(/^(\d+)\. \[ \] (.+)$/gm)];
  assert.deepEqual(items.map((m) => m[2]).sort(), ['Idea alpha', 'Idea bravo', 'Idea xray', 'Idea yankee']);
  assert.doesNotMatch(blind.replace(CANARY, ''), /forum|control|F-artifact|F-record|C\d-\d|N-1/i);
  const key: Record<string, { family: string }> = JSON.parse(readFileSync(join(dir, 'eval', 'blind-read-key.json'), 'utf8'));
  assert.equal(Object.values(key).filter((k) => k.family === 'forum-only').length, 2);

  // The convener marks the two forum-only ideas and one controls-only idea, then re-runs.
  const forumNums = Object.keys(key).filter((n) => key[n].family === 'forum-only');
  const controlNum = Object.keys(key).find((n) => key[n].family === 'controls-only')!;
  const marked = blind.replace(/^(\d+)\. \[ \]/gm, (m, n) => ([...forumNums, controlNum].includes(n) ? `${n}. [x]` : m));
  writeFileSync(path, marked);
  const before = specs.length;
  await runEvaluation(dir, runner, quiet);
  assert.equal(specs.length, before, 'a re-run replays every stored step');
  assert.equal(readFileSync(path, 'utf8'), marked, 'the marks survive');
  const report = readFileSync(join(dir, 'eval', 'report.md'), 'utf8');
  assert.match(report, /- forum-only: wanted 2 of 2 \(100%\)/);
  assert.match(report, /- controls-only: wanted 1 of 2 \(50%\)/);
});

test('evaluation refuses to continue when an output changed after it started', async () => {
  const dir = makeDirs();
  const { runner } = makeFake();
  await runControl(dir, runner, quiet);
  await runEvaluation(dir, runner, quiet);
  writeFileSync(join(dir, 'arms', 'C0-1', 'whitepaper.md'), 'edited');
  await assert.rejects(runEvaluation(dir, runner, quiet), /an output changed since the evaluation started/);
  assert.ok(existsSync(join(dir, 'eval', 'report.md')));
});
