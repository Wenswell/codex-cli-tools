import { formatCompactBytes } from "../lib/format.js";
import { formatHomePath } from "../lib/paths.js";
import { colorPath } from "../lib/output.js";
import { isInteractive, select } from "../lib/prompt.js";
import { applyLogCleanup, previewLogCleanup, readLogUsage } from "../lib/log-maintenance.js";
import { textDim } from "../lib/text.js";
export async function runLogCommand(options) {
    if (options.argv.length === 0) {
        printUsage(options, await readLogUsage(options.paths));
        return;
    }
    if (options.argv.length === 1 && isHelp(options.argv[0])) {
        printHelp(options.tool);
        return;
    }
    if (options.argv.length !== 1 || options.argv[0] !== "clean") {
        throw new Error(`usage: ${options.tool} log [clean|help]`);
    }
    printUsage(options, await readLogUsage(options.paths));
    if (!isInteractive()) {
        console.log(textDim("no files changed. Re-run in an interactive terminal to choose a cleanup policy."));
        return;
    }
    const strategy = await select(`Clean ${options.tool} logs`, [
        { value: "7d", label: "Older than 7 days" },
        { value: "30d", label: "Older than 30 days" },
        { value: "50mb", label: "Keep newest records within 50 MiB" },
        { value: "all", label: "Clear all logs" },
    ]);
    const preview = await previewLogCleanup(options.paths, strategy, options.now());
    options.printValue("policy:", cleanupLabel(strategy));
    options.printValue("requests:", String(preview.requests));
    options.printValue("events:", String(preview.records));
    options.printValue("files:", String(preview.files));
    options.printValue("space:", formatCompactBytes(preview.bytes));
    options.printValue("remaining:", formatCompactBytes(preview.remainingBytes));
    if (preview.bytes === 0) {
        console.log(textDim("nothing to clean."));
        return;
    }
    if (!(await options.confirm()))
        return;
    await applyLogCleanup(options.paths, preview);
    const remaining = await readLogUsage(options.paths);
    const requestLabel = preview.requests === 1 ? "request" : "requests";
    options.printValue("removed:", `${preview.requests} ${requestLabel}  ${formatCompactBytes(preview.bytes)}`);
    options.printValue("remaining:", formatCompactBytes(remaining.totalBytes));
}
function printUsage(options, usage) {
    options.printValue("history:", `${colorPath(formatHomePath(options.paths.historyPath))}  ${formatCompactBytes(usage.historyBytes)}  ${usage.historyRecords} events`);
    options.printValue("raw:", `${colorPath(formatHomePath(options.paths.rawDirectory))}  ${formatCompactBytes(usage.rawBytes)}  ${usage.rawRequests} requests  ${usage.rawFiles} files`);
    options.printValue("total:", formatCompactBytes(usage.totalBytes));
    console.log(`commands: ${options.tool} log clean | help`);
}
function printHelp(tool) {
    console.log([
        "Usage:",
        `  ${tool} log                 # show request log storage`,
        `  ${tool} log clean           # choose a cleanup policy and confirm`,
        `  ${tool} log help            # show this help`,
    ].join("\n"));
}
function cleanupLabel(strategy) {
    switch (strategy) {
        case "7d": return "remove records older than 7 days";
        case "30d": return "remove records older than 30 days";
        case "50mb": return "keep newest records within 50 MiB";
        case "all": return "clear all logs";
    }
}
function isHelp(value) {
    return value === "help" || value === "-h" || value === "--help";
}
