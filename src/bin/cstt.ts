#!/usr/bin/env node
import { CsttCanceledError, runCstt } from "../commands/cstt.js";
import { textRed } from "../lib/text.js";
import { startUsage } from "../lib/usage.js";

startUsage("cstt", process.argv.slice(2));

runCstt(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`${textRed("cstt:")} ${message}`);
  process.exitCode = error instanceof CsttCanceledError ? 130 : 1;
});
