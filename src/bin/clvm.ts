#!/usr/bin/env node
import { runClvm } from "../commands/clvm.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";

startUsage("clvm", process.argv.slice(2));

runClvm(process.argv.slice(2)).catch((error: unknown) => {
  printError("clvm", error);
  process.exitCode = 1;
});
