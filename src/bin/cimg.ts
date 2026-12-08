#!/usr/bin/env node
import { CimgCanceledError, runCimg } from "../commands/cimg.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";

startUsage("cimg", process.argv.slice(2));

runCimg(process.argv.slice(2)).catch((error: unknown) => {
  printError("cimg", error);
  process.exitCode = error instanceof CimgCanceledError ? 130 : 1;
});
