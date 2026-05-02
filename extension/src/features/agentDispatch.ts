// ─────────────────────────────────────────────────────
// Agent Dispatch — Route commands to Claude Code / Codex / Antigravity
// All agents use the same workflow file approach.
// ─────────────────────────────────────────────────────

import * as vscode from 'vscode';

export type AgentTarget = 'claude-code' | 'codex' | 'antigravity';

interface DispatchPayload {
  epicKey: string;
  phase: string;
  command: string;
  prompt?: string;
}

/**
 * Dispatch a phase execution to the appropriate AI agent.
 */
export async function dispatchToAgent(
  target: AgentTarget,
  payload: DispatchPayload,
): Promise<void> {
  switch (target) {
    case 'claude-code':
      await dispatchClaudeCode(payload);
      break;
    case 'codex':
      await dispatchCodex(payload);
      break;
    case 'antigravity':
      await dispatchAntigravity(payload);
      break;
  }
}

/**
 * Let user pick which AI agent to dispatch to.
 */
export async function pickAgentAndDispatch(payload: DispatchPayload): Promise<void> {
  const agents: vscode.QuickPickItem[] = [
    { label: '$(terminal) Claude Code', description: 'Paste prompt into active terminal', detail: 'claude-code' },
    { label: '$(clippy) Codex CLI', description: 'Copy codex command to clipboard', detail: 'codex' },
    { label: '$(zap) Antigravity', description: 'Open workflow for execution', detail: 'antigravity' },
  ];

  const pick = await vscode.window.showQuickPick(agents, {
    placeHolder: `Dispatch ${payload.phase} for ${payload.epicKey} to...`,
  });
  if (!pick?.detail) return;

  await dispatchToAgent(pick.detail as AgentTarget, payload);
}

// ─── Shared ──────────────────────────────────────────

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * Generate workflow file and return its path.
 * Both Claude Code and Antigravity use this.
 */
function ensureWorkflowFile(payload: DispatchPayload): string | undefined {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) return undefined;

  const fs = require('fs');
  const path = require('path');

  const workflowDir = path.join(workspaceRoot, '.agent', 'workflows');
  fs.mkdirSync(workflowDir, { recursive: true });

  const workflowFile = path.join(
    workflowDir,
    `hermes-${payload.epicKey}-${payload.phase}.md`,
  );

  const content = [
    '---',
    `name: "Hermes: ${payload.phase} for ${payload.epicKey}"`,
    `description: "Execute SDLC phase ${payload.phase} for epic ${payload.epicKey}"`,
    '---',
    '',
    `# Execute SDLC Phase: ${payload.phase} for ${payload.epicKey}`,
    '',
    `Run the **${payload.phase}** phase for epic **${payload.epicKey}** using the Hermes MCP tools.`,
    '',
    '## Steps',
    '',
    `1. Call \`start_phase\` with workspace \`${workspaceRoot}\`, epic_id \`${payload.epicKey}\`, phase \`${payload.phase}\``,
    '2. Call `phase_context` to get the full context payload for this phase',
    '3. Call `get_agent` to load the assigned agent persona',
    '4. Follow the agent persona instructions to create the required artifacts',
    `5. Write all artifacts to \`docs/sdlc/epics/${payload.epicKey}/phases/${payload.phase}/\``,
    '6. Call `set_phase_status` with status `in_review` when all artifacts are created',
    '',
    '## Important',
    '',
    '- Create thorough, production-quality content',
    '- No placeholders or TODO markers',
    '- Follow the quality checklist from phase_context',
  ].join('\n');

  fs.writeFileSync(workflowFile, content, 'utf-8');
  return workflowFile;
}

/**
 * Build a natural language prompt for agents that use text input (Claude Code terminal, Codex).
 */
function buildPrompt(payload: DispatchPayload): string {
  const workspaceRoot = getWorkspaceRoot() ?? '.';
  return [
    `Execute SDLC phase "${payload.phase}" for epic ${payload.epicKey}.`,
    `Use the hermes MCP server tools:`,
    `1. start_phase(workspace="${workspaceRoot}", epic_id="${payload.epicKey}", phase="${payload.phase}")`,
    `2. phase_context(workspace="${workspaceRoot}", epic_id="${payload.epicKey}", phase="${payload.phase}")`,
    `3. get_agent(name=<agent from phase config>)`,
    `4. Create required artifacts following the agent persona`,
    `5. set_phase_status(workspace="${workspaceRoot}", epic_id="${payload.epicKey}", phase="${payload.phase}", status="in_review")`,
  ].join('\n');
}

// ─── Agent-Specific Dispatch ─────────────────────────

async function dispatchClaudeCode(payload: DispatchPayload): Promise<void> {
  const prompt = buildPrompt(payload);

  // Try to paste into active Claude Code terminal
  const terminal = vscode.window.activeTerminal;
  if (terminal) {
    terminal.sendText(prompt, false); // false = don't press Enter
    terminal.show();
    vscode.window.showInformationMessage(
      `Hermes: Prompt sent to terminal. Press Enter to run.`,
    );
  } else {
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showInformationMessage(
      `Hermes: No active terminal. Prompt copied to clipboard.`,
    );
  }
}

async function dispatchCodex(payload: DispatchPayload): Promise<void> {
  const prompt = buildPrompt(payload);
  const cmd = `codex "${prompt.replace(/"/g, '\\"').replace(/\n/g, ' ')}"`;
  await vscode.env.clipboard.writeText(cmd);
  vscode.window.showInformationMessage(
    `Hermes: Codex command copied. Paste in terminal to run.`,
  );
}

async function dispatchAntigravity(payload: DispatchPayload): Promise<void> {
  const workflowFile = ensureWorkflowFile(payload);
  if (!workflowFile) {
    vscode.window.showErrorMessage('Hermes: No workspace folder open.');
    return;
  }

  // Open the workflow file — Antigravity's Workflow Editor picks it up
  const doc = vscode.Uri.file(workflowFile);
  await vscode.commands.executeCommand('vscode.open', doc);
}

// ─── Exports ─────────────────────────────────────────

export function buildAdvanceCommand(epicKey: string): string {
  return buildPrompt({ epicKey, phase: 'plan', command: '' });
}
