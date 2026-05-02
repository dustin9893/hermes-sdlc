// ─────────────────────────────────────────────────────
// Dashboard Panel — Glassmorphism Webview
// ─────────────────────────────────────────────────────

import * as vscode from 'vscode';
import * as path from 'path';
import { EpicScanner, type ScannedEpic, type ScannedPhase } from '../providers/EpicScanner';
import type { PhaseStatus } from '@hermes-sdlc/shared';

export class DashboardPanel {
  public static current: DashboardPanel | undefined;
  private static readonly viewType = 'hermes.dashboard';

  private panel: vscode.WebviewPanel;
  private scanner: EpicScanner;
  private disposables: vscode.Disposable[] = [];

  static createOrShow(context: vscode.ExtensionContext, scanner: EpicScanner): void {
    if (DashboardPanel.current) {
      DashboardPanel.current.panel.reveal(vscode.ViewColumn.One);
      DashboardPanel.current.update();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      DashboardPanel.viewType,
      '⚡ Hermes Dashboard',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        // IMPORTANT: retainContextWhenHidden = false (default)
        // Setting it to true keeps the entire webview DOM in memory even when tab is hidden.
        // This causes memory to grow linearly with usage.
        // Instead, we re-render on reveal.
        localResourceRoots: [
          vscode.Uri.file(path.join(context.extensionPath, 'src', 'webviews')),
        ],
      },
    );
    DashboardPanel.current = new DashboardPanel(panel, scanner, context);
  }

  /** Clean up when extension deactivates */
  static dispose(): void {
    if (DashboardPanel.current) {
      DashboardPanel.current.panel.dispose();
      // onDidDispose handler will clean up the rest
    }
  }

  private constructor(
    panel: vscode.WebviewPanel,
    scanner: EpicScanner,
    context: vscode.ExtensionContext,
  ) {
    this.panel = panel;
    this.scanner = scanner;
    this.update();

    this.panel.onDidDispose(() => {
      DashboardPanel.current = undefined;
      this.disposables.forEach(d => d.dispose());
      this.disposables.length = 0; // Release references
    });

    // Re-render when panel becomes visible again (since we don't retain context)
    this.panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) {
        this.update();
      }
    }, undefined, this.disposables);

    // Handle messages from webview
    this.panel.webview.onDidReceiveMessage((msg) => {
      switch (msg.type) {
        case 'advance':
          vscode.commands.executeCommand('hermes.advanceEpic', msg.epicKey);
          break;
        case 'openArtifact':
          vscode.commands.executeCommand('hermes.openArtifact', msg.path);
          break;
        case 'refresh':
          this.update();
          break;
      }
    }, undefined, this.disposables);
  }

  update(): void {
    const epics = this.scanner.scanAll();
    this.panel.webview.html = this.render(epics);
  }

  private render(epics: ScannedEpic[]): string {
    const summary = this.computeSummary(epics);
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Hermes Dashboard</title>
  <style>${this.css()}</style>
</head>
<body>
  <!-- ─── Header ─── -->
  <header class="header">
    <div class="brand">
      <span class="brand-icon">⚡</span>
      <h1>HERMES <span class="brand-thin">SDLC</span></h1>
    </div>
    <div class="controls">
      <input type="text" id="search" placeholder="Search epics..." class="search" />
      <select id="filter" class="filter">
        <option value="all">All</option>
        <option value="active">Active</option>
        <option value="review">Needs Review</option>
        <option value="failed">Failed</option>
        <option value="done">Done</option>
      </select>
      <button onclick="refresh()" class="btn-icon" title="Refresh">↻</button>
    </div>
  </header>

  <!-- ─── Summary Cards ─── -->
  <section class="summary">
    <div class="stat-card">
      <span class="stat-value">${summary.total}</span>
      <span class="stat-label">Total Epics</span>
    </div>
    <div class="stat-card stat-active">
      <span class="stat-value">${summary.active}</span>
      <span class="stat-label">In Progress</span>
    </div>
    <div class="stat-card stat-review">
      <span class="stat-value">${summary.review}</span>
      <span class="stat-label">Needs Review</span>
    </div>
    <div class="stat-card stat-done">
      <span class="stat-value">${summary.done}</span>
      <span class="stat-label">Completed</span>
    </div>
  </section>

  <!-- ─── Epic Grid ─── -->
  <section class="grid" id="epicGrid">
    ${epics.map(e => this.renderCard(e)).join('\n')}
    ${epics.length === 0 ? '<div class="empty">No epics found.<br/>Create one with <code>/init-epic</code></div>' : ''}
  </section>

  <script>${this.js()}</script>
</body>
</html>`;
  }

  private renderCard(epic: ScannedEpic): string {
    const badge = epic.hasFailure ? 'badge-fail' : epic.hasAwaitingReview ? 'badge-review' : epic.progress === 100 ? 'badge-done' : 'badge-active';
    const progressColor = epic.progress === 100 ? 'var(--hm-success)' : epic.hasFailure ? 'var(--hm-danger)' : 'var(--hm-electric)';
    const tracker = epic.trackers?.youtrack ? `<span class="tracker">${epic.trackers.youtrack}</span>` : '';

    return /* html */ `
    <article class="epic-card ${badge}" data-key="${epic.key}" data-title="${this.esc(epic.title)}" data-status="${this.getFilterCategory(epic)}">
      <div class="card-header">
        <div class="card-title">
          <span class="epic-key">${epic.key}</span>
          ${tracker}
        </div>
        <div class="progress-ring">
          <svg width="42" height="42" viewBox="0 0 42 42">
            <circle cx="21" cy="21" r="18" fill="none" stroke="var(--hm-border)" stroke-width="3" />
            <circle cx="21" cy="21" r="18" fill="none" stroke="${progressColor}" stroke-width="3"
              stroke-dasharray="${(epic.progress / 100) * 113} 113"
              stroke-linecap="round" transform="rotate(-90 21 21)" class="progress-arc" />
          </svg>
          <span class="progress-text">${epic.progress}%</span>
        </div>
      </div>
      <p class="card-desc">${this.esc(epic.title)}</p>

      <!-- Phase Timeline -->
      <div class="timeline">
        ${epic.phases.map((p, i) => `
          <div class="tl-dot ${p.status}" title="${p.name}: ${p.status}">
            <div class="dot ${i === epic.currentPhase ? 'current' : ''}"></div>
            ${i < epic.phases.length - 1 ? '<div class="tl-line"></div>' : ''}
          </div>
        `).join('')}
      </div>
      <div class="timeline-labels">
        ${epic.phases.map(p => `<span class="tl-label" title="${p.name}">${p.name.substring(0, 2).toUpperCase()}</span>`).join('')}
      </div>

      <!-- Actions -->
      <div class="card-actions">
        <button class="btn btn-primary" onclick="advance('${epic.key}')">▶ Advance</button>
        ${epic.phases[epic.currentPhase]?.artifactPath ? `<button class="btn btn-ghost" onclick="openArtifact('${this.esc(epic.phases[epic.currentPhase].artifactPath!)}')">📄 View</button>` : ''}
      </div>
    </article>`;
  }

  private computeSummary(epics: ScannedEpic[]) {
    return {
      total: epics.length,
      active: epics.filter(e => e.progress > 0 && e.progress < 100 && !e.hasAwaitingReview).length,
      review: epics.filter(e => e.hasAwaitingReview || e.hasFailure).length,
      done: epics.filter(e => e.progress === 100).length,
    };
  }

  private getFilterCategory(epic: ScannedEpic): string {
    if (epic.progress === 100) return 'done';
    if (epic.hasFailure) return 'failed';
    if (epic.hasAwaitingReview) return 'review';
    if (epic.progress > 0) return 'active';
    return 'all';
  }

  private esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // ─── Styles ────────────────────────────────────────

  private css(): string {
    return /* css */ `
      /* ─── Design Tokens ─── */
      :root {
        --hm-bg:           #0a0c12;
        --hm-bg-card:      #0f1218;
        --hm-glass:        rgba(255,255,255,0.035);
        --hm-glass-hover:  rgba(255,255,255,0.06);
        --hm-gold:         #f5c842;
        --hm-electric:     #6c63ff;
        --hm-success:      #22d3a5;
        --hm-warn:         #f59e0b;
        --hm-danger:       #ef4444;
        --hm-info:         #38bdf8;
        --hm-muted:        #64748b;
        --hm-border:       rgba(255,255,255,0.07);
        --hm-border-glow:  rgba(108,99,255,0.3);
        --hm-text:         #e2e8f0;
        --hm-text-dim:     #94a3b8;
        --hm-radius:       14px;
        --hm-radius-sm:    8px;
        --hm-blur:         16px;
        --hm-ease:         cubic-bezier(0.4, 0, 0.2, 1);
      }

      * { margin: 0; padding: 0; box-sizing: border-box; }
      body {
        font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        background: var(--hm-bg);
        color: var(--hm-text);
        padding: 24px;
        min-height: 100vh;
      }

      /* ─── Header ─── */
      .header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 28px;
        flex-wrap: wrap;
        gap: 12px;
      }
      .brand { display: flex; align-items: center; gap: 10px; }
      .brand-icon { font-size: 28px; }
      .brand h1 {
        font-size: 22px;
        font-weight: 700;
        letter-spacing: 2px;
        background: linear-gradient(135deg, var(--hm-gold), var(--hm-electric));
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
      }
      .brand-thin { font-weight: 300; opacity: 0.7; }
      .controls { display: flex; gap: 8px; align-items: center; }

      .search, .filter {
        background: var(--hm-glass);
        border: 1px solid var(--hm-border);
        border-radius: var(--hm-radius-sm);
        padding: 8px 14px;
        color: var(--hm-text);
        font-size: 13px;
        outline: none;
        backdrop-filter: blur(var(--hm-blur));
        transition: border-color 0.2s var(--hm-ease);
      }
      .search { width: 220px; }
      .search:focus, .filter:focus { border-color: var(--hm-electric); }
      .filter { cursor: pointer; }
      .filter option { background: var(--hm-bg-card); }
      .btn-icon {
        background: var(--hm-glass);
        border: 1px solid var(--hm-border);
        border-radius: var(--hm-radius-sm);
        color: var(--hm-text);
        width: 36px; height: 36px;
        display: grid; place-items: center;
        cursor: pointer;
        font-size: 16px;
        transition: all 0.2s var(--hm-ease);
      }
      .btn-icon:hover { border-color: var(--hm-electric); background: var(--hm-glass-hover); }

      /* ─── Summary ─── */
      .summary {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
        gap: 14px;
        margin-bottom: 28px;
      }
      .stat-card {
        background: var(--hm-glass);
        backdrop-filter: blur(var(--hm-blur));
        border: 1px solid var(--hm-border);
        border-radius: var(--hm-radius);
        padding: 18px 16px;
        text-align: center;
        transition: transform 0.2s var(--hm-ease), box-shadow 0.2s var(--hm-ease);
      }
      .stat-card:hover { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(0,0,0,0.3); }
      .stat-value { display: block; font-size: 32px; font-weight: 700; }
      .stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: var(--hm-text-dim); }
      .stat-active .stat-value { color: var(--hm-electric); }
      .stat-review .stat-value { color: var(--hm-warn); }
      .stat-done .stat-value { color: var(--hm-success); }

      /* ─── Epic Grid ─── */
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
        gap: 16px;
      }

      .epic-card {
        background: var(--hm-glass);
        backdrop-filter: blur(var(--hm-blur));
        border: 1px solid var(--hm-border);
        border-radius: var(--hm-radius);
        padding: 20px;
        transition: all 0.25s var(--hm-ease);
        position: relative;
        overflow: hidden;
      }
      .epic-card::before {
        content: '';
        position: absolute;
        top: 0; left: 0; right: 0;
        height: 3px;
        background: var(--hm-electric);
        opacity: 0;
        transition: opacity 0.3s;
      }
      .epic-card:hover {
        transform: translateY(-3px);
        border-color: var(--hm-border-glow);
        box-shadow: 0 8px 32px rgba(0,0,0,0.4), 0 0 24px rgba(108,99,255,0.08);
      }
      .epic-card:hover::before { opacity: 1; }

      .badge-review { border-left: 3px solid var(--hm-warn); }
      .badge-fail { border-left: 3px solid var(--hm-danger); }
      .badge-done { border-left: 3px solid var(--hm-success); }
      .badge-active { border-left: 3px solid var(--hm-electric); }

      .card-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 10px; }
      .card-title { display: flex; flex-direction: column; gap: 4px; }
      .epic-key { font-weight: 700; font-size: 15px; color: var(--hm-gold); letter-spacing: 0.5px; }
      .tracker { font-size: 11px; color: var(--hm-info); }
      .card-desc { font-size: 13px; color: var(--hm-text-dim); margin-bottom: 14px; line-height: 1.4; }

      /* Progress Ring */
      .progress-ring { position: relative; width: 42px; height: 42px; flex-shrink: 0; }
      .progress-arc { transition: stroke-dasharray 0.6s var(--hm-ease); }
      .progress-text {
        position: absolute; top: 50%; left: 50%;
        transform: translate(-50%, -50%);
        font-size: 10px; font-weight: 700; color: var(--hm-text-dim);
      }

      /* Timeline */
      .timeline {
        display: flex;
        align-items: center;
        margin-bottom: 4px;
        padding: 0 2px;
      }
      .tl-dot {
        display: flex;
        align-items: center;
        flex: 1;
      }
      .dot {
        width: 10px; height: 10px;
        border-radius: 50%;
        background: var(--hm-muted);
        flex-shrink: 0;
        transition: all 0.3s var(--hm-ease);
      }
      .dot.current { width: 13px; height: 13px; box-shadow: 0 0 8px var(--hm-electric); }
      .tl-line { flex: 1; height: 2px; background: var(--hm-border); margin: 0 2px; }

      .passed .dot { background: var(--hm-success); }
      .in_progress .dot { background: var(--hm-electric); animation: pulse 1.5s infinite; }
      .in_review .dot { background: var(--hm-info); }
      .awaiting_human_review .dot { background: var(--hm-warn); animation: pulse 1.5s infinite; }
      .rejected .dot { background: var(--hm-danger); }
      .stale .dot { background: var(--hm-warn); opacity: 0.6; }
      .failed_needs_human .dot { background: var(--hm-danger); animation: pulse 1s infinite; }

      @keyframes pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.6; transform: scale(0.85); }
      }

      .timeline-labels {
        display: flex;
        padding: 0 2px;
        margin-bottom: 14px;
      }
      .tl-label {
        flex: 1;
        font-size: 9px;
        color: var(--hm-muted);
        text-align: left;
        letter-spacing: 0.5px;
      }

      /* Actions */
      .card-actions { display: flex; gap: 8px; }
      .btn {
        padding: 7px 14px;
        border-radius: var(--hm-radius-sm);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        border: none;
        transition: all 0.2s var(--hm-ease);
      }
      .btn-primary {
        background: linear-gradient(135deg, var(--hm-electric), #8b5cf6);
        color: white;
      }
      .btn-primary:hover { filter: brightness(1.15); transform: translateY(-1px); }
      .btn-ghost {
        background: transparent;
        border: 1px solid var(--hm-border);
        color: var(--hm-text-dim);
      }
      .btn-ghost:hover { border-color: var(--hm-text-dim); color: var(--hm-text); }

      .empty {
        grid-column: 1 / -1;
        text-align: center;
        padding: 60px 20px;
        color: var(--hm-muted);
        font-size: 14px;
        line-height: 2;
      }
      .empty code {
        background: var(--hm-glass);
        padding: 3px 8px;
        border-radius: 4px;
        font-family: 'JetBrains Mono', monospace;
      }
    `;
  }

  // ─── Client JS ─────────────────────────────────────

  private js(): string {
    return /* js */ `
      const vscode = acquireVsCodeApi();

      function advance(key) {
        vscode.postMessage({ type: 'advance', epicKey: key });
      }
      function openArtifact(p) {
        vscode.postMessage({ type: 'openArtifact', path: p });
      }
      function refresh() {
        vscode.postMessage({ type: 'refresh' });
      }

      // ─── Search + Filter ───
      const search = document.getElementById('search');
      const filter = document.getElementById('filter');
      const grid = document.getElementById('epicGrid');

      function applyFilters() {
        const q = search.value.toLowerCase();
        const f = filter.value;
        const cards = grid.querySelectorAll('.epic-card');

        cards.forEach(card => {
          const key = card.dataset.key.toLowerCase();
          const title = card.dataset.title.toLowerCase();
          const status = card.dataset.status;

          const matchSearch = !q || key.includes(q) || title.includes(q);
          const matchFilter = f === 'all' || status === f;

          card.style.display = matchSearch && matchFilter ? '' : 'none';
        });
      }

      search.addEventListener('input', applyFilters);
      filter.addEventListener('change', applyFilters);
    `;
  }
}
