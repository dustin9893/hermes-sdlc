// ─────────────────────────────────────────────────────
// Hermes SDLC — Shared Types
// All type definitions used across extension + pipeline
// ─────────────────────────────────────────────────────

/**
 * A named phase in the SDLC pipeline.
 * Order is defined by review-matrix.json, NOT hardcoded here.
 */
export type PhaseName = string;

/**
 * Lifecycle status of a single phase attempt.
 */
export type PhaseStatus =
  | 'pending'
  | 'in_progress'
  | 'in_review'
  | 'awaiting_human_review'
  | 'passed'
  | 'rejected'
  | 'stale'
  | 'failed_needs_human';

/**
 * Review verdict — written by auto-reviewer or human.
 */
export interface ReviewVerdict {
  decision: 'pass' | 'reject';
  reviewer: string;
  at: string;
  rejectTo?: string;
  reason: string;
  checklistResults?: Record<string, 'pass' | 'fail'>;
}

/**
 * Phase state on disk (status.json).
 * One file per phase per epic: phases/<phase>/status.json
 */
export interface PhaseState {
  phase: string;
  status: PhaseStatus;
  revision: number;
  startedAt?: string;
  completedAt?: string;
  updatedAt?: string;
  lastReview?: ReviewVerdict;
  userFeedback?: string;
  /** Estimated token count for this phase run (Cronus) */
  tokenEstimate?: number;
}

/**
 * Epic metadata stored in epic.json
 */
export interface EpicMetadata {
  epicId: string;
  project: string;
  title?: string;
  brief: string;
  owner?: string;
  affectedModules: string[];
  moduleAmendLog?: ModuleAmendEntry[];
  /** External tracker references */
  trackers?: {
    youtrack?: string;
    jira?: string;
    gitlab?: { mrIid?: number; pipelineId?: number };
  };
  createdAt?: string;
}

export interface ModuleAmendEntry {
  at: string;
  by: string;
  added: string[];
  reason: string;
}

/**
 * What the orchestrator should do next.
 */
export interface NextStep {
  kind: 'run' | 'paused_at_gate' | 'halted' | 'completed';
  phase?: string;
  reason?: string;
}

/**
 * Full epic status report (returned by epic_status tool).
 */
export interface EpicStatusReport {
  epic: EpicMetadata;
  phases: Record<string, PhaseState>;
  next: NextStep;
}

/**
 * Review matrix — defines pipeline shape.
 * Loaded from config/review-matrix.json.
 * Extension reads this dynamically (never hardcodes phase list).
 */
export interface ReviewMatrix {
  phaseOrder: string[];
  humanGates: string[];
  rejectTo: Record<string, string[]>;
  phaseWorker: Record<string, string>;
  artifacts: Record<string, string[]>;
  checklists: Record<string, PhaseChecklist>;
  /** Which prior phases' artifacts to feed into each phase */
  upstreamOf?: Record<string, string[]>;
  /** Which domain docs each phase receives: "coreBusiness", "its", "workflow" */
  domainScopes?: Record<string, string[]>;
}

export interface PhaseChecklist {
  structure: string[];
  semantic: string[];
}

/**
 * Phase context — packed payload for AI workers.
 */
export interface PhaseContext {
  phase: string;
  epic: EpicMetadata;
  worker: string;
  humanGate: boolean;
  domainFiles: {
    coreBusiness: string[];
    its?: string;
    workflow?: string;
  };
  upstreamArtifacts: string[];
  checklists: PhaseChecklist;
  lastReview?: ReviewVerdict;
  userFeedback?: string;
  /** Token budget hint (Proteus) */
  tokenBudget?: number;
}

/**
 * Agent persona info for UI display.
 */
export interface AgentInfo {
  id: string;
  name: string;
  emoji: string;
  description?: string;
}

/**
 * Pre-defined agent map (for sidebar display).
 */
export const AGENT_MAP: Record<string, AgentInfo> = {
  'po':              { id: 'po',              name: 'Product Owner',    emoji: '📋' },
  'tech-lead':       { id: 'tech-lead',       name: 'Tech Lead',        emoji: '🏗️' },
  'qa':              { id: 'qa',              name: 'QA Engineer',      emoji: '🧪' },
  'developer':       { id: 'developer',       name: 'Developer',        emoji: '💻' },
  'release-manager': { id: 'release-manager', name: 'Release Manager',  emoji: '🚀' },
  'sre':             { id: 'sre',             name: 'SRE',              emoji: '📡' },
  'archivist':       { id: 'archivist',       name: 'Archivist',        emoji: '📚' },
};
