import stripAnsi from "strip-ansi";
import { maskSecret, padVisibleRight, textBold, textCyan, textDim, textGreen, textRed, textUnderline, truncateVisible, visibleLength } from "./text.js";
import { recordUsagePrompt } from "./usage.js";
export class PromptCancelledError extends Error {
    interrupted;
    constructor(interrupted) {
        super(interrupted ? "prompt interrupted" : "prompt cancelled");
        this.interrupted = interrupted;
    }
}
const ESCAPE_KEYS = {
    "\u001b[A": "up",
    "\u001bOA": "up",
    "\u001b[B": "down",
    "\u001bOB": "down",
    "\u001b[C": "right",
    "\u001bOC": "right",
    "\u001b[D": "left",
    "\u001bOD": "left",
};
const CONTROL_KEYS = {
    "\r": "enter",
    "\n": "enter",
    "\u007f": "backspace",
    "\b": "backspace",
    "\u0003": "ctrl-c",
    "\u0015": "ctrl-u",
    "\t": "tab",
};
export function isInteractive() {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}
function parseKeys(chunk) {
    const keys = [];
    for (let index = 0; index < chunk.length;) {
        if (chunk[index] === "\u001b") {
            const next = chunk[index + 1];
            if (next === "[" || next === "O") {
                let end = index + 2;
                while (end < chunk.length && !/[A-Za-z~]/.test(chunk[end]))
                    end += 1;
                keys.push(ESCAPE_KEYS[chunk.slice(index, end + 1)] ?? "unknown");
                index = end + 1;
            }
            else {
                keys.push("escape");
                index += 1;
            }
            continue;
        }
        const value = String.fromCodePoint(chunk.codePointAt(index));
        index += value.length;
        keys.push(CONTROL_KEYS[value] ?? value);
    }
    return keys;
}
function isPrintableKey(key) {
    return [...key].length === 1 && key >= " " && key !== "\u007f";
}
function runPrompt(session) {
    const input = process.stdin;
    const output = process.stdout;
    if (!input.isTTY || !output.isTTY) {
        return Promise.reject(new Error("interactive prompt requires a terminal"));
    }
    return new Promise((resolve, reject) => {
        const wasRaw = Boolean(input.isRaw);
        let cursorRow = 0;
        let settled = false;
        const width = () => Math.max(20, (output.columns || 80) - 1);
        const clearFrame = () => `${cursorRow > 0 ? `\u001b[${cursorRow}A` : ""}\r\u001b[J`;
        const draw = () => {
            const frame = session.render();
            const columns = width();
            const lines = frame.lines.map((line) => truncateVisible(line, columns));
            const clear = clearFrame();
            let tail = "";
            if (frame.cursor) {
                const up = lines.length - 1 - frame.cursor.row;
                const column = Math.min(frame.cursor.column, columns);
                tail = `${up > 0 ? `\u001b[${up}A` : ""}\r${column > 0 ? `\u001b[${column}C` : ""}\u001b[?25h`;
                cursorRow = frame.cursor.row;
            }
            else {
                cursorRow = lines.length - 1;
            }
            output.write(`\u001b[?25l${clear}${lines.join("\n")}${tail}`);
        };
        const cleanup = () => {
            input.off("data", onData);
            input.off("end", onEnd);
            if (typeof input.setRawMode === "function")
                input.setRawMode(wasRaw);
            input.pause();
        };
        const finish = (line) => {
            settled = true;
            cleanup();
            const clear = clearFrame();
            cursorRow = 0;
            output.write(`${clear}${truncateVisible(line, width())}\n\u001b[?25h`);
        };
        const handleKey = (key) => {
            if (settled)
                return;
            if (key === "ctrl-c" || key === "escape") {
                recordUsagePrompt({ prompt: session.message, outcome: "cancelled", kept_default: null });
                finish(`${textRed("✖")} ${textBold(session.message)} ${textDim("· cancelled")}`);
                reject(new PromptCancelledError(key === "ctrl-c"));
                return;
            }
            try {
                const result = session.onKey(key);
                if (result) {
                    recordUsagePrompt({ prompt: session.message, outcome: "answered", ...session.usage(result.value) });
                    finish(`${textGreen("✔")} ${textBold(session.message)} ${textDim("·")} ${session.summary(result.value)}`);
                    resolve(result.value);
                    return;
                }
                draw();
            }
            catch (error) {
                finish(`${textRed("✖")} ${textBold(session.message)}`);
                reject(error);
            }
        };
        const onData = (chunk) => {
            const keys = parseKeys(chunk.toString());
            setImmediate(() => {
                for (const key of keys)
                    handleKey(key);
            });
        };
        const onEnd = () => {
            setImmediate(() => handleKey("ctrl-c"));
        };
        if (typeof input.setRawMode === "function")
            input.setRawMode(true);
        input.on("data", onData);
        input.once("end", onEnd);
        input.resume();
        draw();
    });
}
function visibleChoiceCount(count, requested) {
    const rows = process.stdout.rows || 24;
    return Math.max(1, Math.min(count, requested ?? 10, rows - 4));
}
function scrollOffset(offset, focus, size, count) {
    if (focus < offset)
        return focus;
    if (focus >= offset + size)
        return focus - size + 1;
    return Math.min(offset, Math.max(0, count - size));
}
function moveFocus(choices, focus, step) {
    for (let distance = 1; distance <= choices.length; distance += 1) {
        const next = (((focus + step * distance) % choices.length) + choices.length) % choices.length;
        if (!choices[next].disabled)
            return next;
    }
    return focus;
}
function promptHeader(message, keys) {
    return `${textCyan("?")} ${textBold(message)} ${textDim(keys)}`;
}
function choiceLines(choices, focus, offset, size, marker, minimumLabelWidth = 0, selectionWidth = 1) {
    const lines = [];
    const labelWidth = Math.max(minimumLabelWidth, ...choices.map((choice) => visibleLength(choice.label)));
    if (offset > 0)
        lines.push(textDim(`  ↑ ${offset} more`));
    for (let index = offset; index < Math.min(choices.length, offset + size); index += 1) {
        const choice = choices[index];
        const focused = index === focus;
        const padded = padVisibleRight(choice.label, labelWidth);
        const label = choice.disabled ? textDim(padded) : focused ? textCyan(padded) : padded;
        const detail = choice.disabled ? `(${choice.disabled})` : choice.hint;
        // A hint that carries its own styling is printed as is.
        const styledDetail = detail && stripAnsi(detail) === detail ? textDim(detail) : detail;
        lines.push(`${focused ? textCyan("❯") : " "}${" ".repeat(selectionWidth)}${marker(choice, index)}${label}${styledDetail ? `  ${styledDetail}` : ""}`);
    }
    const below = choices.length - offset - size;
    if (below > 0)
        lines.push(textDim(`  ↓ ${below} more`));
    return lines;
}
function plainLabel(choice) {
    return stripAnsi(choice.label).trim();
}
export function select(message, choices, options = {}) {
    const firstEnabled = choices.findIndex((choice) => !choice.disabled);
    if (firstEnabled < 0) {
        return Promise.reject(new Error(`${message}: no selectable choices`));
    }
    const defaultIndex = choices.findIndex((choice) => !choice.disabled && Object.is(choice.value, options.default));
    let focus = defaultIndex >= 0 ? defaultIndex : firstEnabled;
    const initialFocus = focus;
    const size = visibleChoiceCount(choices.length, options.pageSize);
    let offset = scrollOffset(0, focus, size, choices.length);
    return runPrompt({
        message,
        render: () => ({
            lines: [
                promptHeader(message, "↑↓ move · enter select · esc cancel"),
                ...choiceLines(choices, focus, offset, size, () => ""),
            ],
        }),
        onKey: (key) => {
            if (key === "up" || key === "k")
                focus = moveFocus(choices, focus, -1);
            else if (key === "down" || key === "j")
                focus = moveFocus(choices, focus, 1);
            else if (key === "enter")
                return { value: choices[focus].value };
            offset = scrollOffset(offset, focus, size, choices.length);
        },
        summary: () => textCyan(plainLabel(choices[focus])),
        usage: () => ({ kept_default: focus === initialFocus }),
    });
}
export function selectTabs(message, tabs, options = {}) {
    let tab = 0;
    const focuses = tabs.map(({ choices }) => {
        const preferred = choices.findIndex((choice) => !choice.disabled && Object.is(choice.value, options.default));
        return preferred >= 0 ? preferred : choices.findIndex((choice) => !choice.disabled);
    });
    const initialFocus = focuses[0];
    let offset = 0;
    return runPrompt({
        message,
        render: () => {
            const { choices } = tabs[tab];
            const size = visibleChoiceCount(choices.length);
            offset = scrollOffset(offset, Math.max(0, focuses[tab]), size, choices.length);
            const header = tabs[tab].header;
            const labelWidth = Math.max(header ? visibleLength(header.label) : 0, ...choices.map((choice) => visibleLength(choice.label)));
            const selectionWidth = header?.selectionTitle ? visibleLength(header.selectionTitle) : 1;
            return { lines: [
                    promptHeader(message, `←→ platform · ↑↓ move · enter ${options.browse ? "close" : "select"} · esc cancel`),
                    tabs.map((item, index) => index === tab ? textBold(`[${item.label}]`) : textDim(item.label)).join("  "),
                    ...(header ? [`${header.selectionTitle ? `${padVisibleRight(header.selectionTitle, selectionWidth)} ` : "  "}${padVisibleRight(header.label, labelWidth)}  ${header.hint}`] : []),
                    ...(choices.length ? choiceLines(choices, focuses[tab], offset, size, () => "", labelWidth, selectionWidth) : [textDim("  no profiles")]),
                ] };
        },
        onKey: (key) => {
            if (key === "left" || key === "right") {
                tab = (tab + (key === "left" ? -1 : 1) + tabs.length) % tabs.length;
                offset = 0;
            }
            else if (key === "up" || key === "k" || key === "down" || key === "j") {
                focuses[tab] = moveFocus(tabs[tab].choices, focuses[tab], key === "up" || key === "k" ? -1 : 1);
            }
            else if (key === "enter") {
                if (options.browse)
                    return { value: { tab, value: null } };
                if (focuses[tab] >= 0)
                    return { value: { tab, value: tabs[tab].choices[focuses[tab]].value } };
            }
        },
        summary: () => `${tabs[tab].label}${options.browse ? "" : ` · ${plainLabel(tabs[tab].choices[focuses[tab]])}`}`,
        usage: () => ({ kept_default: tab === 0 && focuses[tab] === initialFocus }),
    });
}
export function multiSelect(message, choices, options = {}) {
    const selectable = choices.flatMap((choice, index) => choice.disabled ? [] : [index]);
    if (selectable.length === 0) {
        return Promise.reject(new Error(`${message}: no selectable choices`));
    }
    const checked = new Set(selectable.filter((index) => choices[index].checked));
    const initialChecked = [...checked].sort((left, right) => left - right).join(",");
    let focus = selectable[0];
    let error = null;
    const size = visibleChoiceCount(choices.length, options.pageSize);
    let offset = scrollOffset(0, focus, size, choices.length);
    const selected = () => [...checked].sort((left, right) => left - right);
    return runPrompt({
        message,
        render: () => ({
            lines: [
                promptHeader(message, "↑↓ move · space toggle · a all · enter confirm · esc cancel"),
                ...choiceLines(choices, focus, offset, size, (choice, index) => {
                    if (choice.disabled)
                        return textDim("◯ ");
                    return checked.has(index) ? textGreen("◉ ") : textDim("◯ ");
                }),
                ...(error ? [textRed(`  ${error}`)] : []),
            ],
        }),
        onKey: (key) => {
            error = null;
            if (key === "up" || key === "k")
                focus = moveFocus(choices, focus, -1);
            else if (key === "down" || key === "j")
                focus = moveFocus(choices, focus, 1);
            else if (key === " ") {
                if (checked.has(focus))
                    checked.delete(focus);
                else
                    checked.add(focus);
            }
            else if (key === "a") {
                const all = selectable.every((index) => checked.has(index));
                for (const index of selectable) {
                    if (all)
                        checked.delete(index);
                    else
                        checked.add(index);
                }
            }
            else if (key === "enter") {
                if (checked.size === 0 && options.required)
                    error = options.required;
                else
                    return { value: selected().map((index) => choices[index].value) };
            }
            offset = scrollOffset(offset, focus, size, choices.length);
        },
        summary: () => {
            const labels = selected().map((index) => plainLabel(choices[index]));
            return labels.length === 0 ? textDim("none") : textCyan(labels.join(", "));
        },
        usage: (value) => ({ kept_default: selected().join(",") === initialChecked, selected: value.length }),
    });
}
export function input(message, options = {}) {
    let buffer = "";
    let error = null;
    let typed = false;
    const shownDefault = options.defaultLabel ?? options.default;
    return runPrompt({
        message,
        render: () => {
            const prefix = `${textCyan("?")} ${textBold(message)}${shownDefault ? ` ${textDim(`(${shownDefault})`)}` : ""} `;
            const typed = options.mask ? "*".repeat([...buffer].length) : buffer;
            return {
                lines: [`${prefix}${typed}`, ...(error ? [textRed(`  ${error}`)] : [])],
                cursor: { row: 0, column: visibleLength(prefix) + visibleLength(typed) },
            };
        },
        onKey: (key) => {
            error = null;
            if (key === "enter") {
                typed = buffer.trim().length > 0;
                const value = buffer.trim() || options.default || "";
                error = options.validate?.(value) ?? null;
                if (!error)
                    return { value };
            }
            else if (key === "backspace") {
                buffer = [...buffer].slice(0, -1).join("");
            }
            else if (key === "ctrl-u") {
                buffer = "";
            }
            else if (isPrintableKey(key)) {
                buffer += key;
            }
        },
        summary: (value) => {
            if (!options.mask)
                return textCyan(value || "-");
            if (value === options.default && options.defaultLabel)
                return textCyan(options.defaultLabel);
            return textCyan(value ? maskSecret(value) : "-");
        },
        usage: () => ({ kept_default: options.default === undefined ? null : !typed }),
    });
}
export function formatShortcut(shortcut) {
    const at = shortcut.at ?? 0;
    return `${textDim(shortcut.label.slice(0, at))}${textUnderline(textBold(textCyan(shortcut.label[at])))}${textDim(shortcut.label.slice(at + 1))}`;
}
// Waits for one key and returns it when it names a shortcut; any other key returns null.
export function readShortcutKey(shortcuts, hint = "press a highlighted key · any other key exits") {
    const input = process.stdin;
    const output = process.stdout;
    if (!input.isTTY || !output.isTTY)
        return Promise.resolve(null);
    return new Promise((resolve) => {
        const wasRaw = Boolean(input.isRaw);
        const done = (key) => {
            input.off("data", onData);
            input.off("end", onEnd);
            if (typeof input.setRawMode === "function")
                input.setRawMode(wasRaw);
            input.pause();
            output.write("\r\u001b[2K\u001b[?25h");
            resolve(key !== null && shortcuts.some((shortcut) => shortcut.key === key) ? key : null);
        };
        const onData = (chunk) => done(parseKeys(chunk.toString())[0] ?? null);
        const onEnd = () => done(null);
        if (typeof input.setRawMode === "function")
            input.setRawMode(true);
        input.on("data", onData);
        input.once("end", onEnd);
        input.resume();
        output.write(`\u001b[?25l${textDim(hint)}`);
    });
}
