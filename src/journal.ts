// Durable execution: every step's result is stored under a stable id before the run moves on.
// The program is re-run from the top on every start; finished steps return their stored result
// instead of executing, so a crash or pause costs at most the calls that were in flight.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CANARY } from './canary.ts';
import { ClaudeCallError, RefusalError, type CallSpec, type RateLimit, type Runner } from './claude.ts';

export type PauseKind = 'file' | 'quota' | 'checkpoint';

export class PauseSignal extends Error {
  kind: PauseKind;
  checkpoint: string | null;
  constructor(kind: PauseKind, message: string, checkpoint: string | null = null) {
    super(message);
    this.kind = kind;
    this.checkpoint = checkpoint;
  }
}

export interface CallRecord {
  canary: string;
  stepId: string;
  kind: string;
  refused: boolean;
  text: string;
  structured: unknown;
}

interface QuotaState {
  budgetPp: number;
  windowResetsAt: number;
  windowBaseline: number;
  spentBeforeWindow: number;
  last: number;
}

export interface JournalOptions {
  budgetPp: number;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_ATTEMPTS = 3;
const MAX_RATE_LIMIT_WAIT_MS = 6 * 3600 * 1000;

export class Journal {
  readonly confDir: string;
  readonly stateDir: string;
  readonly sandboxDir: string;
  private runner: Runner;
  private opts: JournalOptions;
  private sleep: (ms: number) => Promise<void>;
  callsMade = 0;

  constructor(confDir: string, runner: Runner, opts: JournalOptions) {
    this.confDir = confDir;
    this.stateDir = join(confDir, 'state');
    this.sandboxDir = join(this.stateDir, 'sandbox');
    mkdirSync(this.sandboxDir, { recursive: true });
    this.runner = runner;
    this.opts = opts;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private path(id: string) {
    if (!/^[A-Za-z0-9._\/-]+$/.test(id) || id.includes('..')) throw new Error(`bad step id: ${id}`);
    return join(this.stateDir, 'steps', `${id}.json`);
  }

  has(id: string) {
    return existsSync(this.path(id));
  }

  read<T>(id: string): T {
    return JSON.parse(readFileSync(this.path(id), 'utf8')).value as T;
  }

  private write(id: string, value: unknown) {
    atomicWrite(this.path(id), JSON.stringify({ canary: CANARY, id, value }, null, 2));
  }

  async step<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.has(id)) return this.read<T>(id);
    this.gate();
    const value = await fn();
    this.write(id, value);
    return value;
  }

  async call(spec: Omit<CallSpec, 'cwd'>): Promise<CallRecord> {
    return this.step(spec.stepId, () => this.runWithRetries({ ...spec, cwd: this.sandboxDir }));
  }

  private async runWithRetries(spec: CallSpec): Promise<CallRecord> {
    for (let attempt = 1; ; attempt++) {
      this.gate();
      this.opts.log(`call ${spec.stepId} (${spec.kind}, ${spec.effort})`);
      try {
        const r = await this.runner(spec);
        this.callsMade++;
        this.noteRateLimit(r.rateLimit);
        this.saveRaw(spec.stepId, r.rawStream);
        appendFileSync(join(this.confDir, 'run-log.jsonl'), JSON.stringify({
          at: new Date().toISOString(), stepId: spec.stepId, kind: spec.kind, model: spec.model, effort: spec.effort,
          durationMs: r.durationMs, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens,
          webSearches: r.webSearches, webFetches: r.webFetches, apiEquivalentUsd: r.costUsd, weekUtilization: r.rateLimit?.utilization ?? null,
        }) + '\n');
        return { canary: CANARY, stepId: spec.stepId, kind: spec.kind, refused: false, text: r.text, structured: r.structured };
      } catch (e) {
        if (!(e instanceof ClaudeCallError)) throw e;
        this.callsMade++;
        this.saveRaw(spec.stepId, e.rawStream);
        this.noteRateLimit(e.rateLimit);
        if (e instanceof RefusalError) {
          this.opts.log(`REFUSAL on ${spec.stepId}`);
          return { canary: CANARY, stepId: spec.stepId, kind: spec.kind, refused: true, text: '', structured: null };
        }
        const rl = e.rateLimit;
        const waitMs = rl && rl.status !== 'allowed' ? rl.resetsAt * 1000 - Date.now() + 60_000 : null;
        if (waitMs !== null && waitMs < MAX_RATE_LIMIT_WAIT_MS) {
          this.opts.log(`rate limited; sleeping ${Math.round(waitMs / 60000)} min until reset`);
          await this.sleep(Math.max(waitMs, 0));
          attempt--;
          continue;
        }
        if (attempt >= MAX_ATTEMPTS) throw e;
        this.opts.log(`call failed (attempt ${attempt}): ${e.message}; retrying`);
        await this.sleep(30_000 * attempt);
      }
    }
  }

  private saveRaw(stepId: string, raw: string) {
    const p = join(this.stateDir, 'raw', `${stepId}.jsonl`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${JSON.stringify({ canary: CANARY })}\n${raw}`);
  }

  // --- pause, approvals, quota ---

  gate() {
    if (existsSync(join(this.confDir, 'PAUSE'))) throw new PauseSignal('file', 'PAUSE file present; delete it and re-run to continue');
    const q = this.quota();
    if (q && this.spent(q) >= q.budgetPp / 100) {
      throw new PauseSignal(
        'quota',
        `quota budget reached: ${(this.spent(q) * 100).toFixed(0)}pp of weekly usage spent this segment (budget ${q.budgetPp}pp). ` +
        'Run `npm start -- rebaseline <dir>` to grant a new budget from the current reading.',
      );
    }
  }

  requireApproval(checkpoint: string) {
    if (!existsSync(join(this.stateDir, 'approvals', `${checkpoint}.json`))) {
      throw new PauseSignal('checkpoint', `checkpoint "${checkpoint}" awaits approval: review, then run \`npm start -- approve ${this.confDir} ${checkpoint}\``, checkpoint);
    }
  }

  private quotaPath() {
    return join(this.stateDir, 'quota.json');
  }

  quota(): QuotaState | null {
    return existsSync(this.quotaPath()) ? JSON.parse(readFileSync(this.quotaPath(), 'utf8')) : null;
  }

  spent(q: QuotaState) {
    return q.spentBeforeWindow + (q.last - q.windowBaseline);
  }

  private noteRateLimit(rl: RateLimit | null) {
    if (!rl || Number.isNaN(rl.utilization)) return;
    let q = this.quota();
    if (!q) {
      q = { budgetPp: this.opts.budgetPp, windowResetsAt: rl.resetsAt, windowBaseline: rl.utilization, spentBeforeWindow: 0, last: rl.utilization };
    } else if (rl.resetsAt !== q.windowResetsAt) {
      // The weekly window rolled over: bank what this segment spent in the old window and count the new one from zero.
      q = { ...q, spentBeforeWindow: this.spent(q), windowResetsAt: rl.resetsAt, windowBaseline: 0, last: rl.utilization };
    } else {
      q = { ...q, last: rl.utilization };
    }
    atomicWrite(this.quotaPath(), JSON.stringify(q, null, 2));
  }

  quotaReport(): string {
    const q = this.quota();
    if (!q) return 'quota: no reading yet';
    return `quota: segment started at ${(q.windowBaseline * 100).toFixed(0)}% weekly; now ${(q.last * 100).toFixed(0)}%; spent ${(this.spent(q) * 100).toFixed(0)}pp of ${q.budgetPp}pp budget`;
  }

  rebaseline() {
    rmSync(this.quotaPath(), { force: true });
  }

  approve(checkpoint: string) {
    atomicWrite(join(this.stateDir, 'approvals', `${checkpoint}.json`), JSON.stringify({ approvedAt: new Date().toISOString() }));
  }
}

export function atomicWrite(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}
