// ─────────────────────────────────────────────────────
// YouTrack Integration — HTTP API (native fetch)
// No ytc CLI dependency. User configures base URL + token.
// Memory-safe: response size limits, request timeouts.
// ─────────────────────────────────────────────────────

/** YouTrack connection config */
export interface YouTrackConfig {
  baseUrl: string;  // e.g. https://youtrack.mycompany.com
  token: string;    // Permanent/Bearer token
}

/** YouTrack issue */
export interface YtIssue {
  id: string;
  summary: string;
  description?: string;
  project: string;
  state?: string;
  priority?: string;
  assignee?: string;
  tags?: string[];
}

// ─── HTTP Client ─────────────────────────────────────

const REQUEST_TIMEOUT = 15_000;
const MAX_RESPONSE_SIZE = 2 * 1024 * 1024; // 2MB cap

async function ytFetch<T>(
  config: YouTrackConfig,
  path: string,
  options: { method?: string; body?: unknown; params?: Record<string, string> } = {},
): Promise<T | null> {
  const { method = 'GET', body, params } = options;

  let url = `${config.baseUrl.replace(/\/$/, '')}/api${path}`;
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
        'Authorization': `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    if (!res.ok) {
      console.error(`[Hermes/YT] ${method} ${path} → ${res.status} ${res.statusText}`);
      return null;
    }

    const text = await res.text();
    if (text.length > MAX_RESPONSE_SIZE) {
      console.error(`[Hermes/YT] Response too large: ${text.length} bytes`);
      return null;
    }

    return text.length > 0 ? JSON.parse(text) as T : null;
  } catch (err: any) {
    if (err.name === 'AbortError') {
      console.error(`[Hermes/YT] Request timeout: ${path}`);
    } else {
      console.error(`[Hermes/YT] Fetch error: ${err.message}`);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Issues ──────────────────────────────────────────

/**
 * Fetch a YouTrack issue by readable ID (e.g. "PROJ-123").
 */
export async function fetchYtIssue(config: YouTrackConfig, issueId: string): Promise<YtIssue | null> {
  const fields = 'id,summary,description,project(shortName),fields(name,value(name))';
  const data = await ytFetch<any>(config, `/issues/${issueId}`, {
    params: { fields },
  });
  if (!data) return null;

  return {
    id: data.id ?? issueId,
    summary: data.summary ?? '',
    description: data.description ?? '',
    project: data.project?.shortName ?? issueId.split('-')[0],
    state: extractField(data, 'State'),
    priority: extractField(data, 'Priority'),
    assignee: extractField(data, 'Assignee'),
    tags: data.tags?.map((t: any) => t.name),
  };
}

/**
 * Search YouTrack issues.
 */
export async function searchYtIssues(
  config: YouTrackConfig,
  query: string,
  maxResults: number = 20,
): Promise<YtIssue[]> {
  const fields = 'id,summary,project(shortName)';
  const data = await ytFetch<any[]>(config, '/issues', {
    params: { query, fields, $top: String(maxResults) },
  });
  if (!data) return [];

  return data.map(d => ({
    id: d.id ?? '',
    summary: d.summary ?? '',
    project: d.project?.shortName ?? '',
  }));
}

/**
 * Add a comment to a YouTrack issue.
 */
export async function addYtComment(config: YouTrackConfig, issueId: string, markdown: string): Promise<boolean> {
  const result = await ytFetch(config, `/issues/${issueId}/comments`, {
    method: 'POST',
    body: { text: markdown },
  });
  return result !== null;
}

/**
 * Update a custom field (e.g. State) on a YouTrack issue.
 */
export async function setYtField(
  config: YouTrackConfig,
  issueId: string,
  fieldName: string,
  valueName: string,
): Promise<boolean> {
  // YouTrack requires the internal field ID, but we can use command API as a simpler approach
  const result = await ytFetch(config, `/issues/${issueId}`, {
    method: 'POST',
    body: {
      customFields: [{
        name: fieldName,
        $type: 'StateIssueCustomField',
        value: { name: valueName },
      }],
    },
  });
  return result !== null;
}

// ─── Connectivity Check ──────────────────────────────

export async function testYtConnection(config: YouTrackConfig): Promise<{ ok: boolean; user?: string; error?: string }> {
  const data = await ytFetch<any>(config, '/users/me', {
    params: { fields: 'login,name' },
  });
  if (!data) return { ok: false, error: 'Failed to connect. Check URL and token.' };
  return { ok: true, user: data.login ?? data.name };
}

// ─── Epic Pre-fill ───────────────────────────────────

/**
 * Build an epic init payload from a YouTrack issue.
 */
export function ytIssueToEpicInit(issue: YtIssue): {
  epicId: string;
  project: string;
  title: string;
  brief: string;
} {
  return {
    epicId: issue.id,
    project: issue.project,
    title: issue.summary,
    brief: [
      `# ${issue.summary}`,
      '',
      issue.description ?? '_No description provided._',
      '',
      `**State**: ${issue.state ?? 'Unknown'}`,
      `**Priority**: ${issue.priority ?? 'Unknown'}`,
      issue.tags?.length ? `**Tags**: ${issue.tags.join(', ')}` : '',
    ].filter(Boolean).join('\n'),
  };
}

// ─── Helpers ─────────────────────────────────────────

function extractField(data: any, fieldName: string): string | undefined {
  if (!data.customFields) return undefined;
  const field = data.customFields.find((f: any) => f.name === fieldName);
  if (!field) return undefined;
  const value = field.value;
  if (!value) return undefined;
  return typeof value === 'string' ? value : value.name ?? value.login ?? String(value);
}
