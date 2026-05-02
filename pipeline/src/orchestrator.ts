// ─────────────────────────────────────────────────────
// Olympus — Hermes SDLC Pipeline Orchestrator
// Core state machine for epic lifecycle management
// ─────────────────────────────────────────────────────

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, renameSync } from 'fs';
import { join, basename, dirname } from 'path';
import type {
  PhaseState,
  PhaseStatus,
  EpicMetadata,
  ReviewVerdict,
  ReviewMatrix,
  NextStep,
  EpicStatusReport,
  PhaseContext,
  PhaseChecklist,
  ModuleAmendEntry,
} from '@hermes-sdlc/shared';

// ─── Path Helpers ────────────────────────────────────

/** Root folder for an epic's artifacts */
export function epicRoot(workspace: string, epicId: string): string {
  return join(workspace, 'docs', 'sdlc', 'epics', epicId);
}

/** Folder for a specific phase within an epic */
function phaseDir(workspace: string, epicId: string, phase: string): string {
  return join(epicRoot(workspace, epicId), 'phases', phase);
}

/** Path to a phase's status.json file */
function statusPath(workspace: string, epicId: string, phase: string): string {
  return join(phaseDir(workspace, epicId, phase), 'status.json');
}

// ─── Review Matrix ───────────────────────────────────

let matrixCache: ReviewMatrix | undefined;

export function loadReviewMatrix(configRoot: string): ReviewMatrix {
  if (matrixCache) return matrixCache;
  const raw = readFileSync(join(configRoot, 'config', 'review-matrix.json'), 'utf-8');
  matrixCache = JSON.parse(raw) as ReviewMatrix;
  return matrixCache;
}

export function clearMatrixCache(): void {
  matrixCache = undefined;
}

// ─── Epic I/O ────────────────────────────────────────

export function loadEpic(workspace: string, epicId: string): EpicMetadata {
  const filePath = join(epicRoot(workspace, epicId), 'epic.json');
  const raw = readFileSync(filePath, 'utf-8');
  const data = JSON.parse(raw) as EpicMetadata;
  if (!data.epicId || !data.project) {
    throw new Error(`Invalid epic.json at ${filePath}: missing epicId or project`);
  }
  if (!Array.isArray(data.affectedModules)) {
    data.affectedModules = [];
  }
  return data;
}

export function writeEpic(workspace: string, epic: EpicMetadata): void {
  const filePath = join(epicRoot(workspace, epic.epicId), 'epic.json');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(epic, null, 2) + '\n', 'utf-8');
}

// ─── Phase State I/O ─────────────────────────────────

export function loadPhaseState(workspace: string, epicId: string, phase: string): PhaseState {
  const path = statusPath(workspace, epicId, phase);
  if (!existsSync(path)) {
    return { phase, status: 'pending', revision: 0 };
  }
  return JSON.parse(readFileSync(path, 'utf-8')) as PhaseState;
}

function writePhaseState(workspace: string, epicId: string, state: PhaseState): void {
  const dir = phaseDir(workspace, epicId, state.phase);
  mkdirSync(dir, { recursive: true });
  const stamped: PhaseState = { ...state, updatedAt: new Date().toISOString() };
  writeFileSync(statusPath(workspace, epicId, state.phase), JSON.stringify(stamped, null, 2) + '\n', 'utf-8');
}

export function loadAllPhaseStates(
  workspace: string,
  epicId: string,
  matrix: ReviewMatrix,
): Record<string, PhaseState> {
  const result: Record<string, PhaseState> = {};
  for (const phase of matrix.phaseOrder) {
    result[phase] = loadPhaseState(workspace, epicId, phase);
  }
  return result;
}

// ─── Next Step Resolver ──────────────────────────────

export function resolveNextStep(workspace: string, epicId: string, matrix: ReviewMatrix): NextStep {
  for (const phase of matrix.phaseOrder) {
    const state = loadPhaseState(workspace, epicId, phase);
    switch (state.status) {
      case 'failed_needs_human':
        return { kind: 'halted', phase, reason: state.lastReview?.reason ?? 'Auto-reviewer exhausted retries.' };
      case 'awaiting_human_review':
        return { kind: 'paused_at_gate', phase, reason: 'Waiting for human approve/reject.' };
      case 'rejected':
      case 'stale':
      case 'pending':
      case 'in_progress':
      case 'in_review':
        return { kind: 'run', phase };
      case 'passed':
        continue;
    }
  }
  return { kind: 'completed' };
}

// ─── Phase Transitions ──────────────────────────────

/**
 * Begin a new phase run.
 * Archives prior artifacts if re-running, bumps revision, sets in_progress.
 */
export function startPhase(workspace: string, epicId: string, phase: string): PhaseState {
  const current = loadPhaseState(workspace, epicId, phase);

  // Archive previous attempt if it was rejected/stale
  if ((current.status === 'stale' || current.status === 'rejected') && current.revision > 0) {
    archivePhase(workspace, epicId, phase, current.revision);
  }

  const next: PhaseState = {
    phase,
    status: 'in_progress',
    revision: current.revision + 1,
    startedAt: new Date().toISOString(),
    lastReview: undefined,
    userFeedback: current.userFeedback, // Preserve for worker
  };
  writePhaseState(workspace, epicId, next);
  return next;
}

/**
 * Transition phase status without archival.
 * Use for: in_review, passed, awaiting_human_review, failed_needs_human.
 */
export function setPhaseStatus(
  workspace: string,
  epicId: string,
  phase: string,
  status: PhaseStatus,
  verdict?: ReviewVerdict,
): PhaseState {
  const current = loadPhaseState(workspace, epicId, phase);
  const next: PhaseState = {
    phase,
    status,
    revision: current.revision,
    startedAt: current.startedAt,
    completedAt: status === 'passed' ? new Date().toISOString() : current.completedAt,
    lastReview: verdict ?? current.lastReview,
    userFeedback: status === 'passed' ? undefined : current.userFeedback,
  };
  writePhaseState(workspace, epicId, next);
  return next;
}

// ─── Cascade Reject ──────────────────────────────────

export function canRejectTo(from: string, to: string, matrix: ReviewMatrix): boolean {
  const allowed = matrix.rejectTo[from] ?? [];
  return allowed.includes(to);
}

/**
 * Reject a phase back to an upstream phase.
 * Target phase: archived → rejected → revision bumped.
 * Intermediate passed phases: marked stale.
 */
export function cascadeReject(
  workspace: string,
  epicId: string,
  from: string,
  to: string,
  verdict: ReviewVerdict,
  matrix: ReviewMatrix,
): void {
  if (!canRejectTo(from, to, matrix)) {
    throw new Error(`Cannot reject from ${from} to ${to}: not in rejectTo matrix.`);
  }

  const order = matrix.phaseOrder;
  const toIdx = order.indexOf(to);
  const fromIdx = order.indexOf(from);
  if (toIdx < 0 || fromIdx < 0 || toIdx >= fromIdx) {
    throw new Error(`Invalid cascade: from=${from}(${fromIdx}) to=${to}(${toIdx})`);
  }

  // Archive + reject target phase
  const target = loadPhaseState(workspace, epicId, to);
  archivePhase(workspace, epicId, to, target.revision);
  writePhaseState(workspace, epicId, {
    phase: to,
    status: 'rejected',
    revision: target.revision + 1,
    lastReview: verdict,
  });

  // Mark intermediates as stale
  for (let i = toIdx + 1; i < fromIdx; i++) {
    const mid = loadPhaseState(workspace, epicId, order[i]);
    if (mid.status === 'passed') {
      writePhaseState(workspace, epicId, { ...mid, status: 'stale' });
    }
  }
}

// ─── Archival ────────────────────────────────────────

/**
 * Move phase files to archive/revision-N/ before a re-run.
 */
function archivePhase(workspace: string, epicId: string, phase: string, revision: number): void {
  const dir = phaseDir(workspace, epicId, phase);
  if (!existsSync(dir) || revision <= 0) return;

  const archiveDir = join(dir, 'archive', `revision-${revision}`);
  mkdirSync(archiveDir, { recursive: true });

  for (const entry of readdirSync(dir)) {
    if (entry === 'archive') continue;
    try {
      renameSync(join(dir, entry), join(archiveDir, entry));
    } catch { /* best effort */ }
  }
}

// ─── Module Amendment ────────────────────────────────

export function amendModules(
  workspace: string,
  epicId: string,
  by: string,
  added: string[],
  reason: string,
): EpicMetadata {
  const epic = loadEpic(workspace, epicId);
  const current = new Set(epic.affectedModules);
  for (const m of added) current.add(m);

  const entry: ModuleAmendEntry = {
    at: new Date().toISOString(),
    by,
    added,
    reason,
  };

  epic.affectedModules = Array.from(current).sort();
  epic.moduleAmendLog = [...(epic.moduleAmendLog ?? []), entry];
  writeEpic(workspace, epic);
  return epic;
}

// ─── Context Builder ─────────────────────────────────

export function buildPhaseContext(
  workspace: string,
  epicId: string,
  phase: string,
  matrix: ReviewMatrix,
  configRoot: string,
): PhaseContext {
  const epic = loadEpic(workspace, epicId);
  const state = loadPhaseState(workspace, epicId, phase);

  // ── Domain scopes: fully data-driven from config ──
  const scopes = matrix.domainScopes?.[phase] ?? ['coreBusiness'];
  const coreBusinessFiles = scopes.includes('coreBusiness')
    ? selectCoreBusinessFiles(workspace, phase, epic.affectedModules, scopes)
    : [];
  const itsFile = scopes.includes('its')
    ? findFirstMd(join(workspace, 'docs', 'its'))
    : undefined;
  const workflowFile = scopes.includes('workflow')
    ? findFirstMd(join(workspace, 'docs', 'sdlc', 'workflow'))
    : undefined;

  // ── Upstream artifacts: fully data-driven from config ──
  const upstreamArtifacts = resolveUpstreamArtifacts(workspace, epicId, phase, matrix);

  return {
    phase,
    epic,
    worker: matrix.phaseWorker[phase] ?? 'unknown',
    humanGate: matrix.humanGates.includes(phase),
    domainFiles: {
      coreBusiness: coreBusinessFiles,
      its: itsFile,
      workflow: workflowFile,
    },
    upstreamArtifacts,
    checklists: matrix.checklists[phase] ?? { structure: [], semantic: [] },
    lastReview: state.lastReview,
    userFeedback: state.userFeedback,
  };
}

/**
 * Select core-business domain files.
 * If domainScopes includes "coreBusiness", filter by affectedModules slug match.
 * Special case: if ALL scopes are just ["coreBusiness"] and no its/workflow,
 * load everything (typically doc-sync needs all docs).
 */
function selectCoreBusinessFiles(
  workspace: string,
  phase: string,
  modules: string[],
  scopes: string[],
): string[] {
  const dir = join(workspace, 'docs', 'core-business');
  if (!existsSync(dir)) return [];

  const all = readdirSync(dir).filter(f => f.endsWith('.md')).map(f => join(dir, f));

  // If this phase only has coreBusiness scope and no other scopes,
  // it's a "full docs" phase (e.g. doc-sync) → return all files
  if (scopes.length === 1 && scopes[0] === 'coreBusiness' && modules.length === 0) {
    return all;
  }

  // Otherwise filter by affected modules
  if (modules.length === 0) return all;

  return all.filter(filePath => {
    const name = basename(filePath).toLowerCase();
    return modules.some(slug => name.includes(slug.toLowerCase()));
  });
}

function findFirstMd(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const found = readdirSync(dir).find(f => f.endsWith('.md'));
  return found ? join(dir, found) : undefined;
}

/**
 * Resolve upstream artifacts — fully data-driven.
 * Reads `upstreamOf` from review-matrix.json.
 * For each upstream phase listed, collects its defined artifacts.
 */
function resolveUpstreamArtifacts(
  workspace: string,
  epicId: string,
  phase: string,
  matrix: ReviewMatrix,
): string[] {
  const root = epicRoot(workspace, epicId);
  const resolve = (names: string[]) =>
    names.map(n => join(root, n.replace('{{EPIC_KEY}}', epicId)));

  // Read from config — if upstreamOf is not defined, fallback to empty
  const upstreamPhases = matrix.upstreamOf?.[phase] ?? [];

  const result: string[] = [];
  for (const upPhase of upstreamPhases) {
    const phaseArtifacts = matrix.artifacts[upPhase] ?? [];
    result.push(...resolve(phaseArtifacts));
  }
  return result;
}

// ─── Status Report ───────────────────────────────────

export function getEpicStatus(workspace: string, epicId: string, matrix: ReviewMatrix): EpicStatusReport {
  const epic = loadEpic(workspace, epicId);
  const phases = loadAllPhaseStates(workspace, epicId, matrix);
  const next = resolveNextStep(workspace, epicId, matrix);
  return { epic, phases, next };
}

// ─── Workspace Module List ───────────────────────────

export function listWorkspaceModules(workspace: string): { file: string; slug: string }[] {
  const dir = join(workspace, 'docs', 'core-business');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => f.endsWith('.md'))
    .map(f => ({ file: f, slug: basename(f, '.md').replace(/^\d+-/, '') }));
}
