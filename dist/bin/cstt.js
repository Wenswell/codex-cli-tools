#!/usr/bin/env node
import { CsttCanceledError, runCstt } from "../commands/cstt.js";
import { printError } from "../lib/output.js";
import { PromptCancelledError } from "../lib/prompt.js";
import { startUsage } from "../lib/usage.js";
startUsage("cstt", process.argv.slice(2));
runCstt(process.argv.slice(2)).catch((error) => {
    if (error instanceof PromptCancelledError) {
        process.exitCode = error.interrupted ? 130 : 0;
        return;
    }
    printError("cstt", error);
    process.exitCode = error instanceof CsttCanceledError ? 130 : 1;
});
