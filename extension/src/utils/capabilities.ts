// ─────────────────────────────────────────────────────
// Capability Detector — Graceful degrade
// Checks once at startup, caches results for session.
// ─────────────────────────────────────────────────────

import { isCliAvailable } from './cli';

export interface Capabilities {
  glab: boolean;
  ytc: boolean;
  glabVersion?: string;
  ytcVersion?: string;
}

let cachedCapabilities: Capabilities | undefined;

/**
 * Detect available CLI tools. Called once on activate, result cached.
 */
export async function detectCapabilities(): Promise<Capabilities> {
  if (cachedCapabilities) return cachedCapabilities;

  const [glab, ytc] = await Promise.all([
    isCliAvailable('glab'),
    isCliAvailable('ytc'),
  ]);

  cachedCapabilities = { glab, ytc };
  return cachedCapabilities;
}

/**
 * Get cached capabilities (must call detectCapabilities first).
 */
export function getCapabilities(): Capabilities {
  return cachedCapabilities ?? { glab: false, ytc: false };
}

/**
 * Format a user-friendly message about what's available.
 */
export function capabilitySummary(caps: Capabilities): string {
  const lines: string[] = [];
  lines.push(caps.glab ? '✅ GitLab (glab)' : '⚪ GitLab — install: brew install glab');
  lines.push(caps.ytc  ? '✅ YouTrack (ytc)' : '⚪ YouTrack — install: see ytc docs');
  return lines.join('\n');
}
