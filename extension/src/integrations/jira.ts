// ─────────────────────────────────────────────────────
// Jira Integration — HTTP API (native fetch)
// Supports both Jira Cloud (Atlassian) and Jira Server.
// Memory-safe: response size limits, request timeouts.
// ─────────────────────────────────────────────────────

/** Jira connection config */
export interface JiraConfig {
  baseUrl: string;   // e.g. https://mycompany.atlassian.net
  token: string;     // For Cloud: email:api_token base64-encoded. For Server: Bearer token.
  isCloud: boolean;  // true = Atlassian Cloud, false = Jira Server/DC
}

export interface JiraIssue {
  key: string;
  summary: string;
  description?: string;
  status: string;
  priority?: string;
  assignee?: string;
  labels: string[];
  issueType: string;
}

// ─── HTTP Client ─────────────────────────────────────

const TIMEOUT = 15_000;
const MAX_RESPONSE = 2 * 1024 * 1024;

async function jiraFetch<T>(
  config: JiraConfig,
  path: string,
  options: { method?: string; body?: unknown; params?: Record<string, string> } = {},
): Promise<T | null> {
  const { method = 'GET', body, params } = options;
  let url = `${config.baseUrl.replace(/\/$/, '')}/rest/api/${config.isCloud ? '3' : '2'}${path}`;
  if (params) url += `?${new URLSearchParams(params)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  // Cloud uses Basic Auth (email:token), Server uses Bearer
  headers['Authorization'] = config.isCloud
    ? `Basic ${config.token}`
    : `Bearer ${config.token}`;

  try {
    const res = await fetch(url, {
      method, headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`[Hermes/Jira] ${method} ${path} → ${res.status}`);
      return null;
    }
    const text = await res.text();
    if (text.length > MAX_RESPONSE) return null;
    return text.length > 0 ? JSON.parse(text) as T : null;
  } catch (err: any) {
    console.error(`[Hermes/Jira] ${err.name === 'AbortError' ? 'Timeout' : err.message}: ${path}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Issues ──────────────────────────────────────────

export async function fetchJiraIssue(config: JiraConfig, key: string): Promise<JiraIssue | null> {
  const data = await jiraFetch<any>(config, `/issue/${key}`, {
    params: { fields: 'summary,description,status,priority,assignee,labels,issuetype' },
  });
  if (!data) return null;
  const f = data.fields ?? {};
  return {
    key: data.key ?? key,
    summary: f.summary ?? '',
    description: typeof f.description === 'string' ? f.description : f.description?.content?.[0]?.content?.[0]?.text ?? '',
    status: f.status?.name ?? 'Unknown',
    priority: f.priority?.name,
    assignee: f.assignee?.displayName ?? f.assignee?.name,
    labels: f.labels ?? [],
    issueType: f.issuetype?.name ?? 'Task',
  };
}

export async function searchJiraIssues(
  config: JiraConfig, jql: string, maxResults: number = 20,
): Promise<JiraIssue[]> {
  const data = await jiraFetch<any>(config, '/search', {
    method: 'POST',
    body: { jql, maxResults, fields: ['summary', 'status', 'priority', 'labels', 'issuetype'] },
  });
  if (!data?.issues) return [];
  return data.issues.map((d: any) => ({
    key: d.key,
    summary: d.fields?.summary ?? '',
    status: d.fields?.status?.name ?? '',
    priority: d.fields?.priority?.name,
    labels: d.fields?.labels ?? [],
    issueType: d.fields?.issuetype?.name ?? 'Task',
  }));
}

export async function addJiraComment(config: JiraConfig, key: string, markdown: string): Promise<boolean> {
  const body = config.isCloud
    ? { body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: markdown }] }] } }
    : { body: markdown };
  const result = await jiraFetch(config, `/issue/${key}/comment`, { method: 'POST', body });
  return result !== null;
}

export async function transitionJiraIssue(config: JiraConfig, key: string, transitionName: string): Promise<boolean> {
  // First, get available transitions
  const transitions = await jiraFetch<any>(config, `/issue/${key}/transitions`);
  if (!transitions?.transitions) return false;
  const match = transitions.transitions.find((t: any) =>
    t.name.toLowerCase() === transitionName.toLowerCase()
  );
  if (!match) return false;
  const result = await jiraFetch(config, `/issue/${key}/transitions`, {
    method: 'POST', body: { transition: { id: match.id } },
  });
  return result !== null;
}

// ─── Connectivity ────────────────────────────────────

export async function testJiraConnection(config: JiraConfig): Promise<{ ok: boolean; user?: string; error?: string }> {
  const data = await jiraFetch<any>(config, '/myself');
  if (!data) return { ok: false, error: 'Failed to connect. Check URL and token.' };
  return { ok: true, user: data.displayName ?? data.name ?? data.emailAddress };
}

// ─── Epic Pre-fill ───────────────────────────────────

export function jiraIssueToEpicInit(issue: JiraIssue): {
  epicId: string; project: string; title: string; brief: string;
} {
  const project = issue.key.split('-')[0];
  return {
    epicId: issue.key,
    project,
    title: issue.summary,
    brief: [
      `# ${issue.summary}`,
      '', issue.description ?? '_No description._', '',
      `**Status**: ${issue.status}`,
      `**Priority**: ${issue.priority ?? 'Unknown'}`,
      `**Type**: ${issue.issueType}`,
      issue.labels.length ? `**Labels**: ${issue.labels.join(', ')}` : '',
    ].filter(Boolean).join('\n'),
  };
}
