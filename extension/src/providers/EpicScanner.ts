// ─────────────────────────────────────────────────────
// Epic Scanner — Reads disk state to build epic tree
// Memory-safe: bounded scans, capped file reads
// ─────────────────────────────────────────────────────

import * as fs from 'fs';
import * as path from 'path';
import type { PhaseStatus, ReviewVerdict } from '@hermes-sdlc/shared';
import { AGENT_MAP } from '@hermes-sdlc/shared';

export interface ScannedPhase {
  id: string;
  name: string;
  agent: string;
  agentEmoji: string;
  status: PhaseStatus;
  revision?: number;
  artifact: string | null;
  artifactPath: string | null;
  command: string;
  input: string;
  output: string;
  lastReview?: ReviewVerdict;
  updatedAt?: string;
  userFeedback?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ScannedEpic {
  key: string;
  title: string;
  folderPath: string;
  phases: ScannedPhase[];
  currentPhase: number;
  progress: number;
  hasAwaitingReview: boolean;
  hasFailure: boolean;
  trackers?: {
    youtrack?: string;
    jira?: string;
    gitlab?: { mrIid?: number };
  };
}

/**
 * Scans the docs/sdlc/epics/ folder to build epic status tree.
 * Dual-mode: reads orchestrator status.json if present, falls back to file-existence detection.
 */
export class EpicScanner {
  private epicsDir: string;

  constructor(workspaceRoot: string, relativePath: string = 'docs/sdlc/epics') {
    this.epicsDir = path.resolve(workspaceRoot, relativePath);
  }

  setEpicsDir(workspaceRoot: string, relativePath: string): void {
    this.epicsDir = path.resolve(workspaceRoot, relativePath);
  }

  getEpicsDir(): string {
    return this.epicsDir;
  }

  /** Max epics to scan — prevents unbounded memory growth */
  private static readonly MAX_EPICS = 200;

  /** Scan all epics, sorted by prefix then newest-first */
  scanAll(): ScannedEpic[] {
    if (!fs.existsSync(this.epicsDir)) return [];

    const dirs = fs.readdirSync(this.epicsDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && /^[A-Z][A-Z0-9]*-\d+$/.test(d.name))
      .map(d => d.name)
      .sort((a, b) => {
        const [pa, na] = this.parseKey(a);
        const [pb, nb] = this.parseKey(b);
        return pa !== pb ? pa.localeCompare(pb) : nb - na;
      });

    // Cap scan count to prevent memory blow-up on huge workspaces
    const capped = dirs.slice(0, EpicScanner.MAX_EPICS);
    return capped.map(key => this.scanEpic(key));
  }

  scanEpic(key: string): ScannedEpic {
    const epicDir = path.join(this.epicsDir, key);
    const title = this.extractTitle(epicDir, key);
    const enabledPhases = this.readEnabledPhases(epicDir);
    const trackers = this.readTrackers(epicDir);

    const phases = enabledPhases.map(phaseId =>
      this.buildPhase(key, epicDir, phaseId)
    );

    const currentPhase = phases.findIndex(p => p.status !== 'passed' && p.status !== 'done' as any);
    const current = currentPhase >= 0 ? currentPhase : phases.length;

    const doneCount = phases.filter(p => p.status === 'passed').length;
    const progress = phases.length > 0 ? Math.round((doneCount / phases.length) * 100) : 0;

    // Auto-mark first pending as in_progress (legacy mode visual hint)
    if (current < phases.length && phases[current].status === 'pending' && !phases[current].lastReview) {
      phases[current].status = 'in_progress';
    }

    return {
      key,
      title,
      folderPath: epicDir,
      phases,
      currentPhase: current,
      progress,
      hasAwaitingReview: phases.some(p => p.status === 'awaiting_human_review'),
      hasFailure: phases.some(p => p.status === 'failed_needs_human'),
      trackers,
    };
  }

  private buildPhase(key: string, epicDir: string, phaseId: string): ScannedPhase {
    const orchestratorState = this.readStatusJson(epicDir, phaseId);
    const legacyStatus = orchestratorState ? undefined : this.inferLegacyStatus(epicDir, key, phaseId);

    const worker = AGENT_MAP[this.getWorkerForPhase(phaseId)];

    return {
      id: phaseId,
      name: this.formatPhaseName(phaseId),
      agent: worker?.name ?? phaseId,
      agentEmoji: worker?.emoji ?? '❓',
      status: orchestratorState?.status ?? legacyStatus ?? 'pending',
      revision: orchestratorState?.revision,
      artifact: this.findArtifact(epicDir, phaseId, key),
      artifactPath: this.findArtifactPath(epicDir, phaseId, key),
      command: `/advance-epic ${key}`,
      input: this.getPhaseInput(phaseId),
      output: this.getPhaseOutput(phaseId),
      lastReview: orchestratorState?.lastReview,
      updatedAt: orchestratorState?.updatedAt,
      userFeedback: orchestratorState?.userFeedback,
      startedAt: orchestratorState?.startedAt,
      completedAt: orchestratorState?.completedAt,
    };
  }

  private readStatusJson(epicDir: string, phaseId: string): any | null {
    const p = path.join(epicDir, 'phases', phaseId, 'status.json');
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf-8'));
    } catch {
      return null;
    }
  }

  private inferLegacyStatus(epicDir: string, key: string, phase: string): PhaseStatus {
    const has = (file: string) => {
      const p = path.join(epicDir, file);
      if (!fs.existsSync(p)) return false;
      const content = fs.readFileSync(p, 'utf-8').replace(/^---[\s\S]*?---/, '').trim();
      return content.length > 200;
    };

    switch (phase) {
      case 'plan': return (has(`${key}.md`) || has('PRD.md')) ? 'passed' : 'pending';
      case 'design': return has('TECH-DESIGN.md') ? 'passed' : 'pending';
      case 'test-plan': return has('TEST-PLAN.md') ? 'passed' : 'pending';
      case 'execute-test': return has('TEST-SCRIPT.md') ? 'passed' : 'pending';
      case 'doc-sync': return has('DOC-REVERSE-SYNC.md') ? 'passed' : 'pending';
      default: return 'pending';
    }
  }

  private readEnabledPhases(epicDir: string): string[] {
    const configPath = path.join(epicDir, 'pipeline.json');
    if (fs.existsSync(configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        if (Array.isArray(parsed.enabledPhases) && parsed.enabledPhases.length > 0) {
          return parsed.enabledPhases;
        }
      } catch { /* ignore */ }
    }
    return ['plan', 'design', 'test-plan', 'implement', 'review', 'execute-test', 'release', 'monitor', 'doc-sync'];
  }

  private readTrackers(epicDir: string): ScannedEpic['trackers'] | undefined {
    const epicJsonPath = path.join(epicDir, 'epic.json');
    if (!fs.existsSync(epicJsonPath)) return undefined;
    try {
      const data = JSON.parse(fs.readFileSync(epicJsonPath, 'utf-8'));
      return data.trackers;
    } catch {
      return undefined;
    }
  }

  private extractTitle(epicDir: string, key: string): string {
    const epicFile = path.join(epicDir, `${key}.md`);
    if (!fs.existsSync(epicFile)) return key;
    // Read only first 1KB to extract title — avoid loading entire file into memory
    const fd = fs.openSync(epicFile, 'r');
    const buf = Buffer.alloc(1024);
    const bytesRead = fs.readSync(fd, buf, 0, 1024, 0);
    fs.closeSync(fd);
    const head = buf.toString('utf-8', 0, bytesRead);
    const match = head.match(/^#\s+(.+)$/m);
    if (match) {
      return match[1].replace(key, '').replace(/[:\-—–]/g, '').trim() || key;
    }
    return key;
  }

  private parseKey(key: string): [string, number] {
    const m = key.match(/^([A-Z][A-Z0-9]*)-(\\d+)$/);
    return m ? [m[1], parseInt(m[2], 10)] : [key, 0];
  }

  private formatPhaseName(id: string): string {
    return id.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }

  private getWorkerForPhase(phase: string): string {
    const map: Record<string, string> = {
      'plan': 'po', 'design': 'tech-lead', 'test-plan': 'qa',
      'implement': 'developer', 'review': 'tech-lead', 'execute-test': 'qa',
      'release': 'release-manager', 'monitor': 'sre', 'doc-sync': 'archivist',
    };
    return map[phase] ?? phase;
  }

  private findArtifact(dir: string, phase: string, key: string): string | null {
    const map: Record<string, string[]> = {
      'plan': ['PRD.md', `${key}.md`], 'design': ['TECH-DESIGN.md'],
      'test-plan': ['TEST-PLAN.md'], 'review': ['APPROVAL.md'],
      'execute-test': ['TEST-SCRIPT.md'], 'doc-sync': ['DOC-REVERSE-SYNC.md'],
    };
    for (const name of (map[phase] ?? [])) {
      if (fs.existsSync(path.join(dir, name))) return name;
    }
    return null;
  }

  private findArtifactPath(dir: string, phase: string, key: string): string | null {
    const name = this.findArtifact(dir, phase, key);
    return name ? path.join(dir, name) : null;
  }

  private getPhaseInput(phase: string): string {
    const inputs: Record<string, string> = {
      'plan': 'Business context, Jira/YouTrack ticket',
      'design': 'PRD, existing code, tech constraints',
      'test-plan': 'PRD acceptance criteria, Tech Design',
      'implement': 'Tech Design, Test Plan, coding rules',
      'review': 'Git diff, PRD, Tech Design',
      'execute-test': 'PRD criteria, merged code',
      'release': 'Git log, test status',
      'monitor': 'Crash reports, metrics, alerts',
      'doc-sync': 'PRD, Tech Design, actual commits',
    };
    return inputs[phase] ?? '';
  }

  private getPhaseOutput(phase: string): string {
    const outputs: Record<string, string> = {
      'plan': 'Epic Doc + PRD with ACs',
      'design': 'Architecture, API contract, risk analysis',
      'test-plan': 'Test cases, coverage matrix',
      'implement': 'Code on feature branch, unit tests',
      'review': 'AC validation, architecture check, verdict',
      'execute-test': 'Test script, UAT results',
      'release': 'Release checklist, changelog, git tag',
      'monitor': 'Health report, GO/HOTFIX decision',
      'doc-sync': 'Updated docs, reverse-sync checklist',
    };
    return outputs[phase] ?? '';
  }
}
