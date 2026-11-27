// One headless Claude Code call per forum contribution: `claude -p` with stream-json output.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface CallSpec {
  stepId: string;
  kind: string;
  system: string;
  prompt: string;
  model: string;
  effort: Effort;
  tools: string[];
  schema?: object;
  cwd: string;
}

export interface RateLimit {
  utilization: number; // seven-day window, 0..1
  resetsAt: number; // unix seconds
  status: string; // 'allowed' unless rate limited
}

export interface CallResult {
  text: string;
  structured: unknown;
  stopReason: string;
  costUsd: number; // API-equivalent cost as reported by Claude Code; not billed on a subscription
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  webSearches: number;
  webFetches: number;
  rateLimit: RateLimit | null;
  durationMs: number;
  rawStream: string;
}

export type Runner = (spec: CallSpec) => Promise<CallResult>;

export class ClaudeCallError extends Error {
  rateLimit: RateLimit | null;
  rawStream: string;
  constructor(message: string, rateLimit: RateLimit | null, rawStream: string) {
    super(message);
    this.rateLimit = rateLimit;
    this.rawStream = rawStream;
  }
}

export class RefusalError extends ClaudeCallError {}

const CALL_TIMEOUT_MS = 45 * 60 * 1000;

// CLAUDE_BIN lets a test or a wrapper substitute the binary without touching PATH.
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? 'claude';

export function makeClaudeRunner(promptDirArg: string): Runner {
  // Absolute: claude runs with cwd set to the sandbox, where a relative path would point elsewhere.
  const promptDir = resolve(promptDirArg);
  mkdirSync(promptDir, { recursive: true });
  return async (spec) => {
    // System prompts are written to content-addressed files: large, and identical across many calls.
    const sysHash = createHash('sha256').update(spec.system).digest('hex').slice(0, 16);
    const sysFile = join(promptDir, `system-${sysHash}.txt`);
    writeFileSync(sysFile, spec.system);
    const args = [
      '-p',
      '--safe-mode', // no CLAUDE.md, hooks, skills, or MCP from the convener's own setup
      '--no-session-persistence',
      '--output-format', 'stream-json',
      '--verbose',
      '--model', spec.model,
      '--effort', spec.effort,
      '--system-prompt-file', sysFile,
      '--tools', spec.tools.join(','),
      '--permission-mode', 'dontAsk',
    ];
    if (spec.tools.length > 0) args.push('--allowedTools', spec.tools.join(','));
    if (spec.schema) args.push('--json-schema', JSON.stringify(spec.schema));
    return parseStream(await spawnClaude(args, spec.prompt, spec.cwd));
  };
}

function spawnClaude(args: string[], stdin: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), CALL_TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !out.includes('"type":"result"')) {
        reject(new ClaudeCallError(`claude exited ${code}: ${err.slice(0, 2000)}`, null, out));
      } else resolve(out);
    });
    child.stdin.end(stdin);
  });
}

export function parseStream(raw: string): CallResult {
  let rateLimit: RateLimit | null = null;
  let weekUtilization = NaN; // NaN until a seven-day reading arrives; journal.noteRateLimit ignores NaN
  let result: any = null;
  let webSearches = 0;
  let webFetches = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'assistant') {
      for (const block of msg.message.content) {
        if (block.type !== 'tool_use') continue;
        if (block.name === 'WebSearch') webSearches++;
        if (block.name === 'WebFetch') webFetches++;
      }
    }
    if (msg.type === 'rate_limit_event') {
      const info = msg.rate_limit_info;
      const week = info.unifiedWindows?.seven_day; // absent on events about other windows
      if (week) {
        weekUtilization = week.utilization;
        rateLimit = { utilization: week.utilization, resetsAt: week.resetsAt, status: info.status };
      } else if (info.status !== 'allowed') rateLimit = { utilization: weekUtilization, resetsAt: info.resetsAt, status: info.status };
    }
    if (msg.type === 'result') result = msg;
  }
  if (!result) throw new ClaudeCallError('no result message in claude output', rateLimit, raw);
  if (result.stop_reason === 'refusal') throw new RefusalError('model refused', rateLimit, raw);
  if (result.is_error || result.subtype !== 'success') {
    throw new ClaudeCallError(`claude call failed: ${result.subtype} ${result.api_error_status ?? ''} ${String(result.result).slice(0, 500)}`, rateLimit, raw);
  }
  const u = result.usage;
  return {
    text: result.result,
    structured: result.structured_output,
    stopReason: result.stop_reason,
    costUsd: result.total_cost_usd,
    inputTokens: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens,
    webSearches,
    webFetches,
    rateLimit,
    durationMs: result.duration_ms,
    rawStream: raw,
  };
}
