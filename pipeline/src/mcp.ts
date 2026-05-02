// ─────────────────────────────────────────────────────
// Olympus — MCP Tool Definitions
// Exposes SDLC orchestration tools for AI agents
// ─────────────────────────────────────────────────────

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFileSync, existsSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import {
  loadReviewMatrix,
  getEpicStatus,
  buildPhaseContext,
  startPhase,
  setPhaseStatus,
  cascadeReject,
  canRejectTo,
  amendModules,
  writeEpic,
  listWorkspaceModules,
} from './orchestrator.js';
import { quickOptimize, estimateTokens, type ContentBlock } from './proteus.js';
import { detectDrift } from './argos.js';
import { shadowReview } from './nyx.js';
import { Cronus } from './cronus.js';
import {
  selectModel, getModelTable, listModelsForProvider, getAgentCapabilities,
  clearRegistryCache,
  type AthenaConfig, type AgentRole, type ModelMode, type Provider,
} from './athena.js';
import type { EpicMetadata, PhaseStatus, ReviewVerdict } from '@hermes-sdlc/shared';

export interface OlympusConfig {
  contentRoot: string;
}

export function createOlympusServer(config: OlympusConfig): McpServer {
  const server = new McpServer({
    name: 'hermes-sdlc',
    version: '0.3.0',
  });

  const { contentRoot } = config;

  const WorkspaceArg = z.string().describe('Absolute path to the user project root');
  const EpicIdArg = z.string().describe('Epic key, e.g. PROJ-123');

  const matrix = loadReviewMatrix(contentRoot);
  const PhaseEnum = z.enum(matrix.phaseOrder as [string, ...string[]]);

  const StatusEnum = z.enum([
    'pending', 'in_progress', 'in_review',
    'awaiting_human_review', 'passed', 'rejected',
    'stale', 'failed_needs_human',
  ]);

  const VerdictSchema = z.object({
    decision: z.enum(['pass', 'reject']),
    reviewer: z.string(),
    at: z.string().optional(),
    rejectTo: z.string().optional(),
    reason: z.string(),
    checklistResults: z.record(z.string(), z.enum(['pass', 'fail'])).optional(),
  }).optional();

  function ok(data: unknown) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  }

  function fail(msg: string) {
    return { content: [{ type: 'text' as const, text: msg }], isError: true };
  }

  // ─── Orchestrator Tools ────────────────────────────

  server.tool('get_review_matrix', 'Get the pipeline phase configuration.', {}, () => ok(matrix));

  server.tool('epic_status', 'Full status report for an epic.', { workspace: WorkspaceArg, epic_id: EpicIdArg },
    ({ workspace, epic_id }) => {
      try { return ok(getEpicStatus(workspace, epic_id, matrix)); }
      catch (err) { return fail(`epic_status: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('phase_context',
    'Build context payload. If token_budget is set, Proteus auto-optimizes.',
    { workspace: WorkspaceArg, epic_id: EpicIdArg, phase: PhaseEnum, token_budget: z.number().optional() },
    ({ workspace, epic_id, phase, token_budget }) => {
      try {
        const ctx = buildPhaseContext(workspace, epic_id, phase, matrix, contentRoot);
        if (token_budget && token_budget > 0) {
          const contentMap: Record<string, { content: string; type: ContentBlock['type'] }> = {};
          if (ctx.domainFiles) {
            const df = ctx.domainFiles as any;
            for (const [key, val] of Object.entries(df)) {
              const text = Array.isArray(val) ? (val as string[]).join('\n') : String(val);
              contentMap[`domain:${key}`] = { content: text, type: 'source-code' };
            }
          }
          if (ctx.upstreamArtifacts) {
            const ua = ctx.upstreamArtifacts as any;
            for (const [name, content] of Object.entries(ua)) {
              const type = name.includes('PRD') ? 'prd' : name.includes('TECH') ? 'tech-design' : name.includes('TEST') ? 'test-plan' : 'other';
              contentMap[name] = { content: String(content), type: type as ContentBlock['type'] };
            }
          }
          if (ctx.userFeedback) contentMap['feedback'] = { content: String(ctx.userFeedback), type: 'feedback' };
          const optimized = quickOptimize(contentMap, phase, token_budget);
          const cronus = new Cronus(workspace);
          const totalOriginal = Object.values(contentMap).reduce((s, v) => s + estimateTokens(v.content), 0);
          cronus.recordFromContent(epic_id, phase, 'context', '', '', totalOriginal - optimized.estimatedTokens);
          return ok({ ...ctx, proteus: { originalTokens: totalOriginal, optimizedTokens: optimized.estimatedTokens, savings: `${optimized.savings}%`, pruneLog: optimized.pruneLog }, optimizedContent: Object.fromEntries(optimized.blocks.map(b => [b.label, b.content])) });
        }
        return ok(ctx);
      } catch (err) { return fail(`phase_context: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('start_phase', 'Begin a new phase run.', { workspace: WorkspaceArg, epic_id: EpicIdArg, phase: PhaseEnum },
    ({ workspace, epic_id, phase }) => {
      try { return ok(startPhase(workspace, epic_id, phase)); }
      catch (err) { return fail(`start_phase: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('set_phase_status', 'Transition a phase status.',
    { workspace: WorkspaceArg, epic_id: EpicIdArg, phase: PhaseEnum, status: StatusEnum, verdict: VerdictSchema },
    ({ workspace, epic_id, phase, status, verdict }) => {
      try {
        const stamped: ReviewVerdict | undefined = verdict ? { ...verdict, at: verdict.at ?? new Date().toISOString() } : undefined;
        return ok(setPhaseStatus(workspace, epic_id, phase, status as PhaseStatus, stamped));
      } catch (err) { return fail(`set_phase_status: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('reject_gate', 'Reject a phase back to upstream with cascade.',
    { workspace: WorkspaceArg, epic_id: EpicIdArg, from_phase: PhaseEnum, reject_to: PhaseEnum, reason: z.string(), reviewer: z.string() },
    ({ workspace, epic_id, from_phase, reject_to, reason, reviewer }) => {
      try {
        const verdict: ReviewVerdict = { decision: 'reject', reviewer, at: new Date().toISOString(), rejectTo: reject_to, reason };
        cascadeReject(workspace, epic_id, from_phase, reject_to, verdict, matrix);
        return ok({ ok: true, verdict });
      } catch (err) { return fail(`reject_gate: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('init_epic', 'Create or overwrite epic.json.',
    { workspace: WorkspaceArg, epic_id: EpicIdArg, project: z.string(), brief: z.string(), title: z.string().optional(), owner: z.string().optional(), affected_modules: z.array(z.string()).default([]), youtrack_id: z.string().optional(), jira_id: z.string().optional() },
    ({ workspace, epic_id, project, brief, title, owner, affected_modules, youtrack_id, jira_id }) => {
      try {
        const epic: EpicMetadata = { epicId: epic_id, project, brief, affectedModules: affected_modules, ...(title ? { title } : {}), ...(owner ? { owner } : {}), trackers: { ...(youtrack_id ? { youtrack: youtrack_id } : {}), ...(jira_id ? { jira: jira_id } : {}) }, createdAt: new Date().toISOString() };
        writeEpic(workspace, epic);
        return ok({ ok: true, epic });
      } catch (err) { return fail(`init_epic: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('amend_affected_modules', 'Append modules to an epic.',
    { workspace: WorkspaceArg, epic_id: EpicIdArg, by: z.string(), added: z.array(z.string()).min(1), reason: z.string() },
    ({ workspace, epic_id, by, added, reason }) => {
      try { return ok(amendModules(workspace, epic_id, by, added, reason)); }
      catch (err) { return fail(`amend_affected_modules: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('list_project_modules', 'List core-business module files.',
    { workspace: WorkspaceArg },
    ({ workspace }) => {
      try { return ok({ workspace, modules: listWorkspaceModules(workspace) }); }
      catch (err) { return fail(`list_project_modules: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  // ─── Agent Tools ───────────────────────────────────

  server.tool('list_agents', 'List available SDLC agent personas.', {}, () => {
    const agentsDir = join(contentRoot, 'agents');
    if (!existsSync(agentsDir)) return ok([]);
    return ok(readdirSync(agentsDir).filter(f => f.endsWith('.md')).map(f => f.replace('.md', '')));
  });

  server.tool('get_agent', 'Get agent persona prompt.', { name: z.string() },
    ({ name }) => {
      const fp = join(contentRoot, 'agents', `${name}.md`);
      if (!existsSync(fp)) return fail(`Agent '${name}' not found`);
      return ok({ name, content: readFileSync(fp, 'utf-8') });
    },
  );

  // ─── Intelligence Tools ────────────────────────────

  server.tool('optimize_context', 'Proteus: Optimize content to fit token budget.',
    { phase: PhaseEnum, max_tokens: z.number().default(32000), query: z.string().optional(), content: z.record(z.string(), z.object({ text: z.string(), type: z.enum(['prd', 'tech-design', 'test-plan', 'source-code', 'diff', 'feedback', 'config', 'other']) })) },
    ({ phase, max_tokens, query, content }) => {
      try {
        const cm: Record<string, { content: string; type: ContentBlock['type'] }> = {};
        for (const [k, v] of Object.entries(content)) cm[k] = { content: v.text, type: v.type };
        return ok(quickOptimize(cm, phase, max_tokens, query));
      } catch (err) { return fail(`optimize_context: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('detect_drift', 'Argos: Detect spec drift between PRD and implementation.',
    { prd: z.string(), tech_design: z.string().optional(), implementation: z.string().optional(), test_plan: z.string().optional() },
    ({ prd, tech_design, implementation, test_plan }) => {
      try { return ok(detectDrift({ prd, techDesign: tech_design, implementation, testPlan: test_plan })); }
      catch (err) { return fail(`detect_drift: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('token_report', 'Cronus: Token usage report.', { workspace: WorkspaceArg },
    ({ workspace }) => {
      try { return ok(new Cronus(workspace).report()); }
      catch (err) { return fail(`token_report: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool('shadow_review', 'Nyx: Automated pre-review screening.',
    { phase: PhaseEnum, artifact: z.string(), prd: z.string().optional(), diff: z.string().optional(), checklist: z.array(z.string()).optional() },
    ({ phase, artifact, prd, diff, checklist }) => {
      try { return ok(shadowReview({ phase, artifact, prd, diff, checklist })); }
      catch (err) { return fail(`shadow_review: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  // ─── Athena Model Router ───────────────────────────

  server.tool(
    'select_model',
    'Athena: Select model for a role. Registry loaded from config/model-registry.json (editable, no rebuild).',
    {
      role: z.enum(['po', 'tech-lead', 'developer', 'qa', 'release-manager']),
      mode: z.enum(['default', 'manual', 'auto']).default('default'),
      preferred_provider: z.enum(['anthropic', 'openai', 'google']).optional(),
      target_agent: z.enum(['claude-code', 'codex', 'antigravity']).optional().describe('Which agent will execute — affects capability check'),
      manual_models: z.record(z.string(), z.string()).optional(),
    },
    ({ role, mode, preferred_provider, target_agent, manual_models }) => {
      try {
        const cfg: AthenaConfig = { mode: mode as ModelMode, preferredProvider: preferred_provider as Provider | undefined, manualModels: manual_models, targetAgent: target_agent };
        return ok(selectModel(role as AgentRole, cfg, contentRoot));
      } catch (err) { return fail(`select_model: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool(
    'list_models',
    'Athena: List known models by provider (from config/model-registry.json).',
    { provider: z.enum(['anthropic', 'openai', 'google']).default('anthropic') },
    ({ provider }) => {
      try { return ok(listModelsForProvider(provider as Provider, contentRoot)); }
      catch (err) { return fail(`list_models: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool(
    'model_table',
    'Athena: Full model assignment table for all roles.',
    {
      mode: z.enum(['default', 'manual', 'auto']).default('auto'),
      preferred_provider: z.enum(['anthropic', 'openai', 'google']).optional(),
      target_agent: z.enum(['claude-code', 'codex', 'antigravity']).optional(),
      manual_models: z.record(z.string(), z.string()).optional(),
    },
    ({ mode, preferred_provider, target_agent, manual_models }) => {
      try {
        const cfg: AthenaConfig = { mode: mode as ModelMode, preferredProvider: preferred_provider as Provider | undefined, manualModels: manual_models, targetAgent: target_agent };
        return ok(getModelTable(cfg, contentRoot));
      } catch (err) { return fail(`model_table: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  server.tool(
    'reload_model_registry',
    'Athena: Reload model registry from config/model-registry.json. Call after editing the file.',
    {},
    () => {
      clearRegistryCache();
      return ok({ reloaded: true, message: 'Model registry cache cleared. Next call will load fresh data.' });
    },
  );

  server.tool(
    'agent_capabilities',
    'Athena: Show what each agent (Claude Code, Codex, Antigravity) can do with model hints.',
    {},
    () => {
      try { return ok(getAgentCapabilities(contentRoot)); }
      catch (err) { return fail(`agent_capabilities: ${err instanceof Error ? err.message : String(err)}`); }
    },
  );

  return server;
}

