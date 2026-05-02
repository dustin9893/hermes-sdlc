// ─────────────────────────────────────────────────────
// GitLab Integration — HTTP API (native fetch)
// No external dependencies. User configures base URL + token.
// Memory-safe: response size limits, request timeouts.
// ─────────────────────────────────────────────────────

/** GitLab connection config */
export interface GitLabConfig {
  baseUrl: string;   // e.g. https://gitlab.com or https://gitlab.mycompany.com
  token: string;     // Personal Access Token
  projectId?: string; // numeric or "group/project" — optional, auto-detect from git
}

/** Merge Request summary */
export interface GlabMR {
  iid: number;
  title: string;
  state: string;
  sourceBranch: string;
  targetBranch: string;
  webUrl: string;
  author: string;
  draft: boolean;
  hasConflicts: boolean;
  pipeline?: {
    status: string;
    webUrl: string;
  };
}

/** CI Pipeline summary */
export interface GlabPipeline {
  id: number;
  status: string;
  ref: string;
  webUrl: string;
  createdAt: string;
  duration?: number;
}

/** GitLab Issue (for importing as epic) */
export interface GlabIssue {
  iid: number;
  title: string;
  description: string;
  state: string;
  labels: string[];
  webUrl: string;
  assignee?: string;
}

// ─── HTTP Client ─────────────────────────────────────

const REQUEST_TIMEOUT = 15_000;
const MAX_RESPONSE_SIZE = 2 * 1024 * 1024; // 2MB cap

async function gitlabFetch<T>(
  config: GitLabConfig,
  path: string,
  options: { method?: string; body?: unknown; params?: Record<string, string> } = {},
): Promise<T | null> {
  const { method = 'GET', body, params } = options;

  let url = `${config.baseUrl.replace(/\/$/, '')}/api/v4${path}`;
  if (params) {
    const qs = new URLSearchParams(params).toString();
    url += `?${qs}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        'PRIVATE-TOKEN': config.token,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    if (!res.ok) {
      console.error(`[Hermes/GL] ${method} ${path} → ${res.status} ${res.statusText}`);
      return null;
    }

    // Guard against huge responses
    const text = await res.text();
    if (text.length > MAX_RESPONSE_SIZE) {
      console.error(`[Hermes/GL] Response too large: ${text.length} bytes`);
      return null;
    }

    return JSON.parse(text) as T;
  } catch (err: any) {
    if (err.name === 'AbortError') {
      console.error(`[Hermes/GL] Request timeout: ${path}`);
    } else {
      console.error(`[Hermes/GL] Fetch error: ${err.message}`);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Encode project ID for URL paths ─────────────────

function encodeProjectId(projectId: string): string {
  // Numeric IDs stay as-is, "group/project" gets URL-encoded
  return /^\d+$/.test(projectId) ? projectId : encodeURIComponent(projectId);
}

// ─── Merge Requests ──────────────────────────────────

export async function listMergeRequests(
  config: GitLabConfig,
  options: { state?: 'opened' | 'merged' | 'closed'; maxResults?: number } = {},
): Promise<GlabMR[]> {
  if (!config.projectId) return [];
  const { state = 'opened', maxResults = 20 } = options;
  const pid = encodeProjectId(config.projectId);

  const data = await gitlabFetch<any[]>(config, `/projects/${pid}/merge_requests`, {
    params: { state, per_page: String(maxResults), order_by: 'updated_at', sort: 'desc' },
  });
  if (!data) return [];
  return data.map(mapMR);
}

export async function getMergeRequest(config: GitLabConfig, iid: number): Promise<GlabMR | null> {
  if (!config.projectId) return null;
  const pid = encodeProjectId(config.projectId);
  const data = await gitlabFetch<any>(config, `/projects/${pid}/merge_requests/${iid}`);
  return data ? mapMR(data) : null;
}

export async function createMergeRequest(
  config: GitLabConfig,
  options: {
    title: string;
    sourceBranch: string;
    targetBranch?: string;
    description?: string;
    draft?: boolean;
  },
): Promise<GlabMR | null> {
  if (!config.projectId) return null;
  const pid = encodeProjectId(config.projectId);
  const data = await gitlabFetch<any>(config, `/projects/${pid}/merge_requests`, {
    method: 'POST',
    body: {
      title: options.title,
      source_branch: options.sourceBranch,
      target_branch: options.targetBranch ?? 'main',
      description: options.description,
      draft: options.draft,
    },
  });
  return data ? mapMR(data) : null;
}

export async function addMrComment(config: GitLabConfig, iid: number, body: string): Promise<boolean> {
  if (!config.projectId) return false;
  const pid = encodeProjectId(config.projectId);
  const data = await gitlabFetch(config, `/projects/${pid}/merge_requests/${iid}/notes`, {
    method: 'POST',
    body: { body },
  });
  return data !== null;
}

// ─── CI Pipelines ────────────────────────────────────

export async function listPipelines(
  config: GitLabConfig,
  maxResults: number = 10,
): Promise<GlabPipeline[]> {
  if (!config.projectId) return [];
  const pid = encodeProjectId(config.projectId);
  const data = await gitlabFetch<any[]>(config, `/projects/${pid}/pipelines`, {
    params: { per_page: String(maxResults), order_by: 'updated_at', sort: 'desc' },
  });
  if (!data) return [];
  return data.map(mapPipeline);
}

export async function getPipelineStatus(config: GitLabConfig, branch?: string): Promise<GlabPipeline | null> {
  if (!config.projectId) return null;
  const pid = encodeProjectId(config.projectId);
  const params: Record<string, string> = { per_page: '1', order_by: 'updated_at', sort: 'desc' };
  if (branch) params.ref = branch;
  const data = await gitlabFetch<any[]>(config, `/projects/${pid}/pipelines`, { params });
  return data && data.length > 0 ? mapPipeline(data[0]) : null;
}

// ─── Issues ──────────────────────────────────────────

export async function getIssue(config: GitLabConfig, iid: number): Promise<GlabIssue | null> {
  if (!config.projectId) return null;
  const pid = encodeProjectId(config.projectId);
  const data = await gitlabFetch<any>(config, `/projects/${pid}/issues/${iid}`);
  if (!data) return null;
  return {
    iid: data.iid,
    title: data.title ?? '',
    description: data.description ?? '',
    state: data.state ?? 'opened',
    labels: data.labels ?? [],
    webUrl: data.web_url ?? '',
    assignee: data.assignee?.username,
  };
}

export async function searchIssues(
  config: GitLabConfig,
  query: string,
  maxResults: number = 20,
): Promise<GlabIssue[]> {
  if (!config.projectId) return [];
  const pid = encodeProjectId(config.projectId);
  const data = await gitlabFetch<any[]>(config, `/projects/${pid}/issues`, {
    params: { search: query, per_page: String(maxResults), order_by: 'updated_at' },
  });
  if (!data) return [];
  return data.map(d => ({
    iid: d.iid,
    title: d.title ?? '',
    description: d.description ?? '',
    state: d.state ?? 'opened',
    labels: d.labels ?? [],
    webUrl: d.web_url ?? '',
    assignee: d.assignee?.username,
  }));
}

// ─── Connectivity Check ──────────────────────────────

export async function testConnection(config: GitLabConfig): Promise<{ ok: boolean; user?: string; error?: string }> {
  const data = await gitlabFetch<any>(config, '/user');
  if (!data) return { ok: false, error: 'Failed to connect. Check URL and token.' };
  return { ok: true, user: data.username ?? data.name };
}

// ─── Mappers ─────────────────────────────────────────

function mapMR(mr: any): GlabMR {
  return {
    iid: mr.iid,
    title: mr.title ?? '',
    state: mr.state ?? 'unknown',
    sourceBranch: mr.source_branch ?? '',
    targetBranch: mr.target_branch ?? '',
    webUrl: mr.web_url ?? '',
    author: mr.author?.username ?? '',
    draft: mr.draft ?? mr.work_in_progress ?? false,
    hasConflicts: mr.has_conflicts ?? false,
    pipeline: mr.head_pipeline ?? mr.pipeline ? {
      status: (mr.head_pipeline ?? mr.pipeline).status,
      webUrl: (mr.head_pipeline ?? mr.pipeline).web_url ?? '',
    } : undefined,
  };
}

function mapPipeline(p: any): GlabPipeline {
  return {
    id: p.id,
    status: p.status ?? 'unknown',
    ref: p.ref ?? '',
    webUrl: p.web_url ?? '',
    createdAt: p.created_at ?? '',
    duration: p.duration,
  };
}
