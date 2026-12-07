#!/usr/bin/env node
import { CttsCanceledError, runCtts } from "../commands/ctts.js";
import { PromptCancelledError } from "../lib/prompt.js";
import { textRed } from "../lib/text.js";
import { startUsage } from "../lib/usage.js";
startUsage("ctts", process.argv.slice(2));
runCtts(process.argv.slice(2)).catch((error) => {
    if (error instanceof PromptCancelledError) {
        process.exitCode = error.interrupted ? 130 : 0;
        return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${textRed("ctts:")} ${message}`);
    process.exitCode = error instanceof CttsCanceledError ? 130 : 1;
});
