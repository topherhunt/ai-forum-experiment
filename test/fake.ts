// A deterministic stand-in for `claude -p`: answers depend only on the step id and kind, never on call order.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RefusalError, type CallResult, type CallSpec, type Runner } from '../src/claude.ts';

export const SLUGS = ['alpha-expert', 'beta-skeptic', 'gamma-ethicist', 'delta-engineer'];

const BIBLE = `# Test forum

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
4. **Delta engineer** [Engineering] -- builds things.
`;

export function makeConference(overrides: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'forum-test-'));
  writeFileSync(join(dir, 'BIBLE.md'), BIBLE);
  writeFileSync(join(dir, 'conference.json'), JSON.stringify({
    bible: 'BIBLE.md',
    procedure: resolve(import.meta.dirname, '..', 'PROCEDURE.md'),
    model: 'fake', effort: { contribution: 'high', synthesis: 'high', light: 'medium' },
    quotaBudgetPp: 100, parallel: 1, roster: 'all', topLevel: 'all',
    rounds: 3, maxExtraRounds: 1, maxThreadsPerTopLevel: 2, slateSize: [2, 3],
    research: { setup: 2, opening: 2, perTurn: 1 }, checkpoints: [],
    ...overrides,
  }));
  return dir;
}

const soul = (name: string) => ({
  name, role: `${name}'s role`,
  fixed: { background: 'b', expertise: 'e', personality: 'p', interests: 'i', values: 'v' },
  evolving: { positions: [{ question: 'Q1', position: `${name} position`, confidence: 'medium' }], cruxes: ['c'], concerns: [], openQuestions: [], sharpestDisagreement: 'x' },
});

const ev = (key: string, slug: string, read = 'full', sourceType = 'primary') => ({ key, url: `https://example.org/${slug}`, title: `Source ${slug}`, published: '2026', claim: 'a claim', excerpt: 'an excerpt', read, sourceType });

// The ids the prompt says must be answered on this node.
const dueIds = (prompt: string) => [...(prompt.split('Questions put to you on this node')[1]?.split('\n\n')[0] ?? '').matchAll(/#(\d+) from/g)].map((m) => Number(m[1]));

const item = (kind: string, text: string, holders: string[], supersedes: string[] = []) => ({ kind, text, holders, strength: kind === 'agreement' ? 'broad' : '', conditions: '', supersedes });

function answer(spec: CallSpec): { text?: string; structured?: unknown } {
  const parts = spec.stepId.split('/');
  const base = parts.slice(0, -1).join('/'); // strip the /tryN attempt suffix
  const attempt = parts.at(-1);
  if (!spec.system.includes('## 16. House style')) throw new Error(`${spec.stepId}: the system prompt lacks the house style`);
  if (base === 'setup/coverage') return { structured: { clusters: SLUGS.map((p, i) => ({ persona: p, cluster: i < 2 ? 'c1' : 'c2' })), matrix: '|m|', gaps: 'none' } };
  if (base.startsWith('setup/research/')) return { structured: { notes: `Notes [N1].`, newEvidence: [ev('N1', parts[2])] } };
  if (base.startsWith('setup/persona/') || base.startsWith('setup/revise/')) return { structured: soul(parts[2].split('-')[0]) };
  if (base === 'setup/review') return { structured: { issues: [{ persona: 'beta-skeptic', problem: 'too soft', fix: 'sharpen' }] } };
  if (base === 'openings/digest') return { text: 'Digest of openings.' };
  if (base.startsWith('openings/')) {
    const slug = parts[1];
    return { structured: {
      statement: `Opening by ${slug}, citing [E001].`, cruxes: ['c1', 'c2', 'c3'],
      interests: ['Q1', 'Q2'].map((q) => ({ question: q, level: 2, why: 'w' })),
      nominations: slug === 'delta-engineer' ? [] : [{ action: 'add', target: 'root', proposal: 'A new question', rationale: 'r' }],
      newEvidence: [],
    } };
  }
  if (base.startsWith('convener/')) throw new Error('convener steps make no calls');
  if (base === 'gov/after-openings') {
    return { structured: { changes: [{ action: 'add', targets: ['root'], titles: ['Third question'], priority: 'P3', nominationIds: [1, 2, 3], convener: false, rationale: 'three nominators, two clusters' }], notAdopted: '' } };
  }
  if (base.startsWith('gov/')) return { structured: { changes: [], notAdopted: '' } };
  if (base === 'agenda/Q1') return { structured: { threads: ['Q1.1'], rationale: 'r' } };
  if (base.startsWith('agenda/')) return { structured: { threads: [], rationale: 'r' } };
  if (base.startsWith('slate/')) {
    // The first attempt on Q1.1 is invalid, to exercise the harness's re-ask path.
    const slate = base === 'slate/Q1.1' && attempt === 'try1' ? ['nobody'] : SLUGS.slice(0, 3);
    return { structured: { slate, opposition: [{ a: 'alpha-expert', b: 'beta-skeptic', crux: 'x' }], rationale: 'r' } };
  }
  if (base.startsWith('continue/')) return { structured: { extraRound: base === 'continue/Q1.1/r2', reason: 'r' } };
  if (base.startsWith('turn/')) {
    const [, node, round, slug] = parts;
    if (base === 'turn/Q2/r1/gamma-ethicist') throw new RefusalError('model refused', null, '{"type":"result"}');
    if (base === 'turn/Q2/r1/beta-skeptic' && !spec.prompt.includes('Remember your skepticism.')) throw new Error('the drift reminder after Q1 must reach beta');
    const first = node === 'Q1.1' && round === 'r1' && slug === 'alpha-expert';
    // Alpha re-cites the same source on Q2, having now read it in full.
    const reread = base === 'turn/Q2/r1/alpha-expert';
    // Beta's Q1 opening turn overruns the 750-word ceiling on every attempt; the shortest (try2) is kept.
    const padding = base === 'turn/Q1/r1/beta-skeptic' ? ` ${'word '.repeat({ try1: 800, try2: 760, try3: 790 }[attempt!]!)}` : '';
    // On Q2, a convergence-round question starts a chain through both answer rounds; the last link stays open.
    const asks: Record<string, { persona: string; question: string }> = {
      'turn/Q1.1/r1/alpha-expert': { persona: 'delta-engineer', question: 'What do you think?' },
      'turn/Q2/r3/beta-skeptic': { persona: 'alpha-expert', question: 'Alpha, why?' },
      'turn/Q2/answers-r4/alpha-expert': { persona: 'gamma-ethicist', question: 'Gamma, and you?' },
      'turn/Q2/answers-r5/gamma-ethicist': { persona: 'alpha-expert', question: 'One more?' },
    };
    // Delta's first try ignores the question put to her, and must be re-asked.
    const answered = base === 'turn/Q1.1/r2/delta-engineer' && attempt === 'try1' ? [] : dueIds(spec.prompt);
    return { structured: {
      turnType: 'position', respondsTo: [], text: `${slug} on ${node} ${round}${first || reread ? ' [N1]' : ''}.${padding}`,
      questionsTo: asks[base] ? [asks[base]] : [], answered,
      newEvidence: first ? [ev('N1', 'turn', 'summary-only', 'secondary')] : reread ? [ev('N1', 'turn', 'full', 'secondary')] : [], nominations: [], floorRequests: [],
      viewChange: round === 'r3' ? 'moved by beta' : '',
    } };
  }
  // Summaries: Q1's is refused once and must be re-asked with the safety reminder; Q2's is refused whole and split, so
  // it is withheld; Q3's is refused whole and written in two parts. Q1.1's first try names a holder not on the roster.
  // Q1 restates Q1.1's first agreement, superseding it.
  if (base === 'summary/Q1/v1' && attempt === 'try1') throw new RefusalError('model refused', null, '{"type":"result"}');
  if (base === 'summary/Q1/v1' && !spec.prompt.includes('safety filter')) throw new Error('re-ask after a refusal lacks the safety reminder');
  if (base.startsWith('summary/Q2/') || base === 'summary/Q3/v1') throw new RefusalError('model refused', null, '{"type":"result"}');
  if (base === 'summary/Q3/v1-split/a') return { structured: { text: 'Summary of Q3 part one.', ledger: [item('open-question', 'Q3 open question', ['beta-skeptic'])] } };
  if (base === 'summary/Q3/v1-split/b') return { text: 'Evidence for Q3 [E001].' };
  if (base === 'summary/Q1.1/v1' && attempt === 'try1') return { structured: { text: 'Summary of Q1.1 v1.', ledger: [item('agreement', 'x', ['nobody'])] } };
  if (base.startsWith('summary/Q1.1/')) return { structured: { text: `Summary of Q1.1 ${parts[2]}.`, ledger: [item('agreement', 'Q1.1 agreement', ['alpha-expert', 'beta-skeptic']), item('estimate', 'Q1.1 estimate of 10-30% [est]', ['alpha-expert'])] } };
  if (base.startsWith('summary/Q1/')) return { structured: { text: `Summary of Q1 ${parts[2]}.`, ledger: [item('agreement', 'Q1 agreement, narrowed', ['alpha-expert'], ['Q1.1#1'])] } };
  if (base.startsWith('summary/')) return { structured: { text: `Summary of ${parts[1]} ${parts[2]}.`, ledger: [] } };
  if (base.startsWith('consent/')) {
    const objects = parts[1] === 'Q1.1' && parts[2] === 'v1' && parts[3] === 'beta-skeptic';
    return { structured: { decision: objects ? 'object' : 'consent', note: '', objection: objects ? 'my view is missing' : '', proposedText: objects ? 'add my view' : '' } };
  }
  // Beta's first update after Q1 changes her Q1 position without logging it, and must be re-asked.
  if (base === 'soul/Q1/beta-skeptic' && attempt === 'try1') return { structured: { evolving: { ...soul('beta').evolving, positions: [{ question: 'Q1', position: 'beta revised', confidence: 'low' }] }, changes: [] } };
  if (base.startsWith('soul/')) return { structured: { evolving: soul(parts[2].split('-')[0]).evolving, changes: [{ question: 'Q1', what: 'position', from: 'a', to: 'b', cause: `turn on ${parts[1]}` }] } };
  if (base === 'drift/Q1') return { structured: { flags: [{ persona: 'beta-skeptic', evidence: '"I now agree with everyone"', reminder: 'Remember your skepticism.' }] } };
  if (base.startsWith('drift/')) return { structured: { flags: [] } };
  // Gamma's views move her into c1 after Q1.
  if (base.startsWith('clusters/')) return { structured: { clusters: SLUGS.map((p, i) => ({ persona: p, cluster: i < 2 || (p === 'gamma-ethicist' && base !== 'clusters/after-openings') ? 'c1' : 'c2' })), rationale: 'by position' } };
  // Digests: Q1's first try cites evidence its summaries never cite and must be re-asked; beta objects to Q1's v1.
  // Alpha objects to every version of Q3's, so the Q3 summary stands in for it.
  if (/^digest\/Q\d+\/v1$/.test(base)) return { text: base === 'digest/Q1/v1' && attempt === 'try1' ? 'Digest of Q1 [E001].' : `Digest of ${parts[1]}.` };
  if (base === 'digest/Q1/v2') return { structured: { edits: [{ find: 'Digest of Q1.', replace: 'Digest of Q1, with beta caveat.' }] } };
  if (base === 'digest/Q3/v2') return { structured: { edits: [{ find: 'Digest of Q3.', replace: 'Digest of Q3, revised.' }] } };
  if (base === 'digest/Q3/v3') return { structured: { edits: [{ find: 'Digest of Q3, revised.', replace: 'Digest of Q3, revised twice.' }] } };
  if (base.startsWith('digest/') && parts[3] === 'review') {
    const objects = base === 'digest/Q1/v1/review/beta-skeptic' || (parts[1] === 'Q3' && parts[4] === 'alpha-expert');
    return { structured: { decision: objects ? 'object' : 'consent', note: '', objection: objects ? 'my caveat is dropped' : '', proposedText: objects ? 'beta caveat' : '' } };
  }
  // Statements: the fidelity check objects to alpha's v1; alpha answers with an edit.
  // Beta's first statement gives a percentage her record never gave, and must be re-asked.
  if (base === 'statement/beta-skeptic/v1' && attempt === 'try1') return { structured: { text: 'Statement of beta-skeptic, 40% sure.' } };
  if (/^statement\/[a-z-]+\/v1$/.test(base)) return { structured: { text: `Statement of ${parts[1]}.` } };
  if (base === 'statement/alpha-expert/v2') return { structured: { edits: [{ find: 'Statement of alpha-expert.', replace: 'Statement of alpha-expert, who moved on Q1.' }] } };
  if (base.startsWith('statement/') && parts[3] === 'review') {
    const objects = base === 'statement/alpha-expert/v1/review/fidelity-check';
    return { structured: { decision: objects ? 'object' : 'consent', note: '', objection: objects ? 'omits the Q1 change' : '', proposedText: objects ? 'say it moved' : '' } };
  }
  // Q3's summary legitimately reaches the final stage, standing in for its rejected digest.
  if (base.startsWith('final/') && /Summary of Q1/.test(spec.prompt)) throw new Error(`${base}: the final stage must read digests, not the full summaries`);
  if (base.startsWith('final/proposal/')) return { structured: { foreground: 'the cruxes' } };
  if (base === 'final/structures') return { structured: { structures: [{ id: 'S1', title: 'By question', outline: 'o' }, { id: 'S2', title: 'By crux', outline: 'o' }] } };
  if (base.startsWith('final/vote/')) return { structured: { choice: 'S2', objections: [] } };
  if (base.startsWith('final/draft/')) return { text: `<!doctype html><html><head><title>F</title></head><body><p>Final ${parts[2]}</p><p>Second paragraph.</p></body></html>` };
  if (base === 'final/consent/v1/beta-skeptic') return { structured: { decision: 'object', note: '', objection: 'my view is missing', proposedText: 'Beta doubts it.' } };
  if (base.startsWith('final/consent/')) return { structured: { decision: 'consent', note: '', objection: '', proposedText: '' } };
  if (base === 'final/revise/v2') {
    if (spec.prompt.includes('# Question tree')) throw new Error('the revision prompt must not resend the conference record');
    if (attempt === 'try1') return { structured: { edits: [{ find: '<p>', replace: '<p>' }] } }; // occurs twice: must be re-asked
    return { structured: { edits: [{ find: '<p>Final v1</p>', replace: '<p>Final v1</p><p>Beta doubts it.</p>' }] } };
  }
  if (base === 'final/publication-notes') return { text: '- redact nothing' };
  if (base === 'final/retro') return { text: 'Retro.' };
  throw new Error(`fake runner has no answer for ${spec.stepId}`);
}

export interface FakeOptions {
  crashAfter?: number; // throw a non-Claude error on call number crashAfter+1
  utilizationStep?: number; // weekly utilization added per call
}

export function makeFake(opts: FakeOptions = {}) {
  const calls: string[] = [];
  let utilization = 0.3;
  const runner: Runner = async (spec) => {
    if (opts.crashAfter !== undefined && calls.length >= opts.crashAfter) throw new Error('simulated crash');
    calls.push(spec.stepId);
    utilization += opts.utilizationStep ?? 0;
    const rateLimit = { utilization, resetsAt: 2_000_000_000, status: 'allowed' };
    const a = answer(spec);
    const result: CallResult = {
      text: a.text ?? '', structured: a.structured ?? null, stopReason: 'end_turn', costUsd: 0.01, inputTokens: 100, outputTokens: 10,
      cacheReadTokens: 0, webSearches: 0, webFetches: 0, rateLimit, durationMs: 5, rawStream: '{"type":"result"}',
    };
    return result;
  };
  return { runner, calls };
}
