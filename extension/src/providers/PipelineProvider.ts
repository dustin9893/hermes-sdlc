// ─────────────────────────────────────────────────────
// Pipeline Provider — Sidebar Tree View
// ─────────────────────────────────────────────────────

import * as vscode from 'vscode';
import * as path from 'path';
import { EpicScanner, type ScannedEpic, type ScannedPhase } from './EpicScanner';
import type { PhaseStatus } from '@hermes-sdlc/shared';

type TreeNode = EpicNode | PhaseNode | InfoNode;

export class PipelineProvider implements vscode.TreeDataProvider<TreeNode> {
  private _onDidChange = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private epics: ScannedEpic[] = [];

  constructor(private scanner: EpicScanner) {
    this.refresh();
  }

  refresh(): void {
    this.epics = this.scanner.scanAll();
    this._onDidChange.fire(undefined);
    vscode.commands.executeCommand('setContext', 'hermes.empty', this.epics.length === 0);
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    return node;
  }

  getChildren(node?: TreeNode): TreeNode[] {
    if (!node) {
      return this.epics.map(e => new EpicNode(e));
    }
    if (node instanceof EpicNode) {
      return node.epic.phases.map((p, i) =>
        new PhaseNode(p, node.epic, i === node.epic.currentPhase)
      );
    }
    if (node instanceof PhaseNode) {
      const items: InfoNode[] = [];
      items.push(new InfoNode('Input', node.phase.input, 'arrow-right'));
      items.push(new InfoNode('Output', node.phase.output, 'package'));
      if (node.phase.artifactPath) {
        items.push(new InfoNode('Artifact', node.phase.artifact ?? '', 'file', node.phase.artifactPath));
      }
      return items;
    }
    return [];
  }
}

// ─── Epic Node ───────────────────────────────────────

class EpicNode extends vscode.TreeItem {
  constructor(public readonly epic: ScannedEpic) {
    super(epic.key, vscode.TreeItemCollapsibleState.Collapsed);

    const currentName = epic.currentPhase < epic.phases.length
      ? epic.phases[epic.currentPhase].name
      : 'Complete';

    const badge = epic.hasFailure ? ' ⛔' : epic.hasAwaitingReview ? ' 🔔' : '';
    const tracker = epic.trackers?.youtrack ? ` [${epic.trackers.youtrack}]` : '';

    this.description = `${epic.progress}% — ${currentName}${badge}${tracker}`;
    this.tooltip = this.buildTooltip();
    this.iconPath = this.resolveIcon();
    this.contextValue = 'epic';

    // Click → open epic doc
    const epicDoc = path.join(epic.folderPath, `${epic.key}.md`);
    this.command = {
      command: 'vscode.open',
      title: 'Open Epic',
      arguments: [vscode.Uri.file(epicDoc)],
    };
  }

  private buildTooltip(): vscode.MarkdownString {
    const lines = [
      `## ${this.epic.key} — ${this.epic.title}`,
      `**Progress**: ${this.epic.progress}%`,
      '',
    ];
    for (const p of this.epic.phases) {
      lines.push(`${statusIcon(p.status)} **${p.name}** — ${p.agentEmoji} ${p.agent}`);
    }
    if (this.epic.hasAwaitingReview) {
      lines.push('', '🔔 Awaiting human review');
    }
    if (this.epic.hasFailure) {
      lines.push('', '⛔ Auto-reviewer exhausted — needs manual intervention');
    }
    return new vscode.MarkdownString(lines.join('\n'));
  }

  private resolveIcon(): vscode.ThemeIcon {
    if (this.epic.hasFailure) return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    if (this.epic.hasAwaitingReview) return new vscode.ThemeIcon('bell-dot', new vscode.ThemeColor('charts.orange'));
    if (this.epic.progress === 100) return new vscode.ThemeIcon('check-all', new vscode.ThemeColor('testing.iconPassed'));
    if (this.epic.progress > 0) return new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.yellow'));
    return new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('descriptionForeground'));
  }
}

// ─── Phase Node ──────────────────────────────────────

class PhaseNode extends vscode.TreeItem {
  constructor(
    public readonly phase: ScannedPhase,
    public readonly epic: ScannedEpic,
    isNext: boolean,
  ) {
    super(phase.name, vscode.TreeItemCollapsibleState.Collapsed);

    const revLabel = phase.revision && phase.revision > 1 ? ` · rev ${phase.revision}` : '';
    this.description = `${phase.agentEmoji} ${phase.agent}${revLabel}`;
    this.tooltip = this.buildTooltip();
    this.iconPath = this.resolveIcon();
    this.contextValue = resolveContextValue(phase, isNext);

    this.command = this.resolvePrimaryCommand(isNext);
  }

  private buildTooltip(): vscode.MarkdownString {
    const lines = [
      `**${this.phase.name}** — ${this.phase.agent}`,
      `**Status**: ${this.phase.status}${this.phase.revision ? ` (rev ${this.phase.revision})` : ''}`,
    ];
    if (this.phase.startedAt) lines.push(`**Started**: ${this.phase.startedAt}`);
    if (this.phase.completedAt) lines.push(`**Completed**: ${this.phase.completedAt}`);
    if (this.phase.lastReview) {
      lines.push('', `**Last review**: ${this.phase.lastReview.decision} by ${this.phase.lastReview.reviewer}`);
      if (this.phase.lastReview.reason) lines.push(`**Reason**: ${this.phase.lastReview.reason}`);
    }
    return new vscode.MarkdownString(lines.join('\n'));
  }

  private resolveIcon(): vscode.ThemeIcon {
    const iconMap: Record<string, [string, string]> = {
      'passed':                ['pass-filled', 'testing.iconPassed'],
      'in_progress':           ['sync~spin', 'charts.yellow'],
      'in_review':             ['eye', 'charts.blue'],
      'awaiting_human_review': ['bell-dot', 'charts.orange'],
      'rejected':              ['error', 'testing.iconFailed'],
      'stale':                 ['warning', 'charts.yellow'],
      'failed_needs_human':    ['error', 'testing.iconErrored'],
    };
    const [icon, color] = iconMap[this.phase.status] ?? ['circle-outline', 'descriptionForeground'];
    return new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
  }

  private resolvePrimaryCommand(isNext: boolean): vscode.Command {
    const ctx = resolveContextValue(this.phase, isNext);
    switch (ctx) {
      case 'phase-review':
        return { command: 'hermes.reviewGate', title: 'Review', arguments: [this.phase, this.epic] };
      case 'phase-feedback':
        return { command: 'hermes.addFeedback', title: 'Feedback', arguments: [this.phase, this.epic] };
      case 'phase-run':
      case 'phase-rerun':
        return { command: 'hermes.runPhase', title: 'Run', arguments: [this.phase, this.epic] };
      default:
        return { command: 'hermes.openArtifact', title: 'View', arguments: [this.phase.artifactPath] };
    }
  }
}

// ─── Info Node ───────────────────────────────────────

class InfoNode extends vscode.TreeItem {
  constructor(label: string, value: string, icon: string, filePath?: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = value;
    this.iconPath = new vscode.ThemeIcon(icon);
    if (filePath) {
      this.command = { command: 'hermes.openArtifact', title: 'Open', arguments: [filePath] };
    }
  }
}

// ─── Helpers ─────────────────────────────────────────

function statusIcon(status: PhaseStatus | string): string {
  const map: Record<string, string> = {
    'passed': '✅', 'in_progress': '⏳', 'in_review': '🔍',
    'awaiting_human_review': '🔔', 'rejected': '❌', 'stale': '⚠️',
    'failed_needs_human': '🔴', 'pending': '○',
  };
  return map[status] ?? '○';
}

function resolveContextValue(phase: ScannedPhase, isNext: boolean): string {
  if (phase.status === 'awaiting_human_review' || phase.status === 'in_review') return 'phase-review';
  if (phase.status === 'rejected' || phase.status === 'failed_needs_human') return 'phase-feedback';
  if (phase.status === 'passed' || phase.status === 'in_progress') return 'phase-rerun';
  if (phase.status === 'stale' || (phase.status === 'pending' && isNext)) return 'phase-run';
  return 'phase';
}
