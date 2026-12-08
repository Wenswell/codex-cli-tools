#!/usr/bin/env node
import { runCodexCommand } from "../commands/cx.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";

startUsage("cxxs", process.argv.slice(2));

runCodexCommand(process.argv.slice(2), { bypassSandbox: true, resume: true }).catch((error: unknown) => {
  printError("cxxs", error);
  process.exitCode = 1;
});
