#!/usr/bin/env node
import { runCodexCommand } from "../commands/cx.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";

startUsage("cx", process.argv.slice(2));

runCodexCommand(process.argv.slice(2)).catch((error: unknown) => {
  printError("cx", error);
  process.exitCode = 1;
});
