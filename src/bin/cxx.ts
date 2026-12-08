#!/usr/bin/env node
import { runCodexCommand } from "../commands/cx.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";

startUsage("cxx", process.argv.slice(2));

runCodexCommand(process.argv.slice(2), { bypassSandbox: true }).catch((error: unknown) => {
  printError("cxx", error);
  process.exitCode = 1;
});
