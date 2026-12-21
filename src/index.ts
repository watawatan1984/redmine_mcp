#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.js";
import { RedmineClient } from "./redmine.js";
import { createServer, SERVER_NAME } from "./tools.js";

// stdout carries the MCP protocol, so every human-readable message goes to stderr.
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  for (const w of config.warnings) process.stderr.write(`[${SERVER_NAME}] 注意: ${w}\n`);

  const client = new RedmineClient(config);
  const server = createServer(client);
  await server.connect(new StdioServerTransport());
  const extra = Object.keys(config.extraHeaders);
  // Header names only: the values are secrets.
  const extraNote = extra.length > 0 ? ` (追加ヘッダー: ${extra.join(", ")})` : "";
  process.stderr.write(`[${SERVER_NAME}] 起動しました: ${config.baseUrl}${extraNote}\n`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[${SERVER_NAME}] 起動に失敗しました: ${message}\n`);
  process.exit(1);
});
