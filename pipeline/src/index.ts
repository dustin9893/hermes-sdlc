#!/usr/bin/env node
// ─────────────────────────────────────────────────────
// Olympus — Hermes SDLC MCP Server Entry Point
// ─────────────────────────────────────────────────────

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOlympusServer, type OlympusConfig } from './mcp.js';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  // Content root is the hermes-sdlc package root (2 levels up from dist/)
  const contentRoot = resolve(__dirname, '..', '..');

  const config: OlympusConfig = { contentRoot };
  const server = createOlympusServer(config);
  const transport = new StdioServerTransport();

  await server.connect(transport);
  console.error('[Olympus] MCP server started on stdio');
}

main().catch((err) => {
  console.error(`[Olympus] Fatal: ${err}`);
  process.exit(1);
});
