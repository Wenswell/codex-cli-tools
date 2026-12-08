#!/usr/bin/env node
import { runCodexRename } from "../commands/codex-rename.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";

startUsage("codex-rename", process.argv.slice(2));

runCodexRename(process.argv.slice(2)).catch((error: unknown) => {
  printError("codex-rename", error);
  process.exitCode = 1;
});
