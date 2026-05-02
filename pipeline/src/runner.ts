#!/usr/bin/env node
// ─────────────────────────────────────────────────────
// Hermes Autonomous Runner
// Runs a pipeline phase without needing an AI chat.
// Calls Gemini API directly, writes artifacts, updates status.
//
// Usage:
//   node runner.js --workspace /path --epic WEB-042 --phase plan
//   node runner.js --workspace /path --epic WEB-042 --phase plan --api-key AIza...
//
// API key resolution:
//   1. --api-key flag
//   2. GEMINI_API_KEY env var
//   3. GOOGLE_API_KEY env var
// ─────────────────────────────────────────────────────

import { GoogleGenAI } from '@google/genai';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { parseArgs } from 'util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTENT_ROOT = resolve(__dirname, '..', '..');

// ─── Types ───────────────────────────────────────────

interface RunConfig {
  workspace: string;
  epicId: string;
  phase: string;
  apiKey: string;
  model: string;
}

// ─── Parse CLI args ──────────────────────────────────

function parseConfig(): RunConfig {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string', short: 'w' },
      epic: { type: 'string', short: 'e' },
      phase: { type: 'string', short: 'p' },
      'api-key': { type: 'string' },
      model: { type: 'string', short: 'm' },
    },
    allowPositionals: false,
  });

  const workspace = values.workspace;
  const epicId = values.epic;
  const phase = values.phase;
  const apiKey = values['api-key'] || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  const model = values.model || 'gemini-2.5-flash';

  if (!workspace || !epicId || !phase) {
    console.error('Usage: hermes-runner --workspace /path --epic WEB-042 --phase plan');
    process.exit(1);
  }
  if (!apiKey) {
    console.error('Error: No API key. Set GEMINI_API_KEY or use --api-key flag.');
    process.exit(1);
  }

  return { workspace, epicId, phase, apiKey, model };
}

// ─── File helpers ────────────────────────────────────

function readJson(filePath: string): any {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf-8'));
}

function writeJson(filePath: string, data: any): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function writeText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf-8');
}

// ─── Epic & Phase state ──────────────────────────────

function epicDir(workspace: string, epicId: string): string {
  return resolve(workspace, 'docs', 'sdlc', 'epics', epicId);
}

function phaseDir(workspace: string, epicId: string, phase: string): string {
  return resolve(epicDir(workspace, epicId), 'phases', phase);
}

function loadEpic(workspace: string, epicId: string): any {
  const filePath = resolve(epicDir(workspace, epicId), 'epic.json');
  const epic = readJson(filePath);
  if (!epic) {
    console.error(`Error: epic.json not found at ${filePath}`);
    process.exit(1);
  }
  return epic;
}

function loadAgentPersona(agentName: string): string {
  const agentPath = resolve(CONTENT_ROOT, 'agents', `${agentName}.md`);
  if (existsSync(agentPath)) {
    return readFileSync(agentPath, 'utf-8');
  }
  return `You are the ${agentName} agent. Execute the ${agentName} role.`;
}

function loadReviewMatrix(): any {
  const matrixPath = resolve(CONTENT_ROOT, 'config', 'review-matrix.json');
  return readJson(matrixPath) ?? {};
}

function updatePhaseStatus(workspace: string, epicId: string, phase: string, status: string, extra: any = {}): void {
  const dir = phaseDir(workspace, epicId, phase);
  const statusPath = resolve(dir, 'status.json');
  const current = readJson(statusPath) ?? { phase, status: 'pending', revision: 0 };

  const updated = {
    ...current,
    status,
    ...extra,
    ...(status === 'in_progress' ? { startedAt: new Date().toISOString() } : {}),
    ...(status === 'in_review' ? { completedAt: new Date().toISOString() } : {}),
  };

  if (status === 'in_progress' && current.status !== 'in_progress') {
    updated.revision = (current.revision ?? 0) + 1;
  }

  writeJson(statusPath, updated);
}

// ─── Agent mapping ───────────────────────────────────

const PHASE_AGENT: Record<string, string> = {
  plan: 'po',
  design: 'tech-lead',
  'test-plan': 'qa',
  implement: 'developer',
  review: 'tech-lead',
  'execute-test': 'qa',
  release: 'release-manager',
  monitor: 'release-manager',
  'doc-sync': 'tech-lead',
};

// ─── Prompt builder ──────────────────────────────────

function buildPrompt(epic: any, phase: string, persona: string, matrix: any): string {
  const phaseConfig = matrix.phases?.[phase] ?? {};
  const checklists = phaseConfig.checklists ?? {};

  return `
${persona}

---

## Epic Context

- **Epic ID**: ${epic.epicId}
- **Title**: ${epic.title ?? 'N/A'}
- **Project**: ${epic.project}
- **Brief**: ${epic.brief}
- **Affected Modules**: ${(epic.affectedModules ?? []).join(', ') || 'N/A'}

## Your Task

Execute the **${phase}** phase for this epic. Create the required artifacts as markdown files.

## Quality Checklist
${JSON.stringify(checklists, null, 2)}

## Output Format

Return your output as a JSON object with this structure:
\`\`\`json
{
  "artifacts": [
    {
      "filename": "PRD.md",
      "content": "... full markdown content ..."
    },
    {
      "filename": "${epic.epicId}.md",
      "content": "... full markdown content ..."
    }
  ],
  "summary": "Brief summary of what was created"
}
\`\`\`

Create thorough, production-quality content. No placeholders or TODOs.
`.trim();
}

// ─── Main runner ─────────────────────────────────────

async function run(): Promise<void> {
  const config = parseConfig();
  const { workspace, epicId, phase, apiKey, model } = config;

  console.log(`\n⚡ Hermes Runner — ${epicId} / ${phase}`);
  console.log(`  Model: ${model}`);
  console.log(`  Workspace: ${workspace}\n`);

  // 1. Load epic
  const epic = loadEpic(workspace, epicId);
  console.log(`📋 Epic: ${epic.title ?? epicId}`);
  console.log(`   Brief: ${epic.brief}\n`);

  // 2. Update status → in_progress
  updatePhaseStatus(workspace, epicId, phase, 'in_progress');
  console.log(`🔄 Phase "${phase}" → in_progress\n`);

  // 3. Load agent persona
  const agentName = PHASE_AGENT[phase] ?? 'developer';
  const persona = loadAgentPersona(agentName);
  console.log(`🤖 Agent: ${agentName}\n`);

  // 4. Load review matrix
  const matrix = loadReviewMatrix();

  // 5. Build prompt
  const prompt = buildPrompt(epic, phase, persona, matrix);

  // 6. Call Gemini API
  console.log(`🧠 Calling ${model}...`);
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      temperature: 0.7,
    },
  });

  const text = response.text ?? '';
  console.log(`✅ Response received (${text.length} chars)\n`);

  // 7. Parse and write artifacts
  let result: any;
  try {
    result = JSON.parse(text);
  } catch {
    // If JSON parse fails, save raw response
    const outputDir = phaseDir(workspace, epicId, phase);
    writeText(resolve(outputDir, `${phase}-output.md`), text);
    console.log(`⚠️  Could not parse JSON — saved raw output to ${phase}-output.md`);
    updatePhaseStatus(workspace, epicId, phase, 'in_review');
    return;
  }

  const outputDir = phaseDir(workspace, epicId, phase);
  const artifacts = result.artifacts ?? [];

  for (const artifact of artifacts) {
    const filePath = resolve(outputDir, artifact.filename);
    writeText(filePath, artifact.content);
    console.log(`📄 Created: ${artifact.filename}`);
  }

  if (result.summary) {
    console.log(`\n📝 Summary: ${result.summary}`);
  }

  // 8. Update status → in_review (awaiting human gate)
  updatePhaseStatus(workspace, epicId, phase, 'in_review');
  console.log(`\n🔔 Phase "${phase}" → in_review (awaiting review)\n`);
  console.log(`Done! Check artifacts in: ${outputDir}\n`);
}

run().catch((err) => {
  console.error(`\n❌ Error: ${err.message ?? err}`);
  process.exit(1);
});
