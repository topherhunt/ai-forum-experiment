import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CANARY } from '../src/canary.ts';
import { parseStream, RefusalError } from '../src/claude.ts';
import { Journal, PauseSignal } from '../src/journal.ts';
import { parallelMap, section } from '../src/model.ts';
import { runConference, sourceKey } from '../src/program.ts';
import { makeConference, makeFake } from './fake.ts';

const quiet = { log: () => {}, sleep: async () => {} };

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const sub of ['topics', 'personas', 'evidence', 'final']) {
    const root = join(dir, sub);
    for (const e of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (e.isFile()) out[join(e.parentPath, e.name).slice(dir.length)] = readFileSync(join(e.parentPath, e.name), 'utf8');
    }
  }
  for (const f of ['questions.md', 'governance-log.md']) out[f] = readFileSync(join(dir, f), 'utf8');
  return out;
}

test('a full tiny conference renders threads, objection-driven summary revision, governance, and a canaried final artifact', async () => {
  const dir = makeConference();
  const { runner, calls } = makeFake();
  const s = await runConference(dir, runner, quiet);

  // Governance adopted the nominated question, and it was deliberated.
  assert.match(readFileSync(join(dir, 'questions.md'), 'utf8'), /Q3\. Third question \(P3\)/);
  assert.ok(existsSync(join(dir, 'topics', 'Q3', 'summary.md')));
  // Q1.1 got its own thread; Q1.2 was folded into Q1's integrative thread.
  assert.ok(existsSync(join(dir, 'topics', 'Q1', 'Q1.1', 'thread.md')));
  assert.ok(!existsSync(join(dir, 'topics', 'Q1', 'Q1.2')));
  assert.deepEqual(s.folded.Q1, ['Q1.2']);

  const q11 = readFileSync(join(dir, 'topics', 'Q1', 'Q1.1', 'thread.md'), 'utf8');
  assert.ok(q11.startsWith(CANARY));
  assert.match(q11, /### #1 \w+ \((Expert|Skeptic|Ethics|Engineering)\) -- round 1/, 'speakers show as surname plus specialty label');
  assert.match(q11, /alpha-expert on Q1\.1 r1 \[E\d{3}\]/, 'new-evidence key is renumbered to an E id');
  assert.match(q11, /delta-engineer on Q1\.1 r2/, 'a persona asked a question joins the next round');
  assert.match(q11, /round 4, position/, 'the organizer-granted extra round precedes convergence');

  // Slate re-ask: the invalid first attempt was journaled, then a valid second one.
  assert.ok(calls.includes('slate/Q1.1/try1') && calls.includes('slate/Q1.1/try2'));

  // Beta objected to v1 of the Q1.1 summary and consented to v2.
  assert.equal(s.summaries['Q1.1'].version, 2);
  assert.equal(s.summaries['Q1.1'].dissents.length, 0);

  // A once-refused summary is re-asked with the safety reminder. A twice-refused one is retried in two parts; if that is
  // refused too it is withheld and flagged, and the run goes on.
  assert.ok(calls.includes('summary/Q1/v1/try2'));
  assert.match(readFileSync(join(dir, 'topics', 'Q1', 'summary.md'), 'utf8'), /Summary of Q1 v1/);
  assert.ok(calls.includes('summary/Q2/v1-split/a/try2') && !calls.some((c) => c.startsWith('summary/Q2/v1-split/b')));
  assert.match(readFileSync(join(dir, 'topics', 'Q2', 'summary.md'), 'utf8'), /summary withheld: safety refusal/);
  assert.match(readFileSync(join(dir, 'governance-log.md'), 'utf8'), /Q2: summary v1 withheld/);
  assert.ok(!calls.some((c) => c.startsWith('consent/Q2/')), 'no consent round on a withheld summary');
  assert.match(s.summaries.Q3.text, /^Summary of Q3 part one\.\n\n## Key evidence\n\nEvidence for Q3 \[E001\]\.\n\n## Open questions\n\n- \[Q3#1\] Q3 open question \(raised by \w+ \(Skeptic\)\)$/);
  assert.ok(calls.includes('consent/Q3/v1/alpha-expert/try1'), 'a summary written in two parts goes to consent like any other');

  // Summary ledgers: a holder off the roster is re-asked; items get harness ids; a parent restating a child's item supersedes it.
  assert.ok(calls.includes('summary/Q1.1/v1/try2'));
  assert.deepEqual(s.summaries['Q1.1'].ledger.map((i) => i.id), ['Q1.1#1', 'Q1.1#2']);
  assert.match(s.summaries['Q1.1'].text, /## Points of agreement\n\n- \[Q1\.1#1\] Q1\.1 agreement \(strength: broad; held by \w+ \(Expert\), \w+ \(Skeptic\)\)/);
  assert.deepEqual(s.summaries.Q1.ledger[0].supersedes, ['Q1.1#1']);

  // Direct questions: an unanswered one forces a re-ask; answer rounds run twice; one still open is listed in the final record.
  assert.ok(calls.includes('turn/Q1.1/r2/delta-engineer/try2'));
  assert.ok(calls.includes('turn/Q2/answers-r4/alpha-expert/try1') && calls.includes('turn/Q2/answers-r5/gamma-ethicist/try1'));
  assert.deepEqual(s.directQuestions.filter((q) => !q.answeredAt).map((q) => [q.to, q.node, q.text]), [['alpha-expert', 'Q2', 'One more?']]);
  assert.ok(s.directQuestions.filter((q) => q.answeredAt).length === 3);

  // Evidence carries its type and read status; re-citing a source after reading it in full upgrades the entry.
  const turnSource = s.evidence.find((e) => e.url === 'https://example.org/turn')!;
  assert.deepEqual([turnSource.sourceType, turnSource.read], ['secondary', 'full']);
  assert.match(readFileSync(join(dir, 'evidence', `${turnSource.id}.md`), 'utf8'), /Source type: secondary\n- Read: full/);

  // Soul updates must log every changed position; drift flags reach the persona (the fake checks beta's Q2 prompt) until the next watch.
  assert.ok(calls.includes('soul/Q1/beta-skeptic/try2'));
  assert.match(readFileSync(join(dir, 'governance-log.md'), 'utf8'), /Drift watch after Q1/);
  assert.deepEqual(s.drift, {});
  // Clusters are re-derived from views: gamma moved after Q1.
  assert.match(readFileSync(join(dir, 'governance-log.md'), 'utf8'), /Clusters re-derived after-Q1\n\nby position\n\n- \w+ \(Ethics\): c2 -> c1/);
  assert.equal(s.clusters['gamma-ethicist'], 'c1');

  // A turn still over length after three attempts keeps its shortest version instead of stopping the run.
  assert.equal(s.threads.Q1.find((t) => t.speaker === 'beta-skeptic' && t.round === 1)!.text.split(/\s+/).length, 765);

  // The refused turn is recorded as withheld, not dropped.
  assert.match(readFileSync(join(dir, 'topics', 'Q2', 'thread.md'), 'utf8'), /\[turn withheld: safety refusal\]/);

  // Soul updates and the final artifact.
  assert.match(readFileSync(join(dir, 'personas', 'alpha-expert', 'updates.md'), 'utf8'), /After Q1/);
  const html = readFileSync(join(dir, 'final', 'synthesis.html'), 'utf8');
  assert.match(html, /<meta name="canary"/);
  assert.match(html, /Final v1/);
  assert.match(readFileSync(join(dir, 'governance-log.md'), 'utf8'), /Chosen: S2/);

  // The final stage reads fidelity-reviewed condensations; objections to them are answered with edits.
  assert.ok(calls.includes('digest/Q1/v1/try2'), 'a digest citing evidence its source never cites is re-asked');
  assert.ok(calls.includes('statement/beta-skeptic/v1/try2'), 'a statement giving a percentage its source never gives is re-asked');
  // The digest is the edited narrative plus the ledger items still in force, verbatim; Q1.1#1 was superseded by Q1#1.
  assert.match(s.digests.Q1.text, /^Digest of Q1, with beta caveat\.\n\n# Ledger carried from the summaries\n\n## Points of agreement\n\n- \[Q1#1\] Q1 agreement, narrowed .*\n\n## Estimates\n\n- \[Q1\.1#2\] Q1\.1 estimate of 10-30% \[est\] \(held by \w+ \(Expert\)\)$/);
  assert.doesNotMatch(s.digests.Q1.text, /\[Q1\.1#1\]/, "the superseded item itself is dropped");
  assert.equal(s.digests.Q1.version, 2);
  assert.equal(s.statements['alpha-expert'].text, 'Statement of alpha-expert, who moved on Q1.');
  assert.equal(s.statements['alpha-expert'].dissents.length, 0);
  assert.match(readFileSync(join(dir, 'topics', 'Q1', 'digest.md'), 'utf8'), /Digest of Q1, with beta caveat/);
  assert.match(readFileSync(join(dir, 'personas', 'alpha-expert', 'statement.md'), 'utf8'), /Statement of alpha-expert, who moved on Q1/);
  // A digest still objected to after two revision rounds is replaced by the summary its speakers accepted.
  assert.ok(calls.includes('digest/Q3/v3/review/alpha-expert/try1'));
  assert.match(s.digests.Q3.text, /^\[digest replaced: it still had objections after two revision rounds \(\w+ \(Expert\)\); the top-level summary stands in\]\n\nSummary of Q3 part one\./);
  assert.match(readFileSync(join(dir, 'governance-log.md'), 'utf8'), /Q3: digest replaced by the summary/);

  // An objection to the final draft is answered with targeted edits, not a rewrite; an ambiguous edit is re-asked.
  assert.ok(calls.includes('final/revise/v2/try2') && !calls.some((c) => c.startsWith('final/draft/v2')));
  assert.match(html, /<p>Final v1<\/p><p>Beta doubts it\.<\/p><p>Second paragraph\.<\/p>/);
  assert.equal(s.final!.version, 2);
  assert.equal(s.final!.dissents.length, 0);
});

test('a run that crashes mid-way resumes without repeating finished calls and produces identical output', async () => {
  const clean = makeConference();
  const reference = makeFake();
  await runConference(clean, reference.runner, quiet);

  const dir = makeConference();
  const crashing = makeFake({ crashAfter: 40 });
  await assert.rejects(runConference(dir, crashing.runner, quiet), /simulated crash/);
  const resumed = makeFake();
  await runConference(dir, resumed.runner, quiet);

  assert.equal(crashing.calls.length + resumed.calls.length, reference.calls.length);
  assert.deepEqual(new Set([...crashing.calls, ...resumed.calls]).size, reference.calls.length, 'no call is made twice');
  assert.deepEqual(snapshot(dir), snapshot(clean));
});

test('the quota budget pauses the run, and rebaseline lets it continue to the same result', async () => {
  const reference = makeFake();
  await runConference(makeConference(), reference.runner, quiet);

  const dir = makeConference({ quotaBudgetPp: 5 });
  const fake = makeFake({ utilizationStep: 0.01 });
  let pauses = 0;
  for (;;) {
    try {
      await runConference(dir, fake.runner, quiet);
      break;
    } catch (e) {
      assert.ok(e instanceof PauseSignal, String(e));
      assert.match(e.message, /quota budget reached/);
      pauses++;
      new Journal(dir, fake.runner, { budgetPp: 5, log: () => {} }).rebaseline();
    }
  }
  assert.ok(pauses >= 2, `expected several pauses, got ${pauses}`);
  assert.equal(fake.calls.length, reference.calls.length);
});

test('a PAUSE file stops the run before any call', async () => {
  const dir = makeConference();
  writeFileSync(join(dir, 'PAUSE'), '');
  const fake = makeFake();
  await assert.rejects(runConference(dir, fake.runner, quiet), (e) => e instanceof PauseSignal && /PAUSE file/.test(e.message));
  assert.equal(fake.calls.length, 0);
});

test('a checkpoint pauses after setup until approved', async () => {
  const dir = makeConference({ checkpoints: ['setup'] });
  const fake = makeFake();
  await assert.rejects(runConference(dir, fake.runner, quiet), /checkpoint "setup" awaits approval/);
  assert.ok(existsSync(join(dir, 'personas', 'beta-skeptic', 'soul.md')));
  assert.ok(!fake.calls.some((c) => c.startsWith('openings/')));
  new Journal(dir, fake.runner, { budgetPp: 100, log: () => {} }).approve('setup');
  await runConference(dir, fake.runner, quiet);
  assert.ok(existsSync(join(dir, 'final', 'synthesis.html')));
});

test('convener inbox instructions reach governance once and are logged', async () => {
  const dir = makeConference({ topLevel: ['Q1'] });
  writeFileSync(join(dir, 'convener-inbox.md'), 'Please also consider X.');
  const fake = makeFake();
  await runConference(dir, fake.runner, quiet);
  const log = readFileSync(join(dir, 'governance-log.md'), 'utf8');
  assert.equal(log.match(/Please also consider X\./g)?.length, 1);
});

test('section() keeps headings inside code fences, so the soul template reaches persona drafting whole', () => {
  const procedure = readFileSync(join(import.meta.dirname, '..', 'PROCEDURE.md'), 'utf8');
  const template = section(procedure, '### 5.5');
  assert.match(template, /## Fixed/);
  assert.match(template, /## Evolving/);
  assert.doesNotMatch(template, /### 5\.6/);
});

test('parallelMap lets in-flight calls finish before rethrowing, so a restart cannot duplicate them', async () => {
  const finished: string[] = [];
  const run = parallelMap(['fails', 'slow'], 2, async (x) => {
    if (x === 'fails') throw new Error('boom');
    await new Promise((r) => setTimeout(r, 30));
    finished.push(x);
  });
  await assert.rejects(run, /boom/);
  assert.deepEqual(finished, ['slow']);
});

test('sourceKey gives one identity to a paper across arXiv mirrors, DOI resolvers, and URL cosmetics', () => {
  const arxiv = ['https://arxiv.org/abs/2504.16137', 'https://arxiv.org/pdf/2504.16137', 'https://www.arxiv.org/abs/2504.16137v2', 'http://arxiv.org/html/2504.16137v1#s3'];
  assert.deepEqual(new Set(arxiv.map(sourceKey)), new Set(['arxiv:2504.16137']));
  assert.equal(sourceKey('https://doi.org/10.1038/S41586-024-0001'), sourceKey('https://www.nature.com/articles/10.1038/s41586-024-0001.pdf'));
  assert.equal(sourceKey('https://example.org/report/'), sourceKey('http://www.example.org/report#summary'));
  assert.notEqual(sourceKey('https://example.org/item?id=1'), sourceKey('https://example.org/item?id=2'));
  assert.notEqual(sourceKey('https://arxiv.org/abs/2504.16137'), sourceKey('https://arxiv.org/abs/2504.16138'));
});

test('a roster line without a [Label] is rejected', async () => {
  const dir = makeConference();
  const bible = join(dir, 'BIBLE.md');
  writeFileSync(bible, readFileSync(bible, 'utf8').replace(' [Expert]', ''));
  await assert.rejects(runConference(dir, makeFake().runner, quiet), /needs the form "N\. \*\*Name\*\* \[Label\]/);
});

const STREAM = [
  { type: 'system', subtype: 'init' },
  { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.42, resetsAt: 1900000000 } } } },
  { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch' }, { type: 'tool_use', name: 'WebFetch' }, { type: 'text', text: 'hi' }] } },
  { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'done', structured_output: { a: 1 }, total_cost_usd: 0.5, duration_ms: 1234,
    usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 } },
];

test('parseStream extracts result, usage, web tool counts, and the weekly rate-limit reading', () => {
  const r = parseStream(STREAM.map((m) => JSON.stringify(m)).join('\n'));
  assert.equal(r.text, 'done');
  assert.deepEqual(r.structured, { a: 1 });
  assert.equal(r.inputTokens, 60);
  assert.equal(r.outputTokens, 40);
  assert.equal(r.webSearches, 1);
  assert.equal(r.webFetches, 1);
  assert.deepEqual(r.rateLimit, { utilization: 0.42, resetsAt: 1900000000, status: 'allowed' });
});

test('parseStream raises RefusalError on a refusal stop reason', () => {
  const refused = STREAM.map((m) => (m.type === 'result' ? { ...m, stop_reason: 'refusal' } : m));
  assert.throws(() => parseStream(refused.map((m) => JSON.stringify(m)).join('\n')), RefusalError);
});
