// Human-readable conference files, regenerated from State after each step group. state/ stays the source of truth.
import { join } from 'node:path';
import { withCanary } from './canary.ts';
import { atomicWrite } from './journal.ts';
import { allNodes, displayName, FIDELITY_CHECK, renderTree, type Condensed, type LedgerItem, type QNode, type Soul, type State } from './model.ts';
import { renderThread } from './prompts.ts';

export function renderSoul(soul: Soul): string {
  const f = soul.fixed;
  const e = soul.evolving;
  const list = (xs: string[]) => xs.map((x) => `  - ${x}`).join('\n');
  return `# ${soul.name} -- ${soul.role}

## Fixed (does not change during the conference)
- Background: ${f.background}
- Expertise: ${f.expertise}
- Personality and voice: ${f.personality}
- Disclosed interests: ${f.interests}
- Values: ${f.values}

## Evolving
- Positions:
${e.positions.map((p) => `  - ${p.question}: ${p.position} (${p.confidence})`).join('\n')}
- Cruxes:
${list(e.cruxes)}
- Concerns:
${list(e.concerns)}
- Open questions:
${list(e.openQuestions)}
- Sharpest current disagreement: ${e.sharpestDisagreement}
`;
}

const LEDGER_HEADINGS: [LedgerItem['kind'], string][] = [
  ['agreement', 'Points of agreement'], ['estimate', 'Estimates'], ['open-question', 'Open questions'], ['research-priority', 'Research priorities'],
];

export function renderLedger(s: State, items: LedgerItem[]): string {
  const line = (i: LedgerItem) => {
    const extras = [
      i.strength && `strength: ${i.strength}`,
      i.holders.length && `${i.kind === 'agreement' || i.kind === 'estimate' ? 'held by' : 'raised by'} ${i.holders.map((h) => displayName(s, h)).join(', ')}`,
      i.conditions && `conditions: ${i.conditions}`,
      i.supersedes.length && `supersedes ${i.supersedes.join(', ')}`,
    ].filter(Boolean);
    return `- [${i.id}] ${i.text}${extras.length ? ` (${extras.join('; ')})` : ''}`;
  };
  return LEDGER_HEADINGS.filter(([k]) => items.some((i) => i.kind === k))
    .map(([k, h]) => `## ${h}\n\n${items.filter((i) => i.kind === k).map(line).join('\n')}`).join('\n\n');
}

const reviewer = (s: State, id: string) => (id === FIDELITY_CHECK ? 'Fidelity check (synthesist)' : displayName(s, id));

export function renderSummary(s: State, sum: Condensed): string {
  const notes = sum.consents.filter((c) => c.decision === 'note');
  const parts = [sum.text];
  if (notes.length) parts.push(`## Notes attached by reviewers\n\n${notes.map((c) => `- ${reviewer(s, c.persona)}: ${c.note}`).join('\n')}`);
  if (sum.dissents.length) parts.push(`## Dissents (verbatim)\n\n${sum.dissents.map((d) => `### ${reviewer(s, d.persona)}\n\n${d.text}`).join('\n\n')}`);
  parts.push(`## Consent record (version ${sum.version})\n\n${sum.consents.map((c) => `- ${c.persona}: ${c.decision}`).join('\n')}`);
  return parts.join('\n\n');
}

function nodeDir(confDir: string, id: string): string {
  const segs = id.split('.');
  return join(confDir, 'topics', ...segs.map((_, i) => segs.slice(0, i + 1).join('.')));
}

function write(path: string, md: string) {
  atomicWrite(path, withCanary(md));
}

export function renderAll(s: State) {
  const d = s.confDir;
  write(join(d, 'questions.md'), `# Question tree (current)\n\n${renderTree(s.tree)}`);
  write(join(d, 'governance-log.md'), `# Governance log\n\n${s.governance.join('\n\n') || '(empty)'}`);
  for (const a of s.roster) {
    const soul = s.souls[a.slug];
    if (!soul) continue;
    const pd = join(d, 'personas', a.slug);
    write(join(pd, 'soul.md'), renderSoul(soul));
    write(join(pd, 'updates.md'), `# Belief updates -- ${soul.name}\n\n${s.updates[a.slug].join('\n\n') || '(none yet)'}`);
    if (s.research[a.slug]) write(join(pd, 'research', 'setup.md'), s.research[a.slug]);
    if (s.statements[a.slug]) write(join(pd, 'statement.md'), `# Closing statement -- ${displayName(s, a.slug)}\n\n${renderSummary(s, s.statements[a.slug])}`);
  }
  write(join(d, 'evidence', 'index.md'), `# Evidence index\n\n${s.evidence.map((e) => `- ${e.id} -- [${e.title}](${e.url}) (${e.published}) [${e.sourceType}; read ${e.read}], added by ${e.addedBy} at ${e.addedAt}: ${e.claim}`).join('\n') || '(empty)'}`);
  for (const e of s.evidence) {
    write(join(d, 'evidence', `${e.id}.md`), `# ${e.id} -- ${e.title}\n\n- URL: ${e.url}\n- Published: ${e.published}\n- Source type: ${e.sourceType}\n- Read: ${e.read}\n- Added by: ${e.addedBy} (${e.addedAt})\n- Claim: ${e.claim}\n\n## Excerpt\n\n${e.excerpt}`);
  }
  if (Object.keys(s.openings).length) {
    const body = Object.entries(s.openings)
      .map(([slug, o]) => `## ${displayName(s, slug)}\n\n${o.statement}\n\n**Cruxes:**\n${o.cruxes.map((c) => `- ${c}`).join('\n')}\n\n**Interest by question:** ${o.interests.map((i) => `${i.question}=${i.level}`).join(', ')}`)
      .join('\n\n');
    write(join(d, 'topics', 'OPENINGS.md'), `# Opening statements\n\n${s.digest ? `## Digest\n\n${s.digest}\n\n` : ''}${body}`);
  }
  for (const n of allNodes(s.tree)) renderNode(s, n);
  if (s.final) {
    atomicWrite(join(d, 'final', 'synthesis.html'), s.final.html);
    write(join(d, 'final', 'consent.md'), `# Final artifact consent record (version ${s.final.version})\n\n${s.final.consents.map((c) => `- ${displayName(s, c.persona)}: ${c.decision}${c.note ? ` -- ${c.note}` : ''}`).join('\n')}\n\n## Dissents\n\n${s.final.dissents.map((x) => `### ${displayName(s, x.persona)}\n\n${x.text}`).join('\n\n') || '(none)'}`);
    if (s.final.publicationNotes) write(join(d, 'final', 'PUBLICATION-NOTES.md'), s.final.publicationNotes);
    if (s.final.retro) write(join(d, 'final', 'RETRO.md'), s.final.retro);
  }
}

function renderNode(s: State, n: QNode) {
  const turns = s.threads[n.id];
  const sum = s.summaries[n.id];
  if (!turns && !sum) return;
  const dir = nodeDir(s.confDir, n.id);
  if (turns) write(join(dir, 'thread.md'), `# ${n.id} ${n.title}\n\n${renderThread(s, turns)}`);
  if (sum) write(join(dir, 'summary.md'), `# Summary: ${n.id} ${n.title}\n\n${renderSummary(s, sum)}`);
  if (s.digests[n.id]) write(join(dir, 'digest.md'), `# Digest: ${n.id} ${n.title}\n\n${renderSummary(s, s.digests[n.id])}`);
}
