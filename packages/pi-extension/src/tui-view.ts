import * as os from "node:os";
import * as nodePath from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { MessageRenderOptions, PiComponent, PiTheme } from "@earendil-works/pi-coding-agent";

export interface LoadedSkillDisplayEntry {
  readonly name: string;
  readonly filePath: string;
  readonly kind?: "skill" | "source";
}

export function shortenHomePath(rawPath: string): string {
  const home = process.env.HOME?.trim() || os.homedir();
  if (rawPath === home) return "~";
  return rawPath.startsWith(`${home}/`) ? `~/${rawPath.slice(home.length + 1)}` : rawPath;
}

function codePointWidth(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  ) {
    return 2;
  }
  return 1;
}

export function visibleCellWidth(str: string): number {
  let w = 0;
  for (const ch of stripVTControlCharacters(str)) {
    w += codePointWidth(ch.codePointAt(0) ?? 0);
  }
  return w;
}

function middleEllipsisPath(shortPath: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (visibleCellWidth(shortPath) <= maxCols) return shortPath;
  if (maxCols < 12) return "";
  const tailKeep = Math.min(shortPath.length, Math.max(9, Math.floor((maxCols - 1) * 0.6)));
  const headKeep = Math.max(2, maxCols - 1 - tailKeep);
  return `${shortPath.slice(0, headKeep)}…${shortPath.slice(shortPath.length - tailKeep)}`;
}

function wrapPlainLine(line: string, maxCols: number): string[] {
  const clean = line.replace(/\t/g, "  ");
  if (visibleCellWidth(clean) <= maxCols) return [clean];
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const ch of clean) {
    const cw = codePointWidth(ch.codePointAt(0) ?? 0);
    if (curW + cw > maxCols && cur.length > 0) {
      out.push(cur);
      cur = ch;
      curW = cw;
    } else {
      cur += ch;
      curW += cw;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function clipAnsiLine(ansiLine: string, maxCols: number): string {
  if (visibleCellWidth(ansiLine) <= maxCols) return ansiLine;
  const plain = stripVTControlCharacters(ansiLine);
  let out = "";
  let w = 0;
  for (const ch of plain) {
    const cw = codePointWidth(ch.codePointAt(0) ?? 0);
    if (w + cw + 1 > maxCols) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

export function makeShadedBox(
  bgToken: "toolPendingBg" | "toolSuccessBg",
  padX: number,
  buildLines: (contentWidth: number) => string[],
  theme: PiTheme,
): PiComponent {
  return {
    invalidate() {},
    render(width: number): string[] {
      const safeW = Math.max(12, width);
      const contentW = Math.max(4, safeW - padX * 2);
      const left = " ".repeat(padX);
      const empty = theme.bg(bgToken, " ".repeat(safeW));
      const rows = buildLines(contentW).map((raw) => {
        const clipped = clipAnsiLine(raw, contentW);
        const full = left + clipped;
        const padRight = " ".repeat(Math.max(0, safeW - visibleCellWidth(full)));
        return theme.bg(bgToken, full + padRight);
      });
      return [empty, ...rows, empty];
    },
  };
}

export function renderPendingSkillBox(
  name: string,
  stage: string,
  theme: PiTheme,
  kind: "skill" | "source" = "skill",
): PiComponent {
  const tag = kind === "source" ? "[source]" : "[skill]";
  return makeShadedBox(
    "toolPendingBg",
    1,
    () => [
      `${theme.fg("customMessageLabel", `\x1b[1m${tag}\x1b[22m `)}${theme.fg("customMessageText", name)}${theme.fg("dim", ` · ${stage} (Esc to cancel)`)}`,
    ],
    theme,
  );
}

export function renderLoadedSkillBox(
  message: { content: unknown; details?: unknown },
  options: MessageRenderOptions,
  theme: PiTheme,
): PiComponent {
  const det = (message.details ?? {}) as {
    entries?: LoadedSkillDisplayEntry[];
    skills?: string[];
  };
  const entries: LoadedSkillDisplayEntry[] = Array.isArray(det.entries)
    ? det.entries
    : (det.skills ?? []).map((n) => ({ name: n, filePath: "" }));
  const expandKey = options.keyText ? options.keyText("app.tools.expand") : "ctrl+o";
  const padX = options.outputPad ?? 1;

  return makeShadedBox(
    "toolSuccessBg",
    padX,
    (contentW) => {
      if (!options.expanded) {
        return entries.map((e, idx) => {
          const tag = e.kind === "source" ? "[source]" : "[skill]";
          const headPlain = `${tag} ${e.name}`;
          const hintPlain = idx === 0 ? ` (${expandKey} to expand)` : "";
          const budget = contentW - visibleCellWidth(headPlain) - visibleCellWidth(hintPlain) - 1;
          const fitPath = e.filePath ? middleEllipsisPath(shortenHomePath(e.filePath), budget) : "";
          const head = `${theme.fg("customMessageLabel", `\x1b[1m${tag}\x1b[22m `)}${theme.fg("customMessageText", e.name)}`;
          const loc = fitPath ? theme.fg("dim", ` ${fitPath}`) : "";
          const hint = hintPlain ? theme.fg("dim", hintPlain) : "";
          return `${head}${loc}${hint}`;
        });
      }
      const headerRows = entries.map((e) => {
        const target = shortenHomePath(e.filePath || e.name);
        const verb = e.kind === "source" ? "index" : "read";
        return `${theme.fg("toolTitle", theme.bold(verb))} ${theme.fg("accent", target)}`;
      });
      const rawText = typeof message.content === "string" ? message.content : "";
      const bodyRows = rawText
        .split("\n")
        .flatMap((line) => wrapPlainLine(line, contentW))
        .map((line) => theme.fg("toolOutput", line));
      return [...headerRows, "", ...bodyRows];
    },
    theme,
  );
}

export const skillLoadToolRenderers = {
  renderCall(args: { name: string }, theme: PiTheme, context: { expanded?: boolean }): PiComponent {
    const line = context.expanded
      ? `${theme.fg("toolTitle", theme.bold("read skill"))} ${theme.fg("accent", args.name)}`
      : `${theme.fg("customMessageLabel", "\x1b[1m[skill]\x1b[22m ")}${theme.fg("customMessageText", args.name)}${theme.fg("dim", " (ctrl+o to expand)")}`;
    return { invalidate() {}, render: () => [line] };
  },
  renderResult(
    result: { content: Array<{ type: string; text?: string }>; details?: unknown },
    options: { expanded: boolean },
    theme: PiTheme,
  ): PiComponent {
    if (!options.expanded) {
      const dir = (result.details as { storeDir?: string } | undefined)?.storeDir;
      const line = dir ? [theme.fg("dim", shortenHomePath(nodePath.join(dir, "SKILL.md")))] : [];
      return { invalidate() {}, render: () => line };
    }
    const raw = result.content.find((c) => c.type === "text")?.text ?? "";
    return { invalidate() {}, render: () => raw.split("\n").map((l) => theme.fg("toolOutput", l)) };
  },
};
