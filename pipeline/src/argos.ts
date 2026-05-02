// ─────────────────────────────────────────────────────
// Argos — Spec Drift Detector
// Compares PRD acceptance criteria against implementation.
// ─────────────────────────────────────────────────────

export interface DriftReport {
  driftScore: number;
  items: DriftItem[];
  summary: string;
  analyzedAt: string;
}

export interface DriftItem {
  type: 'missing' | 'partial' | 'extra' | 'stale';
  severity: 'low' | 'medium' | 'high';
  source: string;
  description: string;
  suggestion?: string;
}

interface AC { id: string; text: string; }

export function detectDrift(input: {
  prd: string; techDesign?: string; implementation?: string; testPlan?: string;
}): DriftReport {
  const items: DriftItem[] = [];
  const criteria = extractAC(input.prd);

  for (const ac of criteria) {
    const kw = extractKeywords(ac.text);
    const inDesign = input.techDesign ? kwMatch(kw, input.techDesign) : false;
    const inCode = input.implementation ? kwMatch(kw, input.implementation) : false;
    const inTests = input.testPlan ? kwMatch(kw, input.testPlan) : false;

    if (!inDesign && !inCode && !inTests) {
      items.push({ type: 'missing', severity: 'high', source: ac.id, description: `Not addressed: "${ac.text}"` });
    } else if (!inTests) {
      items.push({ type: 'partial', severity: 'medium', source: ac.id, description: `No test: "${ac.text}"` });
    } else if (!inCode) {
      items.push({ type: 'partial', severity: 'medium', source: ac.id, description: `No impl: "${ac.text}"` });
    }
  }

  // Check placeholders
  for (const [label, text] of Object.entries({ PRD: input.prd, 'Tech Design': input.techDesign ?? '' })) {
    const ph = text.match(/\{\{\s*\w+\s*\}\}|\[TODO\]|TBD|FIXME/gi);
    if (ph) items.push({ type: 'stale', severity: 'medium', source: label, description: `Placeholders: ${ph.slice(0, 3).join(', ')}` });
  }

  const max = criteria.length * 10;
  const pts = items.reduce((s, i) => s + (i.severity === 'high' ? 10 : i.severity === 'medium' ? 5 : 2), 0);
  const score = max > 0 ? Math.min(100, Math.round((pts / max) * 100)) : 0;
  const high = items.filter(i => i.severity === 'high').length;

  return {
    driftScore: score,
    items,
    summary: items.length === 0
      ? `✅ No drift. All ${criteria.length} criteria covered.`
      : `${score > 60 ? '🔴' : score > 30 ? '🟡' : '🟢'} Drift: ${score}/100 | ${items.length} issues (${high} high)`,
    analyzedAt: new Date().toISOString(),
  };
}

function extractAC(prd: string): AC[] {
  const result: AC[] = [];
  let i = 0;
  for (const line of prd.split('\n')) {
    const t = line.trim();
    const m = t.match(/^[-*]\s+(?:AC\s*[:.])\s*(.+)/i) || t.match(/^[-*]\s+\[[ x]\]\s+(.+)/i);
    if (m) result.push({ id: `AC-${String(++i).padStart(3, '0')}`, text: m[1].trim() });
  }
  return result;
}

const STOP = new Set(['the','a','an','is','are','was','were','be','have','has','do','does','will','would','could','should','may','that','this','and','but','or','not','for','to','from','with','in','on','at','by','of','as','if','when','then']);

function extractKeywords(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9_-]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));
}

function kwMatch(kw: string[], text: string): boolean {
  const lower = text.toLowerCase();
  const hits = kw.filter(k => lower.includes(k)).length;
  return kw.length > 0 && hits / kw.length >= 0.4;
}
