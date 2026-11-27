// JSON schemas passed to `claude -p --json-schema`; the harness re-validates every answer (see program.ts `decide`).
const str = { type: 'string' };
const strs = { type: 'array', items: str };
const obj = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const arr = (items: object) => ({ type: 'array', items });

const newEvidence = arr(obj({
  key: str, url: str, title: str, published: str, claim: str, excerpt: str,
  read: { enum: ['full', 'summary-only'] }, sourceType: { enum: ['primary', 'secondary', 'tertiary'] },
}));
const ints = { type: 'array', items: { type: 'integer' } };
const nominations = arr(obj({ action: { enum: ['add', 'reframe', 'split', 'merge', 'retire'] }, target: str, proposal: str, rationale: str }));

export const evolvingSchema = obj({
  positions: arr(obj({ question: str, position: str, confidence: str })),
  cruxes: strs,
  concerns: strs,
  openQuestions: strs,
  sharpestDisagreement: str,
});

export const clustersSchema = obj({ clusters: arr(obj({ persona: str, cluster: str })), rationale: str });

export const coverageSchema = obj({
  clusters: arr(obj({ persona: str, cluster: str })),
  matrix: str,
  gaps: str,
});

export const researchSchema = obj({ notes: str, newEvidence });

export const soulSchema = obj({
  name: str,
  role: str,
  fixed: obj({ background: str, expertise: str, personality: str, interests: str, values: str }),
  evolving: evolvingSchema,
});

export const reviewSchema = obj({ issues: arr(obj({ persona: str, problem: str, fix: str })) });

export const openingSchema = obj({
  statement: str,
  cruxes: strs,
  interests: arr(obj({ question: str, level: { type: 'integer', minimum: 0, maximum: 3 }, why: str })),
  nominations,
  newEvidence,
});

export const turnSchema = obj({
  turnType: { enum: ['position', 'response', 'question', 'research-report', 'update', 'objection', 'pass'] },
  respondsTo: strs,
  questionsTo: arr(obj({ persona: str, question: str })),
  text: str,
  newEvidence,
  nominations,
  floorRequests: arr(obj({ node: str, reason: str })),
  viewChange: str,
  answered: ints,
});

export const summarySchema = obj({
  text: str,
  ledger: arr(obj({
    kind: { enum: ['agreement', 'estimate', 'open-question', 'research-priority'] },
    text: str, holders: strs, strength: str, conditions: str, supersedes: strs,
  })),
});

export const driftSchema = obj({ flags: arr(obj({ persona: str, evidence: str, reminder: str })) });

export const consentSchema = obj({
  decision: { enum: ['consent', 'note', 'object'] },
  note: str,
  objection: str,
  proposedText: str,
});

export const agendaSchema = obj({ threads: strs, rationale: str });

export const slateSchema = obj({
  slate: strs,
  opposition: arr(obj({ a: str, b: str, crux: str })),
  rationale: str,
});

export const continueSchema = obj({ extraRound: { type: 'boolean' }, reason: str });

export const governanceSchema = obj({
  changes: arr(obj({
    action: { enum: ['add', 'reframe', 'split', 'merge', 'retire', 'reprioritize'] },
    targets: strs,
    titles: strs,
    priority: { enum: ['P1', 'P2', 'P3'] },
    nominationIds: ints,
    convener: { type: 'boolean' },
    rationale: str,
  })),
  notAdopted: str,
});

export const soulUpdateSchema = obj({
  evolving: evolvingSchema,
  changes: arr(obj({ question: str, what: str, from: str, to: str, cause: str })),
});

export const proposalSchema = obj({ foreground: str });
export const structuresSchema = obj({ structures: arr(obj({ id: str, title: str, outline: str })) });
export const statementSchema = obj({ text: str });
export const editsSchema = obj({ edits: arr(obj({ find: str, replace: str })) });
export const voteSchema = obj({ choice: str, objections: arr(obj({ structure: str, reason: str })) });
