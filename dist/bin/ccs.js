#!/usr/bin/env node
import { runCcs } from "../commands/ccs.js";
import { PromptCancelledError } from "../lib/prompt.js";
import { printError } from "../lib/output.js";
import { startUsage } from "../lib/usage.js";
startUsage("ccs", process.argv.slice(2));
runCcs(process.argv.slice(2)).catch((error) => {
    if (error instanceof PromptCancelledError) {
        process.exitCode = error.interrupted ? 130 : 0;
        return;
    }
    printError("ccs", error);
    process.exitCode = 1;
});
