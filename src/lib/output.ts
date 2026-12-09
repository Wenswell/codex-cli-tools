import { inspect } from "node:util";
import type { ConfigIssue } from "./profiles.js";
import {
  textBlue,
  textCyan,
  textGreen,
  textMagenta,
  textRed,
  padVisibleRight,
  textYellow,
} from "./text.js";

export function formatError(error: unknown): string {
  return typeof error === "string" ? error : inspect(error, {
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
  });
}

export function printError(tool: string, error: unknown): void {
  console.error(`${textRed(`${tool}:`)} ${formatError(error)}`);
}

export function printConfigWarnings(issues: ConfigIssue[], command: string): void {
  for (const message of new Set(issues.map((issue) => issue.message))) {
    console.error(`${textYellow("warning:")} ${message.replace(/^invalid profiles\.json: /, "profiles.json: ")}; run ${command}`);
  }
}

export function configStatusValue(issues: ConfigIssue[], field: string, value: string): string {
  return issues.some((issue) => issue.field === field) ? textYellow("invalid") : value;
}

export function printKeyValue(label: string, value: string, width = 8): void {
  console.log(`${padVisibleRight(label, width)} ${value}`);
}

export function colorCount(value: string): string {
  return textGreen(value);
}

export function colorHost(value: string): string {
  return textYellow(value);
}

export function colorInput(value: string): string {
  return textCyan(value);
}

export function colorName(value: string): string {
  return textGreen(value);
}

export function colorOutput(value: string): string {
  return textMagenta(value);
}

export function colorPath(value: string): string {
  return textBlue(value);
}

export function colorUrl(value: string): string {
  return textCyan(value);
}
