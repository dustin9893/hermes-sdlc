// ─────────────────────────────────────────────────────
// Cronus — Token Usage Tracker
// Named after the Titan of time — tracks consumption over time.
// Memory-safe: bounded log size, auto-rotation.
// ─────────────────────────────────────────────────────

import * as fs from 'fs';
import * as path from 'path';
import { estimateTokens } from './proteus.js';

export interface TokenEntry {
  epicKey: string;
  phase: string;
  agent: string;
  inputTokens: number;
  outputTokens: number;
  savedTokens: number;     // Tokens saved by Proteus
  timestamp: string;
  durationMs?: number;
}

export interface TokenReport {
  total: { input: number; output: number; saved: number };
  byEpic: Record<string, { input: number; output: number; saved: number; phases: number }>;
  byPhase: Record<string, { input: number; output: number; count: number }>;
  entries: number;
  savingsPercent: number;
  estimatedCost: { usd: number; model: string };
}

const MAX_ENTRIES = 5000; // Cap log file — ~500KB max
const COST_PER_1K_INPUT = 0.003;  // $/1K tokens (Claude Sonnet ballpark)
const COST_PER_1K_OUTPUT = 0.015;

export class Cronus {
  private logPath: string;

  constructor(private workspaceRoot: string) {
    this.logPath = path.join(workspaceRoot, '.hermes', 'token-usage.jsonl');
  }

  /** Record a token usage entry */
  record(entry: TokenEntry): void {
    const dir = path.dirname(this.logPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // Append-only JSONL format
    const line = JSON.stringify(entry) + '\n';
    fs.appendFileSync(this.logPath, line, 'utf-8');

    // Auto-rotate if too large
    this.rotateIfNeeded();
  }

  /** Quick record from raw content strings */
  recordFromContent(epicKey: string, phase: string, agent: string, input: string, output: string, savedTokens: number = 0): void {
    this.record({
      epicKey, phase, agent,
      inputTokens: estimateTokens(input),
      outputTokens: estimateTokens(output),
      savedTokens,
      timestamp: new Date().toISOString(),
    });
  }

  /** Generate a usage report */
  report(): TokenReport {
    const entries = this.readEntries();

    const total = { input: 0, output: 0, saved: 0 };
    const byEpic: TokenReport['byEpic'] = {};
    const byPhase: TokenReport['byPhase'] = {};

    for (const e of entries) {
      total.input += e.inputTokens;
      total.output += e.outputTokens;
      total.saved += e.savedTokens;

      if (!byEpic[e.epicKey]) byEpic[e.epicKey] = { input: 0, output: 0, saved: 0, phases: 0 };
      byEpic[e.epicKey].input += e.inputTokens;
      byEpic[e.epicKey].output += e.outputTokens;
      byEpic[e.epicKey].saved += e.savedTokens;
      byEpic[e.epicKey].phases++;

      if (!byPhase[e.phase]) byPhase[e.phase] = { input: 0, output: 0, count: 0 };
      byPhase[e.phase].input += e.inputTokens;
      byPhase[e.phase].output += e.outputTokens;
      byPhase[e.phase].count++;
    }

    const totalUsed = total.input + total.output;
    const savingsPercent = totalUsed + total.saved > 0
      ? Math.round((total.saved / (totalUsed + total.saved)) * 100) : 0;

    return {
      total,
      byEpic,
      byPhase,
      entries: entries.length,
      savingsPercent,
      estimatedCost: {
        usd: (total.input / 1000) * COST_PER_1K_INPUT + (total.output / 1000) * COST_PER_1K_OUTPUT,
        model: 'Claude Sonnet (estimate)',
      },
    };
  }

  /** Read all entries (bounded by MAX_ENTRIES) */
  private readEntries(): TokenEntry[] {
    if (!fs.existsSync(this.logPath)) return [];
    const content = fs.readFileSync(this.logPath, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);

    // Only parse last MAX_ENTRIES lines
    const recent = lines.slice(-MAX_ENTRIES);
    const entries: TokenEntry[] = [];
    for (const line of recent) {
      try { entries.push(JSON.parse(line)); } catch { /* skip corrupt lines */ }
    }
    return entries;
  }

  /** Rotate log if over MAX_ENTRIES */
  private rotateIfNeeded(): void {
    if (!fs.existsSync(this.logPath)) return;
    const stat = fs.statSync(this.logPath);
    // Rotate at ~1MB
    if (stat.size > 1024 * 1024) {
      const backupPath = this.logPath.replace('.jsonl', `.${Date.now()}.jsonl`);
      fs.renameSync(this.logPath, backupPath);
      console.log(`[Cronus] Log rotated → ${backupPath}`);
    }
  }
}
