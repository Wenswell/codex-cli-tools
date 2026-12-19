import sliceAnsi from "slice-ansi";
import stringWidth from "string-width";
import stripAnsi from "strip-ansi";

export function maskSecret(value: string): string {
  if (value.length <= 9) {
    return "*".repeat(value.length);
  }

  return `${value.slice(0, 6)}***${value.slice(-3)}`;
}

export function visibleLength(value: string): number {
  return stringWidth(stripAnsi(value));
}

export function truncateVisible(value: string, width: number, ellipsis = "…"): string {
  if (width <= 0) {
    return "";
  }
  if (visibleLength(value) <= width) {
    return value;
  }
  const suffixWidth = visibleLength(ellipsis);
  if (width <= suffixWidth) {
    return sliceAnsi(ellipsis, 0, width);
  }
  return `${sliceAnsi(value, 0, width - suffixWidth)}${ellipsis}`;
}

export function padVisibleRight(value: string, width: number): string {
  return `${value}${" ".repeat(Math.max(0, width - visibleLength(value)))}`;
}

export function padVisibleLeft(value: string, width: number): string {
  return `${" ".repeat(Math.max(0, width - visibleLength(value)))}${value}`;
}

const canColorize = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

function withAnsi(code: number | string, value: string): string {
  if (!canColorize) {
    return value;
  }
  return `\u001b[${code}m${value}\u001b[0m`;
}

export function textBold(value: string): string {
  return withAnsi(1, value);
}

export function textUnderline(value: string): string {
  return withAnsi(4, value);
}

export function textDim(value: string): string {
  return withAnsi(2, value);
}

export function textAnsi16(code: number, value: string): string {
  return withAnsi(code, value);
}

export function textBlue(value: string): string {
  return textAnsi16(34, value);
}

export function textCyan(value: string): string {
  return textAnsi16(36, value);
}

export function textGreen(value: string): string {
  return textAnsi16(32, value);
}

export function textMagenta(value: string): string {
  return textAnsi16(35, value);
}

export function textRed(value: string): string {
  return textAnsi16(31, value);
}

export function textYellow(value: string): string {
  return textAnsi16(33, value);
}

export function textInverse(value: string): string {
  return withAnsi(7, value);
}
