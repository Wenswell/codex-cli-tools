import sliceAnsi from "slice-ansi";
import stringWidth from "string-width";
import stripAnsi from "strip-ansi";
export function maskSecret(value) {
    if (value.length <= 9) {
        return "*".repeat(value.length);
    }
    return `${value.slice(0, 6)}***${value.slice(-3)}`;
}
export function visibleLength(value) {
    return stringWidth(stripAnsi(value));
}
export function truncateVisible(value, width, ellipsis = "…") {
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
export function padVisibleRight(value, width) {
    return `${value}${" ".repeat(Math.max(0, width - visibleLength(value)))}`;
}
export function padVisibleLeft(value, width) {
    return `${" ".repeat(Math.max(0, width - visibleLength(value)))}${value}`;
}
const canColorize = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
function withAnsi(code, value) {
    if (!canColorize) {
        return value;
    }
    return `\u001b[${code}m${value}\u001b[0m`;
}
export function textBold(value) {
    return withAnsi(1, value);
}
export function textUnderline(value) {
    return withAnsi(4, value);
}
export function textDim(value) {
    return withAnsi(2, value);
}
export function textAnsi16(code, value) {
    return withAnsi(code, value);
}
export function textBlue(value) {
    return textAnsi16(34, value);
}
export function textCyan(value) {
    return textAnsi16(36, value);
}
export function textGreen(value) {
    return textAnsi16(32, value);
}
export function textMagenta(value) {
    return textAnsi16(35, value);
}
export function textRed(value) {
    return textAnsi16(31, value);
}
export function textYellow(value) {
    return textAnsi16(33, value);
}
export function textInverse(value) {
    return withAnsi(7, value);
}
