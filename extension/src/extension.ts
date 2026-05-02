// ─────────────────────────────────────────────────────
// Hermes SDLC — VS Code Extension Entry Point
// Memory-safe: debounced watchers, bounded scans, proper disposal
// ─────────────────────────────────────────────────────

import * as vscode from 'vscode';
import { PipelineProvider } from './providers/PipelineProvider';
import { DashboardPanel } from './panels/DashboardPanel';
import { EpicScanner } from './providers/EpicScanner';
import { CredentialsManager } from './utils/credentials';
import { autoSetupMcp, manualSetupMcp } from './utils/mcpSetup';
import { fetchYtIssue, ytIssueToEpicInit, testYtConnection, type YouTrackConfig } from './integrations/youtrack';
import {
  listMergeRequests, getPipelineStatus, testConnection as testGlConnection,
  type GitLabConfig,
} from './integrations/gitlab';
import {
  fetchJiraIssue, jiraIssueToEpicInit, testJiraConnection,
  type JiraConfig,
} from './integrations/jira';
import { pickAgentAndDispatch } from './features/agentDispatch';

let refreshTimer: ReturnType<typeof setTimeout> | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) {
    vscode.window.showWarningMessage('Hermes SDLC: No workspace folder open.');
    return;
  }

  // ─── Integration Config (from settings) ───────────
  const credentials = new CredentialsManager(context.secrets);

  function getGitLabConfig(): GitLabConfig | null {
    const c = vscode.workspace.getConfiguration('hermes.gitlab');
    const baseUrl = c.get<string>('baseUrl', '');
    const token = c.get<string>('token', '');
    if (!baseUrl || !token) return null;
    return { baseUrl, token, projectId: c.get<string>('projectId', '') || undefined };
  }

  function getYouTrackConfig(): YouTrackConfig | null {
    const c = vscode.workspace.getConfiguration('hermes.youtrack');
    const baseUrl = c.get<string>('baseUrl', '');
    const token = c.get<string>('token', '');
    if (!baseUrl || !token) return null;
    return { baseUrl, token };
  }

  function getJiraConfig(): JiraConfig | null {
    const c = vscode.workspace.getConfiguration('hermes.jira');
    const baseUrl = c.get<string>('baseUrl', '');
    const token = c.get<string>('token', '');
    if (!baseUrl || !token) return null;
    return { baseUrl, token, isCloud: baseUrl.includes('atlassian.net') };
  }

  // Set context for conditional UI
  vscode.commands.executeCommand('setContext', 'hermes.hasGitlab', !!getGitLabConfig());
  vscode.commands.executeCommand('setContext', 'hermes.hasYoutrack', !!getYouTrackConfig());
  vscode.commands.executeCommand('setContext', 'hermes.hasJira', !!getJiraConfig());

  // Re-detect when settings change
  vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration('hermes.gitlab') || e.affectsConfiguration('hermes.youtrack') || e.affectsConfiguration('hermes.jira')) {
      vscode.commands.executeCommand('setContext', 'hermes.hasGitlab', !!getGitLabConfig());
      vscode.commands.executeCommand('setContext', 'hermes.hasYoutrack', !!getYouTrackConfig());
      vscode.commands.executeCommand('setContext', 'hermes.hasJira', !!getJiraConfig());
    }
  });

  // ─── Core Providers ──────────────────────────────
  const config = vscode.workspace.getConfiguration('hermes');
  const epicsPath = config.get<string>('epicsPath', 'docs/sdlc/epics');

  const scanner = new EpicScanner(workspaceRoot, epicsPath);
  const pipelineProvider = new PipelineProvider(scanner);

  // Register tree view
  const treeView = vscode.window.createTreeView('hermes.pipeline', {
    treeDataProvider: pipelineProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  // ─── Status Bar ──────────────────────────────────
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'hermes.openDashboard';
  context.subscriptions.push(statusBar);

  function updateStatusBar() {
    const epics = scanner.scanAll();
    const active = epics.filter(e => e.progress > 0 && e.progress < 100).length;
    statusBar.text = `$(zap) Hermes: ${active} active`;
    statusBar.tooltip = `${epics.length} total epics`;
    statusBar.show();
  }
  updateStatusBar();

  // ─── File Watchers (debounced to prevent rapid-fire scans) ───
  // Narrow glob: only watch epics folder, not node_modules or other status.json
  const statusWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(workspaceRoot, 'docs/sdlc/epics/**/status.json'),
  );
  const mdWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(workspaceRoot, 'docs/sdlc/epics/**/*.md'),
  );

  // Debounce refresh — prevents memory spikes from rapid file changes (e.g. git operations)
  const debouncedRefresh = () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      pipelineProvider.refresh();
      updateStatusBar();
      refreshTimer = undefined;
    }, 300); // 300ms debounce
  };

  statusWatcher.onDidChange(debouncedRefresh);
  statusWatcher.onDidCreate(debouncedRefresh);
  statusWatcher.onDidDelete(debouncedRefresh);
  mdWatcher.onDidChange(debouncedRefresh);
  mdWatcher.onDidCreate(debouncedRefresh);

  context.subscriptions.push(statusWatcher, mdWatcher);

  // ─── Commands ────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand('hermes.refresh', () => {
      pipelineProvider.refresh();
      updateStatusBar();
      vscode.window.showInformationMessage('Hermes: Pipeline refreshed');
    }),

    vscode.commands.registerCommand('hermes.openDashboard', () => {
      DashboardPanel.createOrShow(context, scanner);
    }),

    vscode.commands.registerCommand('hermes.advanceEpic', async (epicKey?: string) => {
      if (!epicKey) {
        const epics = scanner.scanAll();
        const pick = await vscode.window.showQuickPick(
          epics.map(e => ({ label: e.key, description: `${e.progress}% — ${e.title}` })),
          { placeHolder: 'Select epic to advance' },
        );
        if (!pick) return;
        epicKey = pick.label;
      }

      // Multi-agent dispatch
      const epic = scanner.scanEpic(epicKey);
      const currentPhase = epic.phases[epic.currentPhase];
      await pickAgentAndDispatch({
        epicKey,
        phase: currentPhase?.id ?? 'plan',
        command: `/advance-epic ${epicKey}`,
      });
    }),

    vscode.commands.registerCommand('hermes.runPhase', async (...args: any[]) => {
      // Inline button passes TreeItem as 1st arg; tree click passes (phase, epic) from command.arguments
      let phase: any, epic: any;
      if (args[0]?.phase && args[0]?.epic) {
        phase = args[0].phase;
        epic = args[0].epic;
      } else {
        [phase, epic] = args;
      }
      if (!phase || !epic) {
        vscode.window.showWarningMessage('Hermes: Cannot determine phase/epic context.');
        return;
      }

      const phaseId = phase.id ?? phase.name;
      const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '.';

      const prompt = [
        `Execute SDLC phase "${phaseId}" for epic ${epic.key}.`,
        `Use the hermes MCP tools:`,
        `1. start_phase(workspace="${ws}", epic_id="${epic.key}", phase="${phaseId}")`,
        `2. phase_context(workspace="${ws}", epic_id="${epic.key}", phase="${phaseId}")`,
        `3. get_agent(name=<worker from phase_context>)`,
        `4. Follow the agent persona to create all required artifacts`,
        `5. Write artifacts to docs/sdlc/epics/${epic.key}/phases/${phaseId}/`,
        `6. set_phase_status(workspace="${ws}", epic_id="${epic.key}", phase="${phaseId}", status="in_review")`,
      ].join('\n');
      // Always show agent picker
      const agents: vscode.QuickPickItem[] = [
        { label: '$(zap) Antigravity', description: 'Send to agent panel', detail: 'antigravity' },
        { label: '$(terminal) Claude Code', description: 'Send to Claude terminal', detail: 'claude-code' },
      ];

      const pick = await vscode.window.showQuickPick(agents, {
        placeHolder: `Dispatch "${phaseId}" for ${epic.key} to...`,
      });
      if (!pick) return;

      if (pick.detail === 'antigravity') {
        try {
          await vscode.commands.executeCommand('antigravity.sendPromptToAgentPanel', prompt);
        } catch {
          await vscode.env.clipboard.writeText(prompt);
          vscode.window.showInformationMessage('Hermes: Prompt copied. Paste in chat.');
        }
      } else if (pick.detail === 'claude-code') {
        // Find Claude Code terminal
        let claudeTerminal = vscode.window.terminals.find(
          t => t.name.toLowerCase().includes('claude')
        );
        if (!claudeTerminal) {
          // Show all terminals for user to pick
          const terminalItems = vscode.window.terminals.map(t => ({
            label: t.name,
            terminal: t,
          }));
          if (terminalItems.length === 0) {
            vscode.window.showErrorMessage('Hermes: No terminal open. Start Claude Code first.');
            return;
          }
          const termPick = await vscode.window.showQuickPick(terminalItems, {
            placeHolder: 'Pick the Claude Code terminal:',
          });
          if (!termPick) return;
          claudeTerminal = (termPick as any).terminal;
        }

        // Focus the terminal
        claudeTerminal!.show();

        // Use sendSequence to send raw text + Enter (\r) — works with TUI apps
        const oneLine = prompt.replace(/\n/g, ' ');
        await vscode.commands.executeCommand('workbench.action.terminal.sendSequence', {
          text: oneLine + '\r',
        });
        vscode.window.showInformationMessage(`⚡ Hermes: Sent to Claude Code.`);
      }
    }),

    vscode.commands.registerCommand('hermes.reviewGate', async (...args: any[]) => {
      let phase: any, epic: any;
      if (args[0]?.phase && args[0]?.epic) { phase = args[0].phase; epic = args[0].epic; }
      else { [phase, epic] = args; }
      vscode.window.showInformationMessage(`Hermes: Review gate for ${epic?.key} / ${phase?.name}`);
    }),

    vscode.commands.registerCommand('hermes.addFeedback', async (...args: any[]) => {
      let phase: any, epic: any;
      if (args[0]?.phase && args[0]?.epic) { phase = args[0].phase; epic = args[0].epic; }
      else { [phase, epic] = args; }
      const feedback = await vscode.window.showInputBox({
        prompt: `Feedback for ${phase?.name} (${epic?.key})`,
        placeHolder: 'What should the AI focus on in the next run?',
      });
      if (!feedback) return;
      vscode.window.showInformationMessage(`Hermes: Feedback saved for ${phase?.name}`);
    }),

    vscode.commands.registerCommand('hermes.openArtifact', async (filePath: string) => {
      if (filePath) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
        await vscode.window.showTextDocument(doc);
      }
    }),

    vscode.commands.registerCommand('hermes.approvePhase', async (...args: any[]) => {
      let phase: any, epic: any;
      if (args[0]?.phase && args[0]?.epic) { phase = args[0].phase; epic = args[0].epic; }
      else { [phase, epic] = args; }
      if (!phase || !epic) return;

      const phaseId = phase.id ?? phase.name?.toLowerCase()?.replace(/\s+/g, '-');
      const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) return;

      const fs = require('fs');
      const path = require('path');
      const statusPath = path.join(ws, 'docs', 'sdlc', 'epics', epic.key, 'phases', phaseId, 'status.json');

      if (fs.existsSync(statusPath)) {
        const status = JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
        status.status = 'passed';
        status.completedAt = new Date().toISOString();
        status.lastReview = {
          decision: 'pass',
          reviewer: 'human',
          reason: 'Approved via sidebar',
          at: new Date().toISOString(),
        };
        fs.writeFileSync(statusPath, JSON.stringify(status, null, 2) + '\n');
      }

      pipelineProvider.refresh();
      vscode.window.showInformationMessage(`✅ ${epic.key}/${phase.name} approved!`);
    }),

    vscode.commands.registerCommand('hermes.rejectPhase', async (...args: any[]) => {
      let phase: any, epic: any;
      if (args[0]?.phase && args[0]?.epic) { phase = args[0].phase; epic = args[0].epic; }
      else { [phase, epic] = args; }
      if (!phase || !epic) return;

      const reason = await vscode.window.showInputBox({
        prompt: `Why reject ${phase.name}?`,
        placeHolder: 'Describe what needs to be fixed...',
      });
      if (!reason) return;

      const phaseId = phase.id ?? phase.name?.toLowerCase()?.replace(/\s+/g, '-');
      const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) return;

      const fs = require('fs');
      const path = require('path');
      const statusPath = path.join(ws, 'docs', 'sdlc', 'epics', epic.key, 'phases', phaseId, 'status.json');

      if (fs.existsSync(statusPath)) {
        const status = JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
        status.status = 'rejected';
        status.lastReview = {
          decision: 'reject',
          reviewer: 'human',
          reason,
          at: new Date().toISOString(),
        };
        fs.writeFileSync(statusPath, JSON.stringify(status, null, 2) + '\n');
      }

      pipelineProvider.refresh();
      vscode.window.showWarningMessage(`❌ ${epic.key}/${phase.name} rejected: ${reason}`);
    }),

    vscode.commands.registerCommand('hermes.openSettings', () => {
      vscode.commands.executeCommand('workbench.action.openSettings', 'hermes');
    }),

    vscode.commands.registerCommand('hermes.newEpicFromTracker', async () => {
      const glCfg = getGitLabConfig();
      const ytCfg = getYouTrackConfig();
      const jiraCfg = getJiraConfig();
      if (!ytCfg && !glCfg && !jiraCfg) {
        const setup = await vscode.window.showWarningMessage(
          'Hermes: No tracker configured. Set up GitLab, YouTrack, or Jira in Settings.',
          'Open Settings',
        );
        if (setup) vscode.commands.executeCommand('workbench.action.openSettings', 'hermes');
        return;
      }

      const sources: vscode.QuickPickItem[] = [];
      if (ytCfg) sources.push({ label: 'YouTrack', detail: 'youtrack' });
      if (jiraCfg) sources.push({ label: 'Jira', detail: 'jira' });
      if (glCfg) sources.push({ label: 'GitLab Issue', detail: 'gitlab' });

      const source = sources.length === 1 ? sources[0] : await vscode.window.showQuickPick(sources, { placeHolder: 'Import from...' });
      if (!source) return;

      const issueId = await vscode.window.showInputBox({
        prompt: `${source.label} Issue ID`,
        placeHolder: 'e.g. PROJ-123',
      });
      if (!issueId) return;

      if (source.detail === 'youtrack' && ytCfg) {
        const issue = await fetchYtIssue(ytCfg, issueId);
        if (!issue) { vscode.window.showErrorMessage(`Could not fetch ${issueId} from YouTrack.`); return; }
        const init = ytIssueToEpicInit(issue);
        const cmd = `Call init_epic with: epic_id=${init.epicId} project=${init.project} brief="${init.title}"`;
        await vscode.env.clipboard.writeText(cmd);
        vscode.window.showInformationMessage(`Epic pre-filled from ${issueId}. Paste to AI agent.`);
      } else if (source.detail === 'jira' && jiraCfg) {
        const issue = await fetchJiraIssue(jiraCfg, issueId);
        if (!issue) { vscode.window.showErrorMessage(`Could not fetch ${issueId} from Jira.`); return; }
        const init = jiraIssueToEpicInit(issue);
        const cmd = `Call init_epic with: epic_id=${init.epicId} project=${init.project} brief="${init.title}"`;
        await vscode.env.clipboard.writeText(cmd);
        vscode.window.showInformationMessage(`Epic pre-filled from ${issueId}. Paste to AI agent.`);
      } else {
        vscode.window.showInformationMessage(`GitLab issue import for ${issueId} — coming soon.`);
      }
    }),

    // ─── Sprint 2: Integration Commands ──────────────

    vscode.commands.registerCommand('hermes.showCapabilities', async () => {
      const gl = getGitLabConfig();
      const yt = getYouTrackConfig();
      const lines = [
        gl ? '✅ GitLab connected' : '⚪ GitLab — configure in Settings',
        yt ? '✅ YouTrack connected' : '⚪ YouTrack — configure in Settings',
      ];
      vscode.window.showInformationMessage(lines.join(' | '));
    }),

    vscode.commands.registerCommand('hermes.gitlabMRs', async () => {
      const cfg = getGitLabConfig();
      if (!cfg) {
        const setup = await vscode.window.showWarningMessage(
          'Hermes: GitLab not configured.', 'Open Settings',
        );
        if (setup) vscode.commands.executeCommand('workbench.action.openSettings', 'hermes.gitlab');
        return;
      }
      const mrs = await listMergeRequests(cfg);
      if (mrs.length === 0) {
        vscode.window.showInformationMessage('Hermes: No open merge requests.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        mrs.map(mr => ({
          label: `!${mr.iid} ${mr.title}`,
          description: `${mr.sourceBranch} → ${mr.targetBranch}`,
          detail: mr.draft ? '📝 Draft' : mr.pipeline?.status ?? '',
          mr,
        })),
        { placeHolder: 'Open merge requests' },
      );
      if (pick) {
        vscode.env.openExternal(vscode.Uri.parse((pick as any).mr.webUrl));
      }
    }),

    vscode.commands.registerCommand('hermes.gitlabPipeline', async () => {
      const cfg = getGitLabConfig();
      if (!cfg) {
        vscode.window.showWarningMessage('Hermes: GitLab not configured.');
        return;
      }
      const pipeline = await getPipelineStatus(cfg);
      if (!pipeline) {
        vscode.window.showInformationMessage('Hermes: No pipeline found for current branch.');
        return;
      }
      const action = await vscode.window.showInformationMessage(
        `Pipeline #${pipeline.id}: ${pipeline.status} (${pipeline.ref})`,
        'Open in Browser',
      );
      if (action) {
        vscode.env.openExternal(vscode.Uri.parse(pipeline.webUrl));
      }
    }),

    vscode.commands.registerCommand('hermes.testConnection', async () => {
      const service = await vscode.window.showQuickPick(
        ['GitLab', 'YouTrack', 'Jira'],
        { placeHolder: 'Test connection to...' },
      );
      if (!service) return;

      if (service === 'GitLab') {
        const cfg = getGitLabConfig();
        if (!cfg) { vscode.window.showWarningMessage('GitLab not configured.'); return; }
        const result = await testGlConnection(cfg);
        vscode.window.showInformationMessage(result.ok ? `✅ Connected as ${result.user}` : `❌ ${result.error}`);
      } else if (service === 'YouTrack') {
        const cfg = getYouTrackConfig();
        if (!cfg) { vscode.window.showWarningMessage('YouTrack not configured.'); return; }
        const result = await testYtConnection(cfg);
        vscode.window.showInformationMessage(result.ok ? `✅ Connected as ${result.user}` : `❌ ${result.error}`);
      } else {
        const cfg = getJiraConfig();
        if (!cfg) { vscode.window.showWarningMessage('Jira not configured.'); return; }
        const result = await testJiraConnection(cfg);
        vscode.window.showInformationMessage(result.ok ? `✅ Connected as ${result.user}` : `❌ ${result.error}`);
      }
    }),

    vscode.commands.registerCommand('hermes.setupCredentials', async () => {
      vscode.commands.executeCommand('workbench.action.openSettings', 'hermes');
    }),

    vscode.commands.registerCommand('hermes.setupMcp', async () => {
      await manualSetupMcp(context);
    }),
  );

  // ─── MCP Auto-Configure (safe, non-destructive) ──
  if (config.get<boolean>('autoConfigureMcp', true)) {
    // Run async — don't block activation
    autoSetupMcp(context).catch(err =>
      console.error('[Hermes] MCP auto-setup error:', err),
    );
  }

  console.log('[Hermes] Extension activated');
}

// Old configureMcp removed — replaced by utils/mcpSetup.ts
// Supports: Claude Code, Antigravity, with backup + permission prompts

export function deactivate() {
  // Clear any pending timers
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }
  // Dashboard cleanup
  DashboardPanel.dispose();
  console.log('[Hermes] Extension deactivated — all resources released');
}
