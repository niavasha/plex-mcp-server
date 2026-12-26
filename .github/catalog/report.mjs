import { appendFileSync } from "node:fs";
import { measureTools } from "tare-mcp";
import { listedToolSchemas } from "../../build/shared/tool-list.js";

const rows = [
  "| Tool definitions | Tools | cl100k tokens | Budget | Change vs budget |",
  "| --- | ---: | ---: | ---: | ---: |",
];

// These are the two lists covered by tool-list.test.ts. Update a budget when
// accepting intentional growth. Keep the server label fixed across runs.
for (const [mode, writes, budget] of [
  ["Default", false, 10219],
  ["Plex writes enabled", true, 13395],
]) {
  if (writes) process.env.PLEX_ENABLE_MUTATIVE_OPS = "true";
  else delete process.env.PLEX_ENABLE_MUTATIVE_OPS;

  const tools = listedToolSchemas();
  const { servers } = await measureTools(tools, {
    serverName: "server",
    claudeTokenizerMode: "local",
  });
  const total = servers[0].tools.reduce((n, tool) => n + tool.estimatedTokens.openaiCl100k, 0);
  const delta = total - budget;
  const change = delta > 0 ? `+${delta}` : delta;
  rows.push(`| ${mode} | ${tools.length} | ${total} | ${budget} | ${change} |`);
  if (delta > 0) {
    console.log(`::warning::${mode} tool definitions exceed the budget by ${delta} cl100k tokens`);
  }
}

const summary = rows.join("\n") + "\n";
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
