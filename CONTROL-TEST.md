# Control test: does deliberation add insight a single Opus misses?

This is the bible's Goal 5 ("test whether the forum format beats a single long reasoning pass") made concrete. Status: Stage 1 has run (config `conferences/2026-11-15-vwh-control/control.json`); results are in `RESULTS.md`.

## The question, and what would change our plan

Give one Opus the same bible, model, effort, and research budget, and ask it to think hard and write a white paper. Does it reach the insights the forum reached, with the same spread of positions? Or does the forum produce insights that one voice thinking alone does not?

- **If a cheap control reproduces most of the forum's best insights**, the full 15-persona run is not worth its cost as designed. Spend instead on a cheaper hybrid, or on more control samples.
- **If the forum's best insights are mostly absent from every control sample**, the full run is justified, and we learn which forum mechanism to protect.
- **Mixed results** tell us which mechanism (separate voices, argument, the evolving question tree, the consent rounds) is doing the work.

## Arms

Each arm ablates one thing the forum has, so a difference between arms points at a mechanism.

| Arm | What it is | What it isolates |
|---|---|---|
| **F** | The forum's outputs: the final artifact (F-artifact), and the consented summaries of every closed node (F-record) | The thing under test |
| **N** | Naive baseline: one call, medium effort, no research, a 2,000-word answer | Defines "obvious": an insight N reaches is not credited to anyone |
| **C0** | One long call, high effort, up to ~40 web searches, writing the white paper in one pass | A single long reasoning pass, as Goal 5 words it |
| **C1** | The simple loop: plan the research, research and take notes per sub-question, draft, then self-critique and revise for 3 rounds | Thorough single-voice thinking. The arm you asked for |
| **C2** | C1, but with the forum's roster entries from the bible (the pilot's six), told to weigh each stakeholder's view in turn at every step | Perspectives without dialogue: is the forum's gain just from naming the stakeholders? |
| **Pool** | The union of all C1 samples (and, separately, of C1 plus C2) | Diversity from resampling one model. Also the compute-matched comparison (see below) |

Run 3 samples each of C1 and C2, and 1 each of N and C0. The forum runs once, so the control's sample-to-sample variance is the yardstick for how much the forum differs.

**Compute matching.** The pilot spent 1.88M output tokens and 170 searches. A single C1 sample will spend perhaps 150-300k tokens, so a forum win over one sample could just mean "more compute". Two guards:

- Each C1/C2 sample gets the forum's research budget (about 170 searches spread across the sub-questions), so evidence gathering is matched.
- The Pool arm, at 3-6 samples, approaches the forum's token spend. Its insight coverage is the fair comparison for "same compute, no deliberation".

## Held constant

- **Inputs:** a brief taken verbatim from the bible: Definitions, Scope, Info-hazard tier, and the in-scope question sections. Identity and Goals stay out because they describe the forum, and Goal 5 names this comparison. Only C2 gets roster entries, since the roster encodes the convener's choice of perspectives, which is what C2 tests.
- **Question scope:** the same top-level questions, with their initial sub-questions only. The forum's tree grew during the run (Q2.2 was reframed into Q2.7, and Q2.8 and Q4 were added); whether a control raises those questions unprompted is one of the measures.
- **Model and effort:** model `claude-opus-5-5`, effort `high`, through the same `claude -p` runner as the forum.
- **Rules:** the §12 info-hazard rule, and the §16 Plain language and Numbers bullets (the persona-only bullets stay out).
- **Required contents**, adapted to one voice:
  - conclusions with confidence;
  - where informed people disagree, and each side's strongest case;
  - cruxes;
  - open questions;
  - research priorities;
  - an evidence list.
- **Length:** the white paper's cap matches the final artifact's (~10,000 words), so differences are not just length. F-record is much longer and is reported as an upper bound, not a matched comparison.
- **Isolation:** every call runs with `--safe-mode`, a sandbox working directory, and web tools only, so a control cannot read forum files. Controls live in their own conference directory with their own journal.

## Two stages

**Stage 1, now, against the pilot (Q2 and Q3).** This is cheap, and it informs whether the full run is worth its roughly 18pp or more of quota. Caveats:

- The pilot ran 6 personas on the pre-retro harness.
- Its digests degraded and dropped items on the way to the artifact.

So F-artifact understates the forum, and F-record matters more here. A clear control win in Stage 1 is informative. So is a clear forum win. A tie is weak evidence.

**Stage 2, alongside the full run.** Run the same arms over the full tree, with hypotheses registered before the full run's openings. If budget is tight, Stage 2 needs only C1 ×3 and the Pool.

## Measurement

Every step below is a model call, except the last.

1. **Extract insight units.** Turn each output into atomic, attribution-free statements, typed as:
   - claim or conclusion;
   - crux (what a disagreement hinges on);
   - reframing of a question;
   - conditional agreement or remedy design;
   - estimate with its basis;
   - open question;
   - research priority.

   Persona names and forum vocabulary are stripped, so a unit does not betray its source.
2. **Build one master inventory.** Merge near-duplicates across all outputs into one list of units, one merge call per question. The merger sees units shuffled under opaque ids, never their source.
3. **Coverage matrix.** For each output and each unit, a judge decides whether the output contains or clearly entails the unit. The judge sees one output at a time, in chunks of about 40 units per call. "Is this here?" is a low-bias judgment even if the judge can guess the output's source.
4. **Blinded ratings.** A rater who sees only the unit text, shuffled, with no source scores each unit 1-5 on:
   - importance to the question;
   - non-obviousness: would a well-read policy generalist say this unprompted?
   - support: is it argued or evidenced, or just asserted?

   Units that N reaches are marked obvious, whatever the rating.
5. **Diversity, per top-level question.** Measured for each output:
   - distinct positions presented in their strongest form;
   - spread of the credences presented (a single voice's own credence, and the range it attributes to others);
   - number of named cruxes;
   - minority positions given a fair case.
6. **Accuracy spot check.** Check the first 15 cited sources per output against the sources themselves (with web tools): does the source exist, and does it say what is claimed? Also note how much rests on summary-only or tertiary sources. The forum's outputs get its evidence index alongside, since they cite by [E###].
7. **Pre-registered probes.** These are insights the pilot's record claims for itself. Score each as present or absent in every control sample:
   - (a) Uplift claims must name their comparison baseline and their endpoint (the Q2.7 reframing).
   - (b) Evidence standards for uplift evaluations need their own question (Q2.8).
   - (c) When AI agents replace human accomplices, the human-leakage clues that expose most plots disappear, and detection moves into model-provider logs (Q4).
   - (d) The strong-form headline credences should be reported as a spread, not averaged, with the crux localized to the AI-as-actor term.
   - (e) Remedy designs that opposing camps accept only with stated withdrawal conditions (register, sunsets, credentials).

   The controls never see these probes; they exist only in the evaluation. `control.json` holds them in plain words.
8. **Your blinded read (not a model call).** You get the top-quartile units that appear in exactly one arm family (forum only, or controls only), shuffled and unlabeled, in `eval/blind-read.md`. Mark [x] each one you would want in the paper, then run the evaluate command again: it keeps your marks and tallies them by family in the report. This guards against the judge sharing the generator's blind spots, since every arm and the judge are the same model.

## Hypotheses and decision rule (registered 2026-11-15, before any run)

One measure carries the decision, the **forum-only share**: of the top-quartile units the forum reached (F-artifact or F-record), the share that no control sample reached (C0, C1, C2; together these are the Pool). The top quartile is the units the naive arm did not reach that score at or above the quartile cut on importance × non-obviousness, ties included.

- **15% or less: controls suffice (H0).** Redesign toward a hybrid, for example C2-style perspective prompting plus a small consent panel.
- **25% or more: the forum adds insight (H1).** Proceed with the full run as designed, if your blinded read agrees.
- **In between: inconclusive.** Stage 2 decides.

Reported beside it:

- **Mirror:** of the top-quartile units the controls reached, the share the forum missed. The forum covered only part of the tree, so the controls may win on breadth.
- **Yardstick:** for each single control sample, the share of its top-quartile units no other output reached. If single samples run near the forum-only share, the forum's unique units look like ordinary sample-to-sample variation, and a share over 25% is not a forum win.
- **Variants:** F-artifact alone, and F against the C1 pool and the C1 + C2 pool.
- **H2 (forum adds diversity):** F presents more distinct strongest-form positions and wider credence spread than the median C1 sample.
- **H3 (the tree matters):** at least 2 of probes (a)-(c) appear in F but in under half the control samples.

## Confounds we cannot remove

- **Same model everywhere.** Generators and judge are all Opus, which is why step 8 exists. An outside-family judge would reduce shared blind spots, but it costs real API dollars and was declined.
- **The controls can tell a conference exists.** The §12 rule and the bible's Scope and Info-hazard sections mention personas and the organizer. No forum output reaches them.
- **Process value is not insight.** The forum's auditable updates ("what moved me") and recorded dissents have value a white paper cannot show. Report them separately; don't score them as insight.
- **Unit extraction favors longer, list-like texts.** Length matching handles most of this. Report per-1,000-words rates too.
- **One forum sample.** Its own variance is unknown. The control variance shows what spread to expect from the model.

## Implementation

- **`src/control.ts`**: the arms as a program on the existing `Journal` and runner, so it gets durable steps, resume, quota pauses, and `run-log.jsonl`.
  - A C1 or C2 sample runs: plan; research each sub-question in turn (each step sees the plan and earlier notes); draft; then critique and revise for 3 rounds. That is 18 calls.
  - Step ids: `control/C1-2/research/Q2.3`, `control/C1-2/critique/r1`, and so on.
  - Config: `control.json` in the control directory, naming the bible, procedure, forum directory, scope, roster, samples, budgets, probes, and thresholds.
  - Output: `arms/<sample>/whitepaper.md`.
  - A twice-refused research note is recorded as withheld, and a twice-refused critique or revision leaves the previous draft standing. A twice-refused plan, draft, or one-pass paper stops the run.
- **`src/evaluate.ts`**: steps 1-7 as journaled steps. It writes `eval/report.md`, `eval/coverage.csv` (every unit's ratings and its coverage by each output), and `eval/blind-read.md` with `eval/blind-read-key.json`. It refuses to continue if an output changed after evaluation started.
- **CLI:** `npm start -- control <dir>`, then `npm start -- evaluate <dir>`.
- **Tests** (`test/control.test.ts`, fake runner) check that:
  - control calls never see forum output, the probes, or the bible's Goals, and only C2 sees the roster;
  - a refused research note is withheld and the sample continues;
  - the forum-only share, mirror, variants, yardstick, and H3 come out right on known data;
  - the coverage matrix is complete;
  - merge and rating prompts reveal no source;
  - the blind-read file carries no arm labels, survives re-runs, and its marks are tallied.

## Cost and runtime (Stage 1; rough)

All calls go through `claude -p` on the subscription, like the forum, so the cost is weekly quota rather than dollars. API-equivalent figures are given for scale. The pilot itself was 404 calls and about $202 API-equivalent, which read as 3pp of quota. The retro warns that the quota reading may lag, so treat pp figures as soft.

| Arm or step | Calls | API-equivalent |
|---|---|---|
| N | 1 | <$1 |
| C0 | 1 (with about 40 searches) | $5-10 |
| C1 ×3 | about 18 calls and about 170 searches per sample | $60-120 |
| C2 ×3 | as C1 | $60-120 |
| Evaluation | about 175: coverage is about 120 of them (light); the 10 citation checks use up to 20 fetches each | $40-80 |
| **Total** | about 295 | **$165-330** |

The total is roughly the pilot's cost again: probably 2-5pp of quota. The config's budget is 6pp, after which the run pauses and asks. Wall-clock time is about 2-4 hours for the arms, run four at a time, and about 1 hour for the evaluation.

Stage 2 scales with the number of sub-questions, roughly 3-4× Stage 1.

## Decisions

Stage 1 runs before the full run. C2 is in. Opus is the only judge. The thresholds are as registered above. The blinded read in step 8 takes about an hour of your time.

## Running Stage 1

```
npm start -- control conferences/2026-11-15-vwh-control
npm start -- evaluate conferences/2026-11-15-vwh-control
```

Both resume where they stopped. Do the blind read before opening the report.
