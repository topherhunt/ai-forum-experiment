import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';
import { makeClaudeRunner } from './claude.ts';
import { loadControlConfig, runControl } from './control.ts';
import { runEvaluation } from './evaluate.ts';
import { Journal, PauseSignal } from './journal.ts';
import { loadConfig } from './model.ts';
import { runConference } from './program.ts';

const USAGE = `usage: npm start -- <command> <conference-dir> [arg]
  run <dir>                 run or resume the conference (replays finished steps instantly)
  control <dir>             run or resume the control arms of CONTROL-TEST.md (dir holds control.json)
  evaluate <dir>            run or resume the control-test evaluation, after control
  status <dir>              steps done, last calls, quota segment
  approve <dir> <checkpoint> approve a checkpoint (setup, openings, after-Q2, ...) so the run continues past it
  rebaseline <dir>          start a new quota segment from the next reading (after a budget pause)
Pause a running conference by creating <dir>/PAUSE; it stops before the next call. Steer it via <dir>/convener-inbox.md.`;

function countSteps(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile() && e.name.endsWith('.json')).length;
}

function status(dir: string, j: Journal) {
  const logPath = join(dir, 'run-log.jsonl');
  const log = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  console.log(`${countSteps(join(dir, 'state', 'steps'))} steps stored; ${log.length} calls logged`);
  for (const r of log.slice(-5)) console.log(`  ${r.at} ${r.stepId} (${Math.round(r.durationMs / 1000)}s, ${r.outputTokens} out)`);
  console.log(j.quotaReport());
  if (existsSync(join(dir, 'PAUSE'))) console.log('PAUSE file present');
}

async function main() {
  const [cmd, dir, arg] = process.argv.slice(2);
  if (!cmd || !dir) {
    console.log(USAGE);
    process.exit(cmd ? 1 : 0);
  }
  // A control-test dir holds control.json; a conference dir holds conference.json.
  const budgetPp = existsSync(join(dir, 'control.json')) ? loadControlConfig(dir).quotaBudgetPp : loadConfig(dir).quotaBudgetPp;
  const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
  const runner = makeClaudeRunner(join(dir, 'state', 'prompts'));
  const journal = new Journal(dir, runner, { budgetPp, log });
  if (cmd === 'status') return status(dir, journal);
  if (cmd === 'approve') {
    if (!arg) throw new Error('approve needs a checkpoint name');
    journal.approve(arg);
    return console.log(`approved ${arg}; run again to continue`);
  }
  if (cmd === 'rebaseline') {
    journal.rebaseline();
    return console.log('quota segment reset; the next call sets the new baseline');
  }
  const program = { run: runConference, control: runControl, evaluate: runEvaluation }[cmd];
  if (!program) throw new Error(`unknown command ${cmd}\n${USAGE}`);
  for (;;) {
    try {
      await program(dir, runner, { log });
      return;
    } catch (e) {
      if (!(e instanceof PauseSignal)) throw e;
      console.log(`\nPAUSED: ${e.message}\n`);
      status(dir, journal);
      // Checkpoint and quota pauses can be cleared at the prompt; a PAUSE file or a non-interactive shell exits.
      const question = e.kind === 'checkpoint' ? `\nApprove checkpoint "${e.checkpoint}" and continue? [y/N] `
        : e.kind === 'quota' ? `\nGrant a new ${budgetPp}pp quota budget and continue? [y/N] `
        : null;
      if (!question || !process.stdin.isTTY || !(await confirm(question))) {
        process.exitCode = 2;
        return;
      }
      if (e.kind === 'checkpoint') journal.approve(e.checkpoint!);
      else journal.rebaseline();
    }
  }
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

await main();
