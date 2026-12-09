import { inspect } from "node:util";
import { textBlue, textCyan, textGreen, textMagenta, textRed, padVisibleRight, textYellow, } from "./text.js";
export function formatError(error) {
    return typeof error === "string" ? error : inspect(error, {
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
    });
}
export function printError(tool, error) {
    console.error(`${textRed(`${tool}:`)} ${formatError(error)}`);
}
export function printConfigWarnings(issues, command) {
    for (const message of new Set(issues.map((issue) => issue.message))) {
        console.error(`${textYellow("warning:")} ${message.replace(/^invalid profiles\.json: /, "profiles.json: ")}; run ${command}`);
    }
}
export function configStatusValue(issues, field, value) {
    return issues.some((issue) => issue.field === field) ? textYellow("invalid") : value;
}
export function printKeyValue(label, value, width = 8) {
    console.log(`${padVisibleRight(label, width)} ${value}`);
}
export function colorCount(value) {
    return textGreen(value);
}
export function colorHost(value) {
    return textYellow(value);
}
export function colorInput(value) {
    return textCyan(value);
}
export function colorName(value) {
    return textGreen(value);
}
export function colorOutput(value) {
    return textMagenta(value);
}
export function colorPath(value) {
    return textBlue(value);
}
export function colorUrl(value) {
    return textCyan(value);
}
