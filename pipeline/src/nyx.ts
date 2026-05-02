// ─────────────────────────────────────────────────────
// Nyx — Shadow Review Engine
// Named after the Greek goddess of night — works in the shadows.
// Performs automated pre-review checks before human review.
// ─────────────────────────────────────────────────────

export interface ShadowReviewResult {
  score: number;           // 0–100 confidence score
  verdict: 'likely_pass' | 'needs_attention' | 'likely_fail';
  checks: ShadowCheck[];
  summary: string;
  reviewedAt: string;
}

export interface ShadowCheck {
  name: string;
  passed: boolean;
  severity: 'info' | 'warning' | 'error';
  message: string;
}

/**
 * Run shadow review on implementation artifacts.
 * This pre-screens before human review to catch obvious issues.
 */
export function shadowReview(input: {
  phase: string;
  artifact: string;       // The main artifact content (e.g. TECH-DESIGN.md)
  prd?: string;           // PRD for reference
  diff?: string;          // Git diff if available
  checklist?: string[];   // Expected checklist items
}): ShadowReviewResult {
  const checks: ShadowCheck[] = [];

  // 1. Completeness check — artifact has substance
  const wordCount = input.artifact.split(/\s+/).length;
  checks.push({
    name: 'Content Substance',
    passed: wordCount > 100,
    severity: wordCount > 100 ? 'info' : 'error',
    message: wordCount > 100 ? `${wordCount} words — sufficient content` : `Only ${wordCount} words — artifact may be incomplete`,
  });

  // 2. No placeholder markers
  const placeholders = input.artifact.match(/\{\{\s*\w+\s*\}\}|\[TODO\]|\[TBD\]|FIXME|XXX/gi) ?? [];
  checks.push({
    name: 'No Placeholders',
    passed: placeholders.length === 0,
    severity: placeholders.length === 0 ? 'info' : 'warning',
    message: placeholders.length === 0
      ? 'No unresolved placeholders'
      : `Found ${placeholders.length} placeholder(s): ${placeholders.slice(0, 3).join(', ')}`,
  });

  // 3. Structure check — has headers
  const headers = input.artifact.match(/^#{1,3}\s+.+$/gm) ?? [];
  checks.push({
    name: 'Document Structure',
    passed: headers.length >= 2,
    severity: headers.length >= 2 ? 'info' : 'warning',
    message: `${headers.length} section header(s) found`,
  });

  // 4. Phase-specific checks
  const phaseChecks = runPhaseChecks(input.phase, input.artifact, input.prd);
  checks.push(...phaseChecks);

  // 5. Checklist coverage
  if (input.checklist && input.checklist.length > 0) {
    const covered = input.checklist.filter(item => {
      const kw = item.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      const text = input.artifact.toLowerCase();
      return kw.some(k => text.includes(k));
    });
    checks.push({
      name: 'Checklist Coverage',
      passed: covered.length >= input.checklist.length * 0.7,
      severity: covered.length >= input.checklist.length * 0.7 ? 'info' : 'warning',
      message: `${covered.length}/${input.checklist.length} checklist items addressed`,
    });
  }

  // Calculate score
  const total = checks.length;
  const passed = checks.filter(c => c.passed).length;
  const errorCount = checks.filter(c => !c.passed && c.severity === 'error').length;
  const score = Math.round((passed / total) * 100);

  const verdict: ShadowReviewResult['verdict'] =
    errorCount > 0 ? 'likely_fail' : score >= 80 ? 'likely_pass' : 'needs_attention';

  return {
    score,
    verdict,
    checks,
    summary: `${verdict === 'likely_pass' ? '🟢' : verdict === 'needs_attention' ? '🟡' : '🔴'} Score: ${score}/100 | ${passed}/${total} checks passed`,
    reviewedAt: new Date().toISOString(),
  };
}

// ─── Phase-Specific Checks ───────────────────────────

function runPhaseChecks(phase: string, artifact: string, prd?: string): ShadowCheck[] {
  const checks: ShadowCheck[] = [];
  const lower = artifact.toLowerCase();

  switch (phase) {
    case 'plan':
      checks.push(hasSection(artifact, 'User Stor', 'PRD should contain user stories'));
      checks.push(hasSection(artifact, 'Acceptance', 'PRD should define acceptance criteria'));
      checks.push(hasSection(artifact, 'Scope', 'PRD should define scope'));
      break;

    case 'design':
      checks.push(hasSection(artifact, 'Architecture', 'Design should include architecture'));
      checks.push(hasSection(artifact, 'API', 'Design should define API contracts'));
      checks.push(hasSection(artifact, 'Risk', 'Design should address risks'));
      break;

    case 'test-plan':
      checks.push(hasSection(artifact, 'Test Case', 'Should define test cases'));
      checks.push({
        name: 'Coverage Matrix',
        passed: lower.includes('coverage') || lower.includes('matrix') || lower.includes('tc-'),
        severity: 'warning',
        message: lower.includes('coverage') ? 'Coverage matrix found' : 'No coverage matrix detected',
      });
      break;

    case 'review':
      if (prd) {
        // Check if review references PRD criteria
        const acCount = (prd.match(/AC\s*[:.]/gi) ?? []).length;
        const refCount = (artifact.match(/AC[-\s]?\d+/gi) ?? []).length;
        checks.push({
          name: 'AC References',
          passed: refCount >= acCount * 0.5,
          severity: refCount >= acCount * 0.5 ? 'info' : 'warning',
          message: `${refCount} AC references found (PRD has ${acCount} criteria)`,
        });
      }
      break;
  }

  return checks;
}

function hasSection(content: string, keyword: string, description: string): ShadowCheck {
  const found = content.toLowerCase().includes(keyword.toLowerCase());
  return {
    name: description,
    passed: found,
    severity: found ? 'info' : 'warning',
    message: found ? `"${keyword}" section found` : `Missing "${keyword}" section`,
  };
}
