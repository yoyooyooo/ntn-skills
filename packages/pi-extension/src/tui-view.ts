import * as os from "node:os";
import * as nodePath from "node:path";
import type {
  MessageRenderOptions,
  PiComponent,
  PiTheme,
  ToolRenderContext,
} from "@earendil-works/pi-coding-agent";

export interface LoadedSkillDisplayEntry {
  readonly name: string;
  readonly filePath: string;
  readonly kind?: "skill" | "source";
}

// Merged sorted [start, end] pairs of Unicode East Asian Wide (W) and Fullwidth (F) ranges,
// aligned with `get-east-asian-width` / `@earendil-works/pi-tui` `visibleWidth()`.
const EAST_ASIAN_WIDE_RANGES = new Uint32Array([
  0x1100, 0x115f, 0x231a, 0x231b, 0x2329, 0x232a, 0x23e9, 0x23ec, 0x23f0, 0x23f0, 0x23f3, 0x23f3,
  0x25fd, 0x25fe, 0x2614, 0x2615, 0x2630, 0x2637, 0x2648, 0x2653, 0x267f, 0x267f, 0x268a, 0x268f,
  0x2693, 0x2693, 0x26a1, 0x26a1, 0x26aa, 0x26ab, 0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26ce, 0x26ce,
  0x26d4, 0x26d4, 0x26ea, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26f5, 0x26fa, 0x26fa, 0x26fd, 0x26fd,
  0x2705, 0x2705, 0x270a, 0x270b, 0x2728, 0x2728, 0x274c, 0x274c, 0x274e, 0x274e, 0x2753, 0x2755,
  0x2757, 0x2757, 0x2795, 0x2797, 0x27b0, 0x27b0, 0x27bf, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b50,
  0x2b55, 0x2b55, 0x2e80, 0x2e99, 0x2e9b, 0x2ef3, 0x2f00, 0x2fd5, 0x2ff0, 0x303e, 0x3041, 0x3096,
  0x3099, 0x30ff, 0x3105, 0x312f, 0x3131, 0x318e, 0x3190, 0x31e5, 0x31ef, 0x321e, 0x3220, 0x3247,
  0x3250, 0xa48c, 0xa490, 0xa4c6, 0xa960, 0xa97c, 0xac00, 0xd7a3, 0xf900, 0xfaff, 0xfe10, 0xfe19,
  0xfe30, 0xfe52, 0xfe54, 0xfe66, 0xfe68, 0xfe6b, 0xff01, 0xff60, 0xffe0, 0xffe6, 0x16fe0, 0x16fe4,
  0x16ff0, 0x16ff6, 0x17000, 0x18cd5, 0x18cff, 0x18d1e, 0x18d80, 0x18df2, 0x1aff0, 0x1aff3, 0x1aff5,
  0x1affb, 0x1affd, 0x1affe, 0x1b000, 0x1b122, 0x1b132, 0x1b132, 0x1b150, 0x1b152, 0x1b155, 0x1b155,
  0x1b164, 0x1b167, 0x1b170, 0x1b2fb, 0x1d300, 0x1d356, 0x1d360, 0x1d376, 0x1f004, 0x1f004, 0x1f0cf,
  0x1f0cf, 0x1f18e, 0x1f18e, 0x1f191, 0x1f19a, 0x1f200, 0x1f202, 0x1f210, 0x1f23b, 0x1f240, 0x1f248,
  0x1f250, 0x1f251, 0x1f260, 0x1f265, 0x1f300, 0x1f320, 0x1f32d, 0x1f335, 0x1f337, 0x1f37c, 0x1f37e,
  0x1f393, 0x1f3a0, 0x1f3ca, 0x1f3cf, 0x1f3d3, 0x1f3e0, 0x1f3f0, 0x1f3f4, 0x1f3f4, 0x1f3f8, 0x1f43e,
  0x1f440, 0x1f440, 0x1f442, 0x1f4fc, 0x1f4ff, 0x1f53d, 0x1f54b, 0x1f54e, 0x1f550, 0x1f567, 0x1f57a,
  0x1f57a, 0x1f595, 0x1f596, 0x1f5a4, 0x1f5a4, 0x1f5fb, 0x1f64f, 0x1f680, 0x1f6c5, 0x1f6cc, 0x1f6cc,
  0x1f6d0, 0x1f6d2, 0x1f6d5, 0x1f6d8, 0x1f6dc, 0x1f6df, 0x1f6eb, 0x1f6ec, 0x1f6f4, 0x1f6fc, 0x1f7e0,
  0x1f7eb, 0x1f7f0, 0x1f7f0, 0x1f90c, 0x1f93a, 0x1f93c, 0x1f945, 0x1f947, 0x1f9ff, 0x1fa70, 0x1fa7c,
  0x1fa80, 0x1fa8a, 0x1fa8e, 0x1fac6, 0x1fac8, 0x1fac8, 0x1facd, 0x1fadc, 0x1fadf, 0x1faea, 0x1faef,
  0x1faf8, 0x20000, 0x2fffd, 0x30000, 0x3fffd,
]);

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ZERO_WIDTH_RE = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Mark}\p{Surrogate}]+$/u;
const LEADING_NON_PRINTING_RE =
  /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/u;
const NON_PRINTING_CHAR_RE =
  /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]$/u;
const MARK_CHAR_RE = /^\p{Mark}$/u;
const SPACING_MARK_CHAR_RE = /^\p{Spacing_Mark}$/u;
const LEGACY_SPACING_EXCEPTIONS = new Set([
  0x065f, 0x0f7f, 0x102b, 0x102c, 0x1031, 0x1033, 0x1034, 0x1035, 0x1038, 0x103a, 0x103b, 0x103c,
  0x103d, 0x103e,
]);

function isTerminalSpacingMarkChar(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp === 0x1734 || cp === 0x302e || cp === 0x302f) return false;
  return LEGACY_SPACING_EXCEPTIONS.has(cp) || SPACING_MARK_CHAR_RE.test(ch);
}

function isAllTerminalSpacingMarks(segment: string): boolean {
  if (segment.length === 0) return false;
  for (const ch of segment) {
    if (!isTerminalSpacingMarkChar(ch)) return false;
  }
  return true;
}
const RGI_EMOJI_RE: RegExp = (() => {
  try {
    const unicodeSetsFlag = "v";
    return new RegExp("^\\p{RGI_Emoji}$", unicodeSetsFlag);
  } catch {
    return /\p{Extended_Pictographic}/u;
  }
})();
const C0_C1_CONTROL_RE = /\p{Control}+/gu;
const WIDTH_CACHE_MAX = 512;
const widthCache = new Map<string, number>();

export function shortenHomePath(rawPath: string): string {
  const home = process.env.HOME?.trim() || os.homedir();
  if (rawPath === home) return "~";
  return rawPath.startsWith(`${home}/`) ? `~/${rawPath.slice(home.length + 1)}` : rawPath;
}

function eastAsianCodePointWidth(cp: number): number {
  if (cp >= 0x3250 && cp <= 0xa48c) return 2;
  if (cp < 0x1100 || cp > 0x3fffd) return 1;
  let lo = 0;
  let hi = (EAST_ASIAN_WIDE_RANGES.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = EAST_ASIAN_WIDE_RANGES[mid * 2]!;
    const end = EAST_ASIAN_WIDE_RANGES[mid * 2 + 1]!;
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > end) {
      lo = mid + 1;
    } else {
      return 2;
    }
  }
  return 1;
}

function couldBeEmoji(segment: string): boolean {
  const cp = segment.codePointAt(0) ?? 0;
  return (
    (cp >= 0x1f000 && cp <= 0x1fbff) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2b50 && cp <= 0x2b55) ||
    segment.includes("\uFE0F") ||
    segment.length > 2
  );
}

function graphemeCellWidth(segment: string): number {
  if (segment.length === 1) {
    const code = segment.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
    if (code === 0x09) return 3;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  }
  if (isAllTerminalSpacingMarks(segment)) {
    return [...segment].length;
  }
  if (ZERO_WIDTH_RE.test(segment)) {
    return 0;
  }
  if (couldBeEmoji(segment) && RGI_EMOJI_RE.test(segment)) {
    return 2;
  }
  const base = segment.replace(LEADING_NON_PRINTING_RE, "");
  const cp = base.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2;

  let width = eastAsianCodePointWidth(cp);
  let followsMark = false;
  const chars = [...base];
  for (const ch of chars.slice(1)) {
    if (isTerminalSpacingMarkChar(ch)) {
      width += 1;
      followsMark = false;
    } else if (MARK_CHAR_RE.test(ch)) {
      followsMark = true;
    } else if (!NON_PRINTING_CHAR_RE.test(ch)) {
      const c = ch.codePointAt(0) ?? 0;
      if (followsMark || (c >= 0xff00 && c <= 0xffef)) {
        width += eastAsianCodePointWidth(c);
      } else if (c === 0x0e33 || c === 0x0eb3) {
        width += 1;
      }
      followsMark = false;
    }
  }
  return width;
}

// Exact lexical match with `@earendil-works/pi-tui@1.9.0` `ansiCodeLength()`:
// only CSI `m/G/K/H/J` and terminated OSC `]` / APC `_` count as zero-width sequences;
// unterminated or other ESC sequences return 0 so visible-width counting never under-estimates.
function ansiSequenceLength(str: string, pos: number): number {
  if (str.charCodeAt(pos) !== 0x1b || pos + 1 >= str.length) return 0;
  const next = str.charCodeAt(pos + 1);
  // CSI: ESC [ ... m (0x6d), G (0x47), K (0x4b), H (0x48), J (0x4a)
  if (next === 0x5b) {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) {
        return j + 1 - pos;
      }
    }
    return 0;
  }
  // OSC (`]`) or APC (`_`): terminated by BEL (0x07) or ST (`ESC \`)
  if (next === 0x5d || next === 0x5f) {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x07) return j + 1 - pos;
      if (c === 0x1b && j + 1 < str.length && str.charCodeAt(j + 1) === 0x5c) {
        return j + 2 - pos;
      }
    }
    return 0;
  }
  return 0;
}

function asciiVisibleWidth(str: string): number {
  let width = 0;
  let i = 0;
  while (i < str.length) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      width++;
      i++;
    } else if (code === 0x09) {
      width += 3;
      i++;
    } else if (code === 0x1b) {
      const len = ansiSequenceLength(str, i);
      if (len === 0) return -1;
      i += len;
    } else {
      return -1;
    }
  }
  return width;
}

function stripTerminalSequences(str: string): string {
  if (!str.includes("\x1b")) return str;
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str.charCodeAt(i) === 0x1b) {
      const len = ansiSequenceLength(str, i);
      if (len > 0) {
        i += len;
        continue;
      }
    }
    out += str[i];
    i++;
  }
  return out;
}

function sanitizePlainInlineText(str: string): string {
  if (!str) return "";
  return stripTerminalSequences(str).replace(/\t/g, "   ").replace(C0_C1_CONTROL_RE, " ");
}

function expandTabsOutsideAnsi(str: string): string {
  if (!str.includes("\t")) return str;
  if (!str.includes("\x1b")) return str.replace(/\t/g, "   ");
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str.charCodeAt(i) === 0x1b) {
      const len = ansiSequenceLength(str, i);
      if (len > 0) {
        out += str.slice(i, i + len);
        i += len;
        continue;
      }
    }
    out += str.charCodeAt(i) === 0x09 ? "   " : str[i];
    i++;
  }
  return out;
}

function getActiveOsc8Close(prefix: string): string {
  if (!prefix.includes("\x1b]8;")) return "";
  let activeTerminator: string | null = null;
  let i = 0;
  while (i < prefix.length) {
    if (prefix.charCodeAt(i) === 0x1b) {
      const len = ansiSequenceLength(prefix, i);
      if (len > 0) {
        const seq = prefix.slice(i, i + len);
        if (seq.startsWith("\x1b]8;")) {
          const term = seq.endsWith("\x07") ? "\x07" : "\x1b\\";
          const body = seq.slice(4, term === "\x07" ? -1 : -2);
          const sep = body.indexOf(";");
          if (sep !== -1) {
            const url = body.slice(sep + 1);
            activeTerminator = url.length > 0 ? term : null;
          }
        }
        i += len;
        continue;
      }
    }
    i++;
  }
  return activeTerminator ? `\x1b]8;;${activeTerminator}` : "";
}

export function visibleCellWidth(str: string): number {
  if (str.length === 0) return 0;
  const asciiW = asciiVisibleWidth(str);
  if (asciiW !== -1) return asciiW;
  const cached = widthCache.get(str);
  if (cached !== undefined) return cached;
  const normalized = expandTabsOutsideAnsi(str);
  const clean = stripTerminalSequences(normalized);
  let w = 0;
  for (const { segment } of graphemeSegmenter.segment(clean)) {
    w += graphemeCellWidth(segment);
  }
  if (widthCache.size >= WIDTH_CACHE_MAX) {
    const first = widthCache.keys().next().value;
    if (first !== undefined) widthCache.delete(first);
  }
  widthCache.set(str, w);
  return w;
}

export function middleEllipsisPath(shortPath: string, maxCols: number, minCols = 12): string {
  if (maxCols <= 0) return "";
  const clean = sanitizePlainInlineText(shortPath);
  if (visibleCellWidth(clean) <= maxCols) return clean;
  if (maxCols < minCols) return "";
  if (maxCols === 1) return "…";

  const units: Array<{ readonly seg: string; readonly w: number }> = [];
  for (const { segment } of graphemeSegmenter.segment(clean)) {
    const w = graphemeCellWidth(segment);
    if (w > 0 || units.length > 0) {
      units.push({ seg: segment, w });
    }
  }

  const budget = maxCols - 1; // reserve 1 cell for `…`
  const minTail = budget >= 11 ? 9 : Math.max(1, Math.floor(budget / 2));
  const targetTail = Math.min(budget, Math.max(minTail, Math.floor(budget * 0.6)));

  const tailSegs: string[] = [];
  let tailW = 0;
  for (let i = units.length - 1; i >= 0; i--) {
    const u = units[i]!;
    if (tailW + u.w > targetTail) break;
    tailSegs.push(u.seg);
    tailW += u.w;
  }
  tailSegs.reverse();

  const headBudget = Math.max(0, budget - tailW);
  let head = "";
  let headW = 0;
  for (let i = 0; i < units.length - tailSegs.length; i++) {
    const u = units[i]!;
    if (headW + u.w > headBudget) break;
    head += u.seg;
    headW += u.w;
  }

  return `${head}…${tailSegs.join("")}`;
}

function wrapPlainLine(line: string, maxCols: number): string[] {
  if (maxCols <= 0) return [];
  const clean = sanitizePlainInlineText(line.replace(/\r/g, ""));
  if (clean.length === 0) return [""];
  if (visibleCellWidth(clean) <= maxCols) return [clean];
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const { segment } of graphemeSegmenter.segment(clean)) {
    const cw = graphemeCellWidth(segment);
    if (cw > maxCols) {
      if (cur.length > 0) {
        out.push(cur);
        cur = "";
        curW = 0;
      }
      out.push("…".slice(0, maxCols));
      continue;
    }
    if (curW + cw > maxCols && cur.length > 0) {
      out.push(cur);
      cur = segment;
      curW = cw;
    } else {
      cur += segment;
      curW += cw;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function clipAnsiLine(ansiLine: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  const normalized = expandTabsOutsideAnsi(ansiLine);
  if (visibleCellWidth(normalized) <= maxCols) return normalized;
  if (maxCols === 1) return "…";

  let out = "";
  let w = 0;
  let i = 0;
  let sawAnsi = false;
  let pendingAnsi = "";

  while (i < normalized.length) {
    if (normalized.charCodeAt(i) === 0x1b) {
      const len = ansiSequenceLength(normalized, i);
      if (len > 0) {
        sawAnsi = true;
        pendingAnsi += normalized.slice(i, i + len);
        i += len;
        continue;
      }
    }
    let end = i;
    while (end < normalized.length) {
      if (normalized.charCodeAt(end) === 0x1b && ansiSequenceLength(normalized, end) > 0) {
        break;
      }
      end++;
    }
    let stopped = false;
    for (const { segment } of graphemeSegmenter.segment(normalized.slice(i, end))) {
      const cw = graphemeCellWidth(segment);
      if (w + cw + 1 > maxCols) {
        stopped = true;
        break;
      }
      if (pendingAnsi) {
        out += pendingAnsi;
        pendingAnsi = "";
      }
      out += segment;
      w += cw;
    }
    if (stopped) break;
    i = end;
  }
  // Guard rare styled-mid-grapheme splits (e.g. base char + SGR + VS16) so full stripped width never exceeds `maxCols - 1`
  while (out.length > 0 && visibleCellWidth(out) + 1 > maxCols) {
    const cps = [...out];
    cps.pop();
    out = cps.join("");
  }
  // Reset foreground/intensity only (never `\x1b[0m`, which would clear outer Box background fills).
  const osc8Close = sawAnsi ? getActiveOsc8Close(out) : "";
  const safeReset = sawAnsi ? "\x1b[22m\x1b[23m\x1b[24m\x1b[27m\x1b[29m\x1b[39m" : "";
  return `${out}${osc8Close}${safeReset}…`;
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
      if (width <= 0) return [];
      const safeW = width;
      const effPadX = Math.min(padX, Math.max(0, Math.floor((safeW - 1) / 2)));
      const contentW = Math.max(1, safeW - effPadX * 2);
      const left = " ".repeat(effPadX);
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
  const safeName = sanitizePlainInlineText(name);
  const safeStage = sanitizePlainInlineText(stage);
  return makeShadedBox(
    "toolPendingBg",
    1,
    () => [
      `${theme.fg("customMessageLabel", `\x1b[1m${tag}\x1b[22m `)}${theme.fg("customMessageText", safeName)}${theme.fg("dim", ` · ${safeStage} (Esc to cancel)`)}`,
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
          const safeName = sanitizePlainInlineText(e.name);
          const headPlain = `${tag} ${safeName}`;
          const hintPlain = idx === 0 ? ` (${expandKey} to expand)` : "";
          const budget = contentW - visibleCellWidth(headPlain) - visibleCellWidth(hintPlain) - 1;
          const fitPath = e.filePath ? middleEllipsisPath(shortenHomePath(e.filePath), budget) : "";
          const head = `${theme.fg("customMessageLabel", `\x1b[1m${tag}\x1b[22m `)}${theme.fg("customMessageText", safeName)}`;
          const loc = fitPath ? theme.fg("dim", ` ${fitPath}`) : "";
          const hint = hintPlain ? theme.fg("dim", hintPlain) : "";
          return `${head}${loc}${hint}`;
        });
      }
      const headerRows = entries.map((e) => {
        const target = sanitizePlainInlineText(shortenHomePath(e.filePath || e.name));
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
  renderCall(
    args: { name?: string; files?: ReadonlyArray<string> } | undefined,
    theme: PiTheme,
    context?: ToolRenderContext,
  ): PiComponent {
    const cleanedName = typeof args?.name === "string" ? sanitizePlainInlineText(args.name) : "";
    const rawName = cleanedName.trim().length > 0 ? cleanedName : "…";
    const validFiles = Array.isArray(args?.files)
      ? args.files
          .filter((f): f is string => typeof f === "string")
          .map((f) => sanitizePlainInlineText(f).trim())
          .filter((f) => f.length > 0)
      : [];
    const filesSuffix =
      validFiles.length === 1
        ? ` (+${validFiles[0]})`
        : validFiles.length > 1
          ? ` (+${validFiles.length} files)`
          : "";
    const displayTarget = `${rawName}${filesSuffix}`;
    const expandKey = context?.keyText ? context.keyText("app.tools.expand") : "ctrl+o";
    const line = context?.expanded
      ? `${theme.fg("toolTitle", theme.bold("read skill"))} ${theme.fg("accent", displayTarget)}`
      : `${theme.fg("customMessageLabel", "\x1b[1m[skill]\x1b[22m ")}${theme.fg("customMessageText", displayTarget)}${theme.fg("dim", ` (${expandKey} to expand)`)}`;
    return {
      invalidate() {},
      render(width: number): string[] {
        if (width <= 0) return [];
        return [clipAnsiLine(line, width)];
      },
    };
  },
  renderResult(
    result: { content: Array<{ type: string; text?: string }>; details?: unknown },
    options: { expanded: boolean; isPartial?: boolean },
    theme: PiTheme,
    context?: ToolRenderContext,
  ): PiComponent {
    const dir = (result.details as { storeDir?: string } | undefined)?.storeDir;
    const raw = result.content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text!)
      .join("\n");
    const colorToken = context?.isError ? "error" : "toolOutput";
    const expandKey = context?.keyText ? context.keyText("app.tools.expand") : "ctrl+o";

    if (!options.expanded) {
      if (dir) {
        const shortFile = shortenHomePath(nodePath.join(dir, "SKILL.md"));
        return {
          invalidate() {},
          render(width: number): string[] {
            if (width <= 0) return [];
            return [theme.fg("dim", middleEllipsisPath(shortFile, width, 1))];
          },
        };
      }
      const trimmed = raw.trim();
      if (!trimmed) {
        return { invalidate() {}, render: () => [] };
      }
      return {
        invalidate() {},
        render(width: number): string[] {
          if (width <= 0) return [];
          const wrapped = trimmed.split("\n").flatMap((l) => wrapPlainLine(l, width));
          const previewLimit = 3;
          if (wrapped.length <= previewLimit) {
            return wrapped.map((l) => theme.fg(colorToken, l));
          }
          const head = wrapped.slice(0, previewLimit).map((l) => theme.fg(colorToken, l));
          const moreHint = clipAnsiLine(
            theme.fg(
              "dim",
              `… (${wrapped.length - previewLimit} more lines, ${expandKey} to expand)`,
            ),
            width,
          );
          return [...head, moreHint];
        },
      };
    }

    let cachedWidth = -1;
    let cachedRows: string[] | null = null;
    return {
      invalidate() {
        cachedWidth = -1;
        cachedRows = null;
      },
      render(width: number): string[] {
        if (width <= 0) return [];
        if (!raw) return [];
        if (cachedRows && cachedWidth === width) return cachedRows;
        cachedWidth = width;
        cachedRows = raw
          .split("\n")
          .flatMap((l) => wrapPlainLine(l, width))
          .map((l) => theme.fg(colorToken, l));
        return cachedRows;
      },
    };
  },
};
