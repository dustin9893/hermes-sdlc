// ─────────────────────────────────────────────────────
// Credentials Manager — VS Code SecretStorage
// Secure token storage for API fallbacks (when CLI not available).
// ─────────────────────────────────────────────────────

import * as vscode from 'vscode';

const KEY_PREFIX = 'hermes.';

export class CredentialsManager {
  constructor(private secrets: vscode.SecretStorage) {}

  async getToken(service: 'gitlab' | 'youtrack' | 'jira'): Promise<string | undefined> {
    return this.secrets.get(`${KEY_PREFIX}${service}.token`);
  }

  async setToken(service: 'gitlab' | 'youtrack' | 'jira', token: string): Promise<void> {
    await this.secrets.store(`${KEY_PREFIX}${service}.token`, token);
  }

  async deleteToken(service: 'gitlab' | 'youtrack' | 'jira'): Promise<void> {
    await this.secrets.delete(`${KEY_PREFIX}${service}.token`);
  }

  async getBaseUrl(service: 'gitlab' | 'youtrack' | 'jira'): Promise<string | undefined> {
    return this.secrets.get(`${KEY_PREFIX}${service}.url`);
  }

  async setBaseUrl(service: 'gitlab' | 'youtrack' | 'jira', url: string): Promise<void> {
    await this.secrets.store(`${KEY_PREFIX}${service}.url`, url);
  }

  /**
   * Interactive setup — prompts user for token + URL, stores securely.
   */
  async interactiveSetup(service: 'gitlab' | 'youtrack' | 'jira'): Promise<boolean> {
    const url = await vscode.window.showInputBox({
      prompt: `${service} base URL`,
      placeHolder: `https://${service}.example.com`,
      ignoreFocusOut: true,
    });
    if (!url) return false;

    const token = await vscode.window.showInputBox({
      prompt: `${service} API token`,
      placeHolder: 'Paste your personal access token',
      password: true,
      ignoreFocusOut: true,
    });
    if (!token) return false;

    await this.setBaseUrl(service, url);
    await this.setToken(service, token);
    vscode.window.showInformationMessage(`Hermes: ${service} credentials saved securely.`);
    return true;
  }
}
