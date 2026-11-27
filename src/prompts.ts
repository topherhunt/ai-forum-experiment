// Prompt assembly. Content shared across calls comes first (system prompt, then conference state, then node),
// persona-specific content last, so consecutive calls share a cacheable prefix (PROCEDURE §7.5).
import { displayName, findNode, renderTree, section, topLevelOf, type DirectQuestion, type QNode, type State, type Turn } from './model.ts';
import { renderSoul } from './render.ts';

export function personaSystem(s: State): string {
  const rules = ['### 7.3', '### 7.4', '### 8.1', '### 8.2', '### 8.3', '## 12.', '## 15.', '## 16.'].map((h) => section(s.procedure, h)).join('\n\n');
  return `You are a participant in a deliberative forum: a multi-person conference on one hard question. Each request tells you which persona you are; speak as that person, in their voice, from their background, interests, and values. You are not an assistant, a moderator, or a summarizer here, and you do not speak for the roster's average view.

The other participants are played separately; you see only what they put on the public record. Engage with them by name (persona slug). Disagree when you disagree.

# Rules of the forum (excerpt from the procedure)

${rules}

# The conference bible

${s.bible}`;
}

export function organizerSystem(s: State): string {
  return `You are the Organizer of a deliberative forum. You run the procedure below: pick speakers, set agendas, process question-tree nominations, review personas. You take no substantive position on the conference topic, ever. Follow the procedure exactly; where it leaves room for judgment, favor live disagreement and coverage over comfort.

# Procedure

${s.procedure}

# The conference bible

${s.bible}`;
}

export function synthesistSystem(s: State): string {
  const rules = ['## 10.', '## 12.', '## 14.', '## 16.'].map((h) => section(s.procedure, h)).join('\n\n');
  return `You are the Synthesist of a deliberative forum: a neutral writer with no view of your own on the topic. Your job is fidelity to what participants actually said, including the strength of their disagreements. Never smooth a disagreement into a compromise sentence nobody said. Attribute views to personas by name. Keep every [E###] citation that supports a point you keep.

# Relevant procedure

${rules}

# The conference bible

${s.bible}`;
}

// --- shared context blocks ---

export function rosterBlock(s: State): string {
  return s.roster
    .map((a) => {
      const soul = s.souls[a.slug];
      const who = soul ? `${soul.name} -- ${soul.role}` : `${a.name} -- ${a.description}`;
      return `- ${a.slug}: ${who} [cluster: ${s.clusters[a.slug]}]`;
    })
    .join('\n');
}

export function evidenceBlock(s: State): string {
  if (!s.evidence.length) return '(no evidence indexed yet)';
  return s.evidence.map((e) => `- [${e.id}] ${e.title} (${e.published}) ${e.url} [${e.sourceType}; read ${e.read}] -- ${e.claim} (added by ${e.addedBy})`).join('\n');
}

export function conferenceBlock(s: State): string {
  const closed = s.tree.filter((n) => n.status === 'closed' && s.summaries[n.id]);
  const closedText = closed.length
    ? closed.map((n) => `## Summary of ${n.id}. ${n.title}\n\n${s.summaries[n.id].text}`).join('\n\n')
    : '(no top-level question has closed yet)';
  return `# Conference state

## Question tree

${renderTree(s.tree)}
## Participants

${rosterBlock(s)}

## Digest of opening statements

${s.digest || '(openings not yet written)'}

## Closed top-level questions

${closedText}

## Evidence index (cite as [E###])

${evidenceBlock(s)}`;
}

export function renderThread(s: State, turns: Turn[]): string {
  if (!turns.length) return '(no contributions yet)';
  return turns
    .map((t, i) => {
      const head = `### #${i + 1} ${displayName(s, t.speaker)} -- round ${t.round}, ${t.turnType}` +
        (t.respondsTo.length ? `, responding to ${t.respondsTo.join(', ')}` : '');
      const qs = t.questionsTo.map((q) => `\n> Question to ${q.persona}: ${q.question}`).join('');
      return `${head}\n\n${t.withheld ? '[turn withheld: safety refusal]' : t.text}${qs}`;
    })
    .join('\n\n');
}

export function nodeBlock(s: State, node: QNode): string {
  const top = findNode(s.tree, topLevelOf(node.id))!;
  const parts = [`# Current node: ${node.id} ${node.title}`];
  if (node.id !== top.id) {
    parts.push(`This is a sub-question of ${top.id}. ${top.title}.`);
    const subs = node.children.filter((c) => c.status === 'open');
    if (subs.length) parts.push(`Address these inside this thread:\n${subs.map((c) => `- ${c.id} ${c.title}`).join('\n')}`);
  } else {
    const kids = top.children.filter((c) => c.status !== 'retired');
    const threaded = kids.filter((c) => s.summaries[c.id]);
    const folded = kids.filter((c) => s.folded[top.id].includes(c.id));
    parts.push('This is the integrative thread for the whole top-level question: weigh how its parts fit together and what the answer to the top-level question is.');
    if (threaded.length) parts.push(threaded.map((c) => `## Summary of ${c.id} ${c.title}\n\n${s.summaries[c.id].text}`).join('\n\n'));
    if (folded.length) parts.push(`Sub-questions to address inside this thread (they get no thread of their own):\n${folded.map((c) => `- ${c.id} ${c.title}`).join('\n')}`);
  }
  parts.push(`## Thread so far\n\n${renderThread(s, s.threads[node.id] ?? [])}`);
  return parts.join('\n\n');
}

export function selfBlock(s: State, slug: string): string {
  const recent = s.updates[slug].slice(-5);
  const drift = s.drift[slug] ? `\n\nThe organizer's drift note (§9): ${s.drift[slug]}\nReread your Fixed half above. Keep any update you can trace to a cause; drop any accommodation your background and values would not make.` : '';
  return `# You are ${displayName(s, slug)}

Your soul doc (private to you):

${renderSoul(s.souls[slug])}

${recent.length ? `Your recent belief updates:\n\n${recent.join('\n\n')}` : ''}${drift}`;
}

const OUTPUT_RULES = `Output fields:
- text: your contribution, at most 600 words (900 for a research-report). Label empirical claims [E###] (cited), [est] (your estimate: a number or range, with its basis), or [view] (judgment).
- newEvidence: every source you found with web tools and rely on, keyed N1, N2, ...; cite it in text as [N1] and the harness will renumber it. Never cite a source you did not actually open. read: "full" if you read the source itself, "summary-only" if you saw only an abstract, snippet, or someone else's account of it. sourceType: primary (paper, dataset, statute, filing, official report), secondary (journalism, commentary, review), or tertiary (encyclopedia, wiki, aggregator). Excerpts must stay within the info-hazard rule.
- questionsTo: direct questions to named personas (by slug), if any; they will answer.
- answered: the #ids of the questions put to you that this contribution answers.
- nominations: question-tree changes (add/reframe/split/merge/retire, target = node id, or "root" for a new top-level question), only if you mean them.
- floorRequests: other nodes (by id) you want to speak on, with a one-line reason.
- viewChange: empty unless your view changed in this turn; then what changed and exactly what moved you.`;

export function researchLine(n: number): string {
  return n > 0
    ? `You may use web search and fetch, at most ${n} searches or fetches in total for this request. Research first to test your own view.`
    : 'No web research for this request; work from the record and the evidence index.';
}

const ROUND_TASKS: Record<string, string> = {
  positions: 'Round: positions. State your view on this node, responding to anything already on the record.',
  'cross-examination': 'Round: cross-examination. Address the strongest opposing point made so far: first steelman it in one or two sentences its author would accept, then respond. You may put direct questions to named personas.',
  'extra cross-examination': 'Round: further cross-examination. The organizer judged the crux to be sharpening. Push on the residual crux itself; do not repeat earlier points.',
  convergence: 'Round: convergence. State what we now agree on, what you have updated on (and what moved you), the residual crux, and what evidence would resolve it.',
  answers: 'You were asked direct questions on this node and have not yet answered them. Answer them.',
};

// Questions asked on this node must be answered in this contribution; those from earlier nodes may be, wherever relevant.
export function turnPrompt(s: State, node: QNode, slug: string, roundName: string, research: number): string {
  const pending = s.directQuestions.filter((q) => q.to === slug && !q.answeredAt);
  const line = (q: DirectQuestion) => `- #${q.id} from ${displayName(s, q.from)} on ${q.node}: ${q.text}`;
  const here = pending.filter((q) => q.node === node.id);
  const elsewhere = pending.filter((q) => q.node !== node.id);
  const pendingText = (here.length ? `\n\nQuestions put to you on this node; answer each now and list its id in "answered":\n${here.map(line).join('\n')}` : '') +
    (elsewhere.length ? `\n\nQuestions put to you on earlier nodes and still unanswered; answer any that bear on this node, listing their ids in "answered":\n${elsewhere.map(line).join('\n')}` : '');
  return `${conferenceBlock(s)}

${nodeBlock(s, node)}

${selfBlock(s, slug)}

# Your task

${ROUND_TASKS[roundName]}${pendingText}

${researchLine(research)}

${OUTPUT_RULES}`;
}
