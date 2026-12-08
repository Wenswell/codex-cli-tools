#!/usr/bin/env node
import { runEnvsync } from "../commands/senv.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";

startUsage("senv", process.argv.slice(2));

runEnvsync(process.argv.slice(2)).catch((error: unknown) => {
  printError("senv", error);
  process.exitCode = 1;
});
