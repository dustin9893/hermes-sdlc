// ─────────────────────────────────────────────────────
// Hermes SDLC — MCP Auto-Setup
// Safe, non-destructive installation for all AI agents.
//
// Principles:
//   1. Never overwrite existing config — merge only
//   2. Backup before any modification
//   3. Always ask user permission first
//   4. Support all agents: Claude Code, Antigravity, Codex
//   5. Detect dev vs published install automatically
// ─────────────────────────────────────────────────────

import * as vscode from 'vscode';
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';

// ─── Agent Definitions ──────────────────────────────

interface AgentTarget {
  id: string;
  name: string;
  /** Paths to check — first existing file wins */
  configPaths: string[];
  /** JSON path to MCP servers object: "mcpServers" or nested */
  mcpKey: string;
  /** How the server entry should look */
  buildEntry: (pipelinePath: string) => Record<string, unknown>;
}

const HERMES_KEY = 'hermes';

function getAgentTargets(): AgentTarget[] {
  const home = homedir();

  return [
    {
      id: 'claude-code',
      name: 'Claude Code',
      configPaths: [
        join(home, '.claude', 'claude_code_config.json'),
        // Project-level (handled separately via workspace)
      ],
      mcpKey: 'mcpServers',
      buildEntry: (p) => ({ command: 'node', args: [p] }),
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      configPaths: [
        join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      ],
      mcpKey: 'mcpServers',
      buildEntry: (p) => ({ command: 'node', args: [p] }),
    },
    // Codex uses AGENTS.md convention — no JSON config needed
  ];
}

// ─── Core Logic ─────────────────────────────────────

interface SetupResult {
  agent: string;
  status: 'installed' | 'already_exists' | 'skipped' | 'error';
  detail?: string;
}

/**
 * Safely read a JSON config file.
 * Returns empty object if file missing or malformed — never throws.
 */
function safeReadJson(filePath: string): Record<string, any> {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return {};
  }
}

/**
 * Create a timestamped backup of a config file before modifying.
 * Returns the backup path.
 */
function backupFile(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.backup-${ts}`;
  try {
    copyFileSync(filePath, backupPath);
    return backupPath;
  } catch {
    return undefined;
  }
}

/**
 * Safely write JSON config — preserves formatting, creates dirs.
 */
function safeWriteJson(filePath: string, data: Record<string, any>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

/**
 * Detect the pipeline entry point path.
 * - Dev: resolve from extension source tree (../pipeline/dist/index.js)
 * - Published: will use npx @hermes-sdlc/pipeline
 */
function resolvePipelinePath(context: vscode.ExtensionContext): string {
  // Dev mode: resolve relative to extension
  const devPath = context.asAbsolutePath(join('..', 'pipeline', 'dist', 'index.js'));
  if (existsSync(devPath)) return devPath;

  // Published: assume npm global or npx
  // In published mode, we'd use npx but for now dev path is fine
  return devPath;
}

/**
 * Install Hermes MCP server into a single agent's config.
 * Non-destructive: only adds if not present, always backups first.
 */
function installForAgent(
  agent: AgentTarget,
  pipelinePath: string,
): SetupResult {
  // Find the first existing config file for this agent
  let configPath = agent.configPaths.find(p => existsSync(p));

  // If no config exists yet, use the first path (will create)
  if (!configPath) {
    configPath = agent.configPaths[0];
  }

  try {
    const config = safeReadJson(configPath);

    // Ensure mcpServers object exists
    if (!config[agent.mcpKey]) {
      config[agent.mcpKey] = {};
    }

    const servers = config[agent.mcpKey] as Record<string, unknown>;

    // ─── KEY SAFETY CHECK: never overwrite existing hermes config ───
    if (servers[HERMES_KEY]) {
      return {
        agent: agent.name,
        status: 'already_exists',
        detail: configPath,
      };
    }

    // Backup existing file before modification
    if (existsSync(configPath)) {
      const backup = backupFile(configPath);
      if (backup) {
        console.log(`[Hermes] Backed up ${configPath} → ${backup}`);
      }
    }

    // Add hermes entry — never touch other entries
    servers[HERMES_KEY] = agent.buildEntry(pipelinePath);
    safeWriteJson(configPath, config);

    return {
      agent: agent.name,
      status: 'installed',
      detail: configPath,
    };
  } catch (err) {
    return {
      agent: agent.name,
      status: 'error',
      detail: String(err),
    };
  }
}

// ─── Public API ─────────────────────────────────────

/**
 * Auto-detect installed AI agents and offer to configure MCP.
 * Called on extension activation.
 */
export async function autoSetupMcp(context: vscode.ExtensionContext): Promise<void> {
  const agents = getAgentTargets();
  const pipelinePath = resolvePipelinePath(context);

  // Find which agents are installed (have config dir)
  const detected = agents.filter(a =>
    a.configPaths.some(p => existsSync(dirname(p))),
  );

  if (detected.length === 0) {
    console.log('[Hermes] No AI agents detected — skipping MCP setup');
    return;
  }

  // Check which ones already have hermes configured
  const needSetup = detected.filter(a => {
    const configPath = a.configPaths.find(p => existsSync(p)) ?? a.configPaths[0];
    const config = safeReadJson(configPath);
    const servers = (config[a.mcpKey] ?? {}) as Record<string, unknown>;
    return !servers[HERMES_KEY];
  });

  if (needSetup.length === 0) {
    console.log('[Hermes] MCP already configured for all detected agents');
    return;
  }

  // ─── ASK USER PERMISSION ───
  const agentNames = needSetup.map(a => a.name).join(', ');
  const choice = await vscode.window.showInformationMessage(
    `Hermes detected ${agentNames}. Setup MCP pipeline server?`,
    { modal: false },
    'Yes, setup all',
    'Choose agents...',
    'Not now',
  );

  if (!choice || choice === 'Not now') return;

  let targets = needSetup;
  if (choice === 'Choose agents...') {
    const picks = await vscode.window.showQuickPick(
      needSetup.map(a => ({ label: a.name, picked: true, agent: a })),
      { canPickMany: true, placeHolder: 'Select agents to configure' },
    );
    if (!picks || picks.length === 0) return;
    targets = picks.map((p: any) => p.agent);
  }

  // ─── INSTALL ───
  const results: SetupResult[] = [];
  for (const agent of targets) {
    results.push(installForAgent(agent, pipelinePath));
  }

  // ─── REPORT ───
  const installed = results.filter(r => r.status === 'installed');
  const errors = results.filter(r => r.status === 'error');

  if (installed.length > 0) {
    const names = installed.map(r => r.agent).join(', ');
    const restartHint = installed.some(r => r.agent === 'Antigravity')
      ? ' Restart Antigravity to activate.'
      : '';
    vscode.window.showInformationMessage(
      `✅ Hermes MCP installed for: ${names}.${restartHint}`,
    );
  }

  if (errors.length > 0) {
    const errMsg = errors.map(r => `${r.agent}: ${r.detail}`).join('\n');
    vscode.window.showWarningMessage(`Hermes MCP setup errors:\n${errMsg}`);
  }
}

/**
 * Manual command: hermes.setupMcp
 * Lets user re-run setup or configure additional agents.
 */
export async function manualSetupMcp(context: vscode.ExtensionContext): Promise<void> {
  const agents = getAgentTargets();
  const pipelinePath = resolvePipelinePath(context);

  const items = agents.map(a => {
    const configPath = a.configPaths.find(p => existsSync(p)) ?? a.configPaths[0];
    const config = safeReadJson(configPath);
    const servers = (config[a.mcpKey] ?? {}) as Record<string, unknown>;
    const installed = !!servers[HERMES_KEY];

    return {
      label: a.name,
      description: installed ? '✅ Configured' : '⚪ Not configured',
      picked: !installed,
      agent: a,
      installed,
    };
  });

  const picks = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: 'Select agents to configure Hermes MCP',
  });

  if (!picks || picks.length === 0) return;

  for (const pick of picks) {
    if ((pick as any).installed) {
      const overwrite = await vscode.window.showWarningMessage(
        `${(pick as any).agent.name} already has Hermes configured. Overwrite?`,
        'Yes', 'No',
      );
      if (overwrite !== 'Yes') continue;
      // Remove existing entry first so installForAgent will re-add
      const agent = (pick as any).agent as AgentTarget;
      const configPath = agent.configPaths.find(p => existsSync(p)) ?? agent.configPaths[0];
      const config = safeReadJson(configPath);
      if (config[agent.mcpKey]) {
        delete (config[agent.mcpKey] as any)[HERMES_KEY];
        safeWriteJson(configPath, config);
      }
    }
    const result = installForAgent((pick as any).agent, pipelinePath);
    if (result.status === 'installed') {
      vscode.window.showInformationMessage(`✅ ${result.agent}: MCP configured at ${result.detail}`);
    } else if (result.status === 'error') {
      vscode.window.showErrorMessage(`❌ ${result.agent}: ${result.detail}`);
    }
  }
}

/**
 * Uninstall: remove hermes entry from all agents.
 * Used when extension is uninstalled.
 */
export function uninstallMcp(): void {
  const agents = getAgentTargets();
  for (const agent of agents) {
    const configPath = agent.configPaths.find(p => existsSync(p));
    if (!configPath) continue;

    const config = safeReadJson(configPath);
    const servers = config[agent.mcpKey] as Record<string, unknown> | undefined;
    if (!servers || !servers[HERMES_KEY]) continue;

    backupFile(configPath);
    delete servers[HERMES_KEY];
    safeWriteJson(configPath, config);
    console.log(`[Hermes] Removed MCP config from ${agent.name}`);
  }
}
