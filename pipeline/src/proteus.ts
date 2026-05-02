// ─────────────────────────────────────────────────────
// Proteus — Intelligent Token Optimizer
// Named after the Greek god of change and adaptation.
//
// Reduces context payload size sent to AI agents by:
// 1. BM25-inspired relevance scoring of code blocks
// 2. Structural pruning (keep signatures, drop bodies)
// 3. Priority-based budget allocation
//
// Memory-safe: operates on strings, no AST heap allocations.
// ─────────────────────────────────────────────────────

export interface TokenBudget {
  /** Max tokens to fit in (rough estimate: 1 token ≈ 4 chars) */
  maxTokens: number;
  /** Priority weights for different content types */
  weights?: Partial<ContentWeights>;
}

export interface ContentWeights {
  prd: number;          // Product requirements
  techDesign: number;   // Architecture docs
  testPlan: number;     // Test cases
  sourceCode: number;   // Implementation code
  diff: number;         // Git diffs
  feedback: number;     // Human feedback (always high priority)
}

export interface ProteusInput {
  /** Content blocks with labels */
  blocks: ContentBlock[];
  /** Token budget */
  budget: TokenBudget;
  /** Current phase — affects which content matters most */
  phase: string;
  /** Optional search query to boost relevance */
  query?: string;
}

export interface ContentBlock {
  label: string;
  content: string;
  type: 'prd' | 'tech-design' | 'test-plan' | 'source-code' | 'diff' | 'feedback' | 'config' | 'other';
  /** File path (for source code blocks) */
  filePath?: string;
}

export interface ProteusResult {
  /** Optimized content blocks (may be pruned/summarized) */
  blocks: ContentBlock[];
  /** Total estimated tokens used */
  estimatedTokens: number;
  /** Savings percentage */
  savings: number;
  /** Details of what was pruned */
  pruneLog: string[];
}

// ─── Default Weights per Phase ───────────────────────

const PHASE_WEIGHTS: Record<string, ContentWeights> = {
  'plan': { prd: 10, techDesign: 2, testPlan: 1, sourceCode: 1, diff: 1, feedback: 10 },
  'design': { prd: 8, techDesign: 5, testPlan: 2, sourceCode: 5, diff: 1, feedback: 10 },
  'test-plan': { prd: 8, techDesign: 6, testPlan: 3, sourceCode: 3, diff: 1, feedback: 10 },
  'implement': { prd: 4, techDesign: 8, testPlan: 6, sourceCode: 3, diff: 1, feedback: 10 },
  'review': { prd: 6, techDesign: 7, testPlan: 4, sourceCode: 5, diff: 10, feedback: 10 },
  'execute-test': { prd: 5, techDesign: 3, testPlan: 8, sourceCode: 7, diff: 2, feedback: 10 },
};

const DEFAULT_WEIGHTS: ContentWeights = {
  prd: 5, techDesign: 5, testPlan: 5, sourceCode: 5, diff: 5, feedback: 10,
};

// ─── Main Optimizer ──────────────────────────────────

export function optimize(input: ProteusInput): ProteusResult {
  const { blocks, budget, phase, query } = input;
  const maxChars = budget.maxTokens * 4; // rough: 1 token ≈ 4 chars
  const weights = { ...DEFAULT_WEIGHTS, ...(PHASE_WEIGHTS[phase] ?? {}), ...(budget.weights ?? {}) };

  const originalTokens = estimateTokens(blocks.map(b => b.content).join(''));
  const pruneLog: string[] = [];

  // Step 1: Score each block
  const scored = blocks.map(block => ({
    block,
    score: scoreBlock(block, weights, query),
    tokens: estimateTokens(block.content),
  }));

  // Step 2: Sort by score descending
  scored.sort((a, b) => b.score - a.score);

  // Step 3: Greedily fill budget, pruning low-priority blocks
  const result: ContentBlock[] = [];
  let usedChars = 0;

  for (const item of scored) {
    const blockChars = item.block.content.length;

    if (usedChars + blockChars <= maxChars) {
      // Fits entirely
      result.push(item.block);
      usedChars += blockChars;
    } else if (usedChars < maxChars) {
      // Partially fits — try structural pruning
      const remaining = maxChars - usedChars;
      const pruned = structuralPrune(item.block, remaining);
      if (pruned) {
        result.push(pruned);
        usedChars += pruned.content.length;
        pruneLog.push(`Pruned "${item.block.label}": ${blockChars} → ${pruned.content.length} chars`);
      } else {
        pruneLog.push(`Dropped "${item.block.label}" (${item.tokens} tokens, score: ${item.score.toFixed(1)})`);
      }
    } else {
      // Budget exhausted
      pruneLog.push(`Dropped "${item.block.label}" (${item.tokens} tokens, score: ${item.score.toFixed(1)})`);
    }
  }

  const resultTokens = estimateTokens(result.map(b => b.content).join(''));
  const savings = originalTokens > 0 ? Math.round((1 - resultTokens / originalTokens) * 100) : 0;

  return {
    blocks: result,
    estimatedTokens: resultTokens,
    savings: Math.max(0, savings),
    pruneLog,
  };
}

// ─── BM25-Inspired Scoring ───────────────────────────

function scoreBlock(block: ContentBlock, weights: ContentWeights, query?: string): number {
  // Base weight by type
  const typeWeight = getTypeWeight(block.type, weights);

  // Boost for query match (simple BM25-like TF scoring)
  let queryBoost = 0;
  if (query) {
    const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
    const content = block.content.toLowerCase();
    for (const term of terms) {
      const tf = countOccurrences(content, term);
      // BM25 TF saturation: tf / (tf + k1), k1=1.2
      queryBoost += (tf / (tf + 1.2)) * 2;
    }
  }

  // Length penalty — prefer concise blocks
  const lengthPenalty = Math.min(1, 2000 / Math.max(block.content.length, 1));

  // Feedback always gets maximum priority
  if (block.type === 'feedback') return 100;

  return typeWeight * (1 + queryBoost) * (0.7 + 0.3 * lengthPenalty);
}

function getTypeWeight(type: ContentBlock['type'], weights: ContentWeights): number {
  const map: Record<string, keyof ContentWeights> = {
    'prd': 'prd',
    'tech-design': 'techDesign',
    'test-plan': 'testPlan',
    'source-code': 'sourceCode',
    'diff': 'diff',
    'feedback': 'feedback',
  };
  return weights[map[type] ?? 'prd'] ?? 5;
}

// ─── Structural Pruning ──────────────────────────────

/**
 * Prune a code block to fit within a character budget.
 * Strategy: keep file header + function signatures, drop function bodies.
 */
function structuralPrune(block: ContentBlock, maxChars: number): ContentBlock | null {
  if (maxChars < 200) return null; // Too small to be useful

  const { content, type } = block;

  if (type === 'source-code' || type === 'diff') {
    const pruned = pruneCodeBlock(content, maxChars);
    return { ...block, content: pruned, label: `${block.label} (pruned)` };
  }

  if (type === 'prd' || type === 'tech-design' || type === 'test-plan') {
    // Keep headers and first lines of each section
    const pruned = pruneMarkdown(content, maxChars);
    return { ...block, content: pruned, label: `${block.label} (pruned)` };
  }

  // Fallback: simple truncation with notice
  const truncated = content.slice(0, maxChars - 50) + '\n\n... [truncated by Proteus]';
  return { ...block, content: truncated, label: `${block.label} (truncated)` };
}

function pruneCodeBlock(code: string, maxChars: number): string {
  const lines = code.split('\n');
  const result: string[] = [];
  let chars = 0;
  let inBody = false;
  let braceDepth = 0;

  for (const line of lines) {
    const trimmed = line.trim();

    // Track brace depth for body detection
    const openBraces = (line.match(/{/g) || []).length;
    const closeBraces = (line.match(/}/g) || []).length;

    // Always keep: imports, exports, interfaces, type declarations, class/function signatures
    const isSignature = /^(import|export|interface|type|class|function|const|let|var|async|public|private|protected|static|abstract|readonly|\/\/)/.test(trimmed)
      || /^[})]/.test(trimmed)
      || trimmed === '';

    if (isSignature || braceDepth === 0) {
      if (chars + line.length + 1 > maxChars) break;
      result.push(line);
      chars += line.length + 1;
    } else if (!inBody) {
      // First line of function body — add placeholder
      result.push('    // ... [body pruned by Proteus]');
      chars += 40;
      inBody = true;
    }

    braceDepth += openBraces - closeBraces;
    if (braceDepth <= 0) {
      inBody = false;
      braceDepth = 0;
    }
  }

  return result.join('\n');
}

function pruneMarkdown(md: string, maxChars: number): string {
  const lines = md.split('\n');
  const result: string[] = [];
  let chars = 0;
  let sectionLines = 0;
  const MAX_LINES_PER_SECTION = 5;

  for (const line of lines) {
    const isHeader = /^#{1,4}\s/.test(line);

    if (isHeader) {
      sectionLines = 0;
    }

    if (isHeader || sectionLines < MAX_LINES_PER_SECTION) {
      if (chars + line.length + 1 > maxChars) break;
      result.push(line);
      chars += line.length + 1;
      sectionLines++;
    }
  }

  if (chars < md.length) {
    result.push('\n... [pruned by Proteus]');
  }

  return result.join('\n');
}

// ─── Utilities ───────────────────────────────────────

export function estimateTokens(text: string): number {
  // Rough estimate: 1 token ≈ 4 characters for English text
  // More accurate for code: ~3.5 chars per token
  return Math.ceil(text.length / 3.8);
}

function countOccurrences(text: string, term: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = text.indexOf(term, pos)) !== -1) {
    count++;
    pos += term.length;
  }
  return count;
}

// ─── Quick API ───────────────────────────────────────

/**
 * Quick optimize: pass raw content map + budget.
 */
export function quickOptimize(
  contentMap: Record<string, { content: string; type: ContentBlock['type'] }>,
  phase: string,
  maxTokens: number = 32_000,
  query?: string,
): ProteusResult {
  const blocks: ContentBlock[] = Object.entries(contentMap).map(([label, { content, type }]) => ({
    label,
    content,
    type,
  }));

  return optimize({
    blocks,
    budget: { maxTokens },
    phase,
    query,
  });
}
