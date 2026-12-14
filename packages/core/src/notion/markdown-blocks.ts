import { StoreError } from "../domain/errors.ts";
import { UPSTREAM_FILES_PAGE_TITLE } from "../domain/models.ts";
import { inferCodeLanguage, normalizeUuid, parseSkillFrontmatter } from "../domain/policy.ts";

export interface NotionRichText {
  readonly type: "text";
  readonly plain_text?: string;
  readonly href?: string | null;
  readonly text: {
    readonly content: string;
    readonly link?: { readonly url: string } | null;
  };
  readonly annotations?: {
    readonly bold?: boolean;
    readonly italic?: boolean;
    readonly strikethrough?: boolean;
    readonly underline?: boolean;
    readonly code?: boolean;
    readonly color?: string;
  };
}

export type NotionBlock = Record<string, any>;

const MAX_RICH_TEXT_CHARS = 1800;
const MAX_RICH_TEXT_ITEMS = 95;
export const MAX_INLINE_BINARY_BYTES = 200 * 1024;
export const MAX_INLINE_TEXT_BYTES = 512 * 1024;
export const BINARY_BASE64_CAPTION = "ntn-binary-base64";
export const TEXT_CODE_CAPTION = "ntn-text";
export const NTN_BINARY_TEXT_PREFIX = "ntn-binary-base64:";

export function isBinaryPayload(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return true;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

export function encodeSupportingFilePayload(bytes: Uint8Array, filePath: string): string {
  if (isBinaryPayload(bytes)) {
    if (bytes.byteLength > MAX_INLINE_BINARY_BYTES) {
      throw new StoreError({
        path: filePath,
        message: `Binary file '${filePath}' (${bytes.byteLength} bytes) exceeds the 200 KB inline Notion limit. Host this skill in a Git Source or set External URL + SHA256 on the Files row.`,
      });
    }
    return `${NTN_BINARY_TEXT_PREFIX}${Buffer.from(bytes).toString("base64")}`;
  }
  if (bytes.byteLength > MAX_INLINE_TEXT_BYTES) {
    throw new StoreError({
      path: filePath,
      message: `Text file '${filePath}' (${bytes.byteLength} bytes) exceeds the 512 KB inline Notion limit. Host this skill in a Git Source or set External URL + SHA256 on the Files row.`,
    });
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function decodeSupportingFilePayload(encodedText: string): Uint8Array {
  if (encodedText.startsWith(NTN_BINARY_TEXT_PREFIX)) {
    const b64 = encodedText.slice(NTN_BINARY_TEXT_PREFIX.length).replace(/\s+/g, "");
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  return new TextEncoder().encode(encodedText);
}

export function binaryBase64ToBlocks(base64Content: string): NotionBlock[] {
  const cleanB64 = base64Content.replace(/\s+/g, "");
  const allChunks = chunkText(cleanB64, MAX_RICH_TEXT_CHARS);
  const caption = [{ type: "text", text: { content: BINARY_BASE64_CAPTION, link: null } }];
  if (allChunks.length === 0) {
    return [
      {
        object: "block",
        type: "code",
        code: { language: "plain text", caption, rich_text: [] },
      },
    ];
  }
  const blocks: NotionBlock[] = [];
  for (let i = 0; i < allChunks.length; i += MAX_RICH_TEXT_ITEMS) {
    const slice = allChunks.slice(i, i + MAX_RICH_TEXT_ITEMS);
    blocks.push({
      object: "block",
      type: "code",
      code: {
        language: "plain text",
        caption,
        rich_text: slice.map((c) => ({ type: "text", text: { content: c, link: null } })),
      },
    });
  }
  return blocks;
}

export function chunkText(text: string, maxLen = MAX_RICH_TEXT_CHARS): string[] {
  if (!Number.isInteger(maxLen) || maxLen < 1) {
    throw new RangeError(`chunkText maxLen must be a positive integer, got ${maxLen}`);
  }
  if (text.length === 0) return [];
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + maxLen);
    if (end < text.length && end - i > 1) {
      const prev = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        end -= 1;
      }
    }
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}

export function inlineMarkdownToRichText(line: string): NotionRichText[] {
  if (!line) return [];
  const items: NotionRichText[] = [];
  const tokenRe = /(\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*([^*]+)\*)/g;
  let lastIndex = 0;

  const pushPlain = (plain: string) => {
    for (const part of chunkText(plain)) {
      items.push({ type: "text", text: { content: part, link: null } });
    }
  };

  for (const match of line.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      pushPlain(line.slice(lastIndex, idx));
    }
    if (match[2] !== undefined) {
      for (const part of chunkText(match[2])) {
        items.push({
          type: "text",
          text: { content: part, link: null },
          annotations: { bold: true },
        });
      }
    } else if (match[3] !== undefined) {
      for (const part of chunkText(match[3])) {
        items.push({
          type: "text",
          text: { content: part, link: null },
          annotations: { code: true },
        });
      }
    } else if (match[4] !== undefined && match[5] !== undefined) {
      for (const part of chunkText(match[4])) {
        items.push({
          type: "text",
          text: { content: part, link: { url: match[5] } },
        });
      }
    } else if (match[6] !== undefined) {
      for (const part of chunkText(match[6])) {
        items.push({
          type: "text",
          text: { content: part, link: null },
          annotations: { italic: true },
        });
      }
    }
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < line.length) {
    pushPlain(line.slice(lastIndex));
  }
  return items.slice(0, MAX_RICH_TEXT_ITEMS);
}

export function richTextToInlineMarkdown(richText: ReadonlyArray<any> | undefined): string {
  if (!richText || richText.length === 0) return "";
  return richText
    .map((item) => {
      const raw: string = item.plain_text ?? item.text?.content ?? "";
      if (!raw) return "";
      const ann = item.annotations ?? {};
      const href: string | null = item.href ?? item.text?.link?.url ?? null;
      let out = raw;
      if (ann.code) {
        out = `\`${out}\``;
      } else {
        if (ann.bold) out = `**${out}**`;
        if (ann.italic) out = `*${out}*`;
        if (ann.strikethrough) out = `~~${out}~~`;
      }
      if (href && /^https?:\/\//.test(href)) {
        out = `[${out}](${href})`;
      }
      return out;
    })
    .join("");
}

export function richTextToPlain(richText: ReadonlyArray<any> | undefined): string {
  if (!richText || richText.length === 0) return "";
  return richText.map((r) => r.plain_text ?? r.text?.content ?? "").join("");
}

function longestBacktickRun(s: string): number {
  let max = 0;
  for (const m of s.matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return max;
}

export function codeContentToBlocks(content: string, filePath: string): NotionBlock[] {
  const language = normalizeNotionCodeLang(inferCodeLanguage(filePath));
  const caption = [{ type: "text", text: { content: TEXT_CODE_CAPTION, link: null } }];
  const allChunks = chunkText(content, MAX_RICH_TEXT_CHARS);
  if (allChunks.length === 0) {
    return [
      {
        object: "block",
        type: "code",
        code: { language, caption, rich_text: [] },
      },
    ];
  }
  const blocks: NotionBlock[] = [];
  for (let i = 0; i < allChunks.length; i += MAX_RICH_TEXT_ITEMS) {
    const slice = allChunks.slice(i, i + MAX_RICH_TEXT_ITEMS);
    blocks.push({
      object: "block",
      type: "code",
      code: {
        language,
        caption,
        rich_text: slice.map((c) => ({ type: "text", text: { content: c, link: null } })),
      },
    });
  }
  return blocks;
}

/**
 * Strip authoritative `name`/`description` before saving to Notion `Skills` page body so the Notion UI stays clean,
 * while preserving any custom frontmatter keys (e.g. `disable-model-invocation: true`).
 */
export function prepareSkillMarkdownForNotionBody(skillMarkdown: string): {
  readonly cleanNotionMarkdown: string;
  readonly extractedDescription?: string;
} {
  const parsed = parseSkillFrontmatter(skillMarkdown);
  if (!parsed.hasFrontmatter) {
    return { cleanNotionMarkdown: skillMarkdown.replace(/\r\n/g, "\n").trim() };
  }
  const cleanNotionMarkdown =
    parsed.extraLines.length > 0
      ? `---\n${parsed.extraLines.join("\n")}\n---\n\n${parsed.body.trim()}`
      : parsed.body.trim();
  return {
    cleanNotionMarkdown,
    ...(parsed.description !== undefined ? { extractedDescription: parsed.description } : {}),
  };
}

export function markdownToBlocks(markdown: string): NotionBlock[] {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: NotionBlock[] = [];
  let i = 0;

  // Preserve custom frontmatter (if any) as a YAML code block at top or paragraph?
  // Wait: if extra frontmatter exists (`---\ndisable-model-invocation: true\n---`), store as yaml code or literal?
  // Storing extra frontmatter as a top `yaml` code block with caption `ntn-frontmatter` guarantees 100% lossless roundtrip without Notion turning `---` into a divider!
  if (lines[0] === "---") {
    const endIdx = lines.indexOf("---", 1);
    if (endIdx > 0) {
      const fmContent = lines.slice(1, endIdx).join("\n").trim();
      if (fmContent.length > 0) {
        blocks.push({
          object: "block",
          type: "code",
          code: {
            language: "yaml",
            caption: [{ type: "text", text: { content: "ntn-frontmatter", link: null } }],
            rich_text: chunkText(fmContent).map((c) => ({
              type: "text",
              text: { content: c, link: null },
            })),
          },
        });
      }
      i = endIdx + 1;
    }
  }

  // Track active top-level list parent so indented sub-list items attach to `[type].children`.
  // Notion API block creation allows at most 2 nesting levels (request children -> block.children),
  // so deeper levels (> 2) safely flatten into the deepest permitted children array (capped at 95).
  let activeListParent: {
    readonly indent: number;
    readonly type: "bulleted_list_item" | "numbered_list_item" | "to_do";
    readonly block: NotionBlock;
  } | null = null;

  const computeLeadingIndent = (rawLine: string): number => {
    let cols = 0;
    for (let k = 0; k < rawLine.length; k++) {
      const ch = rawLine[k];
      if (ch === " ") cols += 1;
      else if (ch === "\t") cols += 2;
      else break;
    }
    return cols;
  };

  const pushListItemBlock = (
    indent: number,
    type: "bulleted_list_item" | "numbered_list_item" | "to_do",
    block: NotionBlock,
  ): void => {
    if (activeListParent && indent > activeListParent.indent) {
      const parentPayload = activeListParent.block[activeListParent.type] as {
        children?: NotionBlock[];
      };
      if (!parentPayload.children) {
        parentPayload.children = [];
      }
      if (parentPayload.children.length < 95) {
        parentPayload.children.push(block);
        return;
      }
    }
    blocks.push(block);
    activeListParent = { indent, type, block };
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Fenced code block (3+ backticks)
    const fenceMatch = line.match(/^(`{3,})([^\s`]*)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const rawLang = (fenceMatch[2] || "plain text").toLowerCase();
      const validLang = normalizeNotionCodeLang(rawLang);
      i++;
      const codeLines: string[] = [];
      while (i < lines.length) {
        const cl = lines[i]!;
        if (new RegExp(`^${fence}\\s*$`).test(cl)) {
          i++;
          break;
        }
        codeLines.push(cl);
        i++;
      }
      const codeText = codeLines.join("\n");
      activeListParent = null;
      const chunks = chunkText(codeText);
      for (let c = 0; c < Math.max(1, chunks.length); c += MAX_RICH_TEXT_ITEMS) {
        const slice = chunks.slice(c, c + MAX_RICH_TEXT_ITEMS);
        blocks.push({
          object: "block",
          type: "code",
          code: {
            language: validLang,
            rich_text: slice.map((part) => ({
              type: "text",
              text: { content: part, link: null },
            })),
          },
        });
      }
      continue;
    }

    // Divider
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      activeListParent = null;
      blocks.push({ object: "block", type: "divider", divider: {} });
      i++;
      continue;
    }

    // Headings
    const hMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (hMatch) {
      const depth = Math.min(3, hMatch[1]!.length) as 1 | 2 | 3;
      const key = `heading_${depth}`;
      activeListParent = null;
      blocks.push({
        object: "block",
        type: key,
        [key]: { rich_text: inlineMarkdownToRichText(hMatch[2]!) },
      });
      i++;
      continue;
    }

    // GFM pipe table
    if (
      line.trim().startsWith("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
    ) {
      const parseRow = (rowLine: string): string[] => {
        const trimmed = rowLine.trim().replace(/^\|/, "").replace(/\|$/, "");
        return trimmed.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
      };
      const headers = parseRow(line);
      const width = Math.max(1, headers.length);
      i += 2; // skip header + separator
      const rows: string[][] = [headers];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        const r = parseRow(lines[i]!);
        const normalizedRow = Array.from({ length: width }, (_, col) => r[col] ?? "");
        rows.push(normalizedRow);
        i++;
      }
      activeListParent = null;
      blocks.push({
        object: "block",
        type: "table",
        table: {
          table_width: width,
          has_column_header: true,
          has_row_header: false,
          children: rows.slice(0, 99).map((cells) => ({
            object: "block",
            type: "table_row",
            table_row: {
              cells: cells.map((cellText) => inlineMarkdownToRichText(cellText)),
            },
          })),
        },
      });
      continue;
    }

    // Todo item
    const todoMatch = line.match(/^[ \t]*[-*]\s+\[([ xX])\]\s+(.*)$/);
    if (todoMatch) {
      pushListItemBlock(computeLeadingIndent(line), "to_do", {
        object: "block",
        type: "to_do",
        to_do: {
          checked: todoMatch[1]!.toLowerCase() === "x",
          rich_text: inlineMarkdownToRichText(todoMatch[2]!),
        },
      });
      i++;
      continue;
    }

    // Bulleted list
    const ulMatch = line.match(/^[ \t]*[-*+]\s+(.*)$/);
    if (ulMatch) {
      pushListItemBlock(computeLeadingIndent(line), "bulleted_list_item", {
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: { rich_text: inlineMarkdownToRichText(ulMatch[1]!) },
      });
      i++;
      continue;
    }

    // Numbered list
    const olMatch = line.match(/^[ \t]*\d+\.\s+(.*)$/);
    if (olMatch) {
      pushListItemBlock(computeLeadingIndent(line), "numbered_list_item", {
        object: "block",
        type: "numbered_list_item",
        numbered_list_item: { rich_text: inlineMarkdownToRichText(olMatch[1]!) },
      });
      i++;
      continue;
    }

    // Any non-list block terminates the active list parent context
    activeListParent = null;

    // Quote
    const qMatch = line.match(/^>\s?(.*)$/);
    if (qMatch) {
      const qLines = [qMatch[1]!];
      i++;
      while (i < lines.length && /^>\s?(.*)$/.test(lines[i]!)) {
        qLines.push(lines[i]!.replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({
        object: "block",
        type: "quote",
        quote: { rich_text: inlineMarkdownToRichText(qLines.join("\n")) },
      });
      continue;
    }

    // Paragraph (collect contiguous plain lines)
    const pLines = [line];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(`{3,}|#{1,6}\s|>\s?|(-{3,}|\*{3,}|_{3,})\s*$|\s*[-*+]\s|\s*\d+\.\s|\|)/.test(lines[i]!)
    ) {
      pLines.push(lines[i]!);
      i++;
    }
    blocks.push({
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: inlineMarkdownToRichText(pLines.join("\n")) },
    });
  }

  return blocks;
}

export const VALID_NOTION_LANGS: ReadonlySet<string> = new Set([
  "abap",
  "arduino",
  "bash",
  "basic",
  "c",
  "clojure",
  "coffeescript",
  "c++",
  "c#",
  "css",
  "dart",
  "diff",
  "docker",
  "elixir",
  "elm",
  "erlang",
  "flow",
  "fortran",
  "f#",
  "gherkin",
  "glsl",
  "go",
  "graphql",
  "groovy",
  "haskell",
  "html",
  "java",
  "javascript",
  "json",
  "julia",
  "kotlin",
  "latex",
  "less",
  "lisp",
  "livescript",
  "lua",
  "makefile",
  "markdown",
  "markup",
  "matlab",
  "mermaid",
  "nix",
  "objective-c",
  "ocaml",
  "pascal",
  "perl",
  "php",
  "plain text",
  "powershell",
  "prolog",
  "protobuf",
  "python",
  "r",
  "reason",
  "ruby",
  "rust",
  "sass",
  "scala",
  "scheme",
  "scss",
  "shell",
  "sql",
  "swift",
  "toml",
  "typescript",
  "vb.net",
  "verilog",
  "vhdl",
  "visual basic",
  "webassembly",
  "xml",
  "yaml",
]);

const NOTION_LANG_ALIASES: ReadonlyMap<string, string> = new Map<string, string>([
  ["sh", "shell"],
  ["zsh", "shell"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["py", "python"],
  ["yml", "yaml"],
  ["md", "markdown"],
  ["mdx", "markdown"],
  ["htm", "html"],
  ["svg", "xml"],
  ["txt", "plain text"],
  ["text", "plain text"],
]);

function normalizeNotionCodeLang(lang: string): string {
  const mapped = NOTION_LANG_ALIASES.get(lang) ?? lang;
  return VALID_NOTION_LANGS.has(mapped) ? mapped : "plain text";
}

const CHILD_BEARING_BLOCK_TYPES = new Set([
  "heading_1",
  "heading_2",
  "heading_3",
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "quote",
  "callout",
  "table",
  "toggle",
]);

const SIBLING_CHILDREN_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (true) {
        const cur = nextIdx++;
        if (cur >= items.length) break;
        results[cur] = await fn(items[cur]!);
      }
    }),
  );
  return results;
}

const RECURSIVE_CHILD_BLOCK_TYPES = new Set([
  "heading_1",
  "heading_2",
  "heading_3",
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "quote",
  "callout",
  "toggle",
]);

async function hydrateRemoteBlockChildren(
  blocks: ReadonlyArray<NotionBlock>,
  fetchChildren: (blockId: string) => Promise<ReadonlyArray<NotionBlock>>,
  childrenByBlock: WeakMap<NotionBlock, ReadonlyArray<NotionBlock>>,
): Promise<void> {
  const siblingIds: string[] = [];
  const seenSiblingIds = new Set<string>();
  for (const b of blocks) {
    if (
      b.has_children &&
      typeof b.id === "string" &&
      b.id &&
      CHILD_BEARING_BLOCK_TYPES.has(b.type) &&
      !seenSiblingIds.has(b.id)
    ) {
      seenSiblingIds.add(b.id);
      siblingIds.push(b.id);
    }
  }
  const prefetchedChildren = new Map<string, ReadonlyArray<NotionBlock>>();
  if (siblingIds.length > 0) {
    const fetched = await mapWithConcurrency(
      siblingIds,
      SIBLING_CHILDREN_CONCURRENCY,
      async (id) => ({ id, kids: await fetchChildren(id) }),
    );
    for (const item of fetched) {
      prefetchedChildren.set(item.id, item.kids);
    }
    for (const b of blocks) {
      if (b.has_children && typeof b.id === "string" && prefetchedChildren.has(b.id)) {
        childrenByBlock.set(b, prefetchedChildren.get(b.id)!);
      }
    }
  }
  for (const b of blocks) {
    const t: string = b.type;
    if (!RECURSIVE_CHILD_BLOCK_TYPES.has(t)) continue;
    const kids =
      childrenByBlock.get(b) ??
      (Array.isArray(b[t]?.children) ? (b[t].children as ReadonlyArray<NotionBlock>) : []);
    if (kids.length > 0) {
      await hydrateRemoteBlockChildren(kids, fetchChildren, childrenByBlock);
    }
  }
}

function renderBlocksSync(
  blocks: ReadonlyArray<NotionBlock>,
  indent = "",
  childrenByBlock?: WeakMap<NotionBlock, ReadonlyArray<NotionBlock>>,
): string {
  const getDirectChildren = (b: NotionBlock, blockType: string): ReadonlyArray<NotionBlock> => {
    const hydrated = childrenByBlock?.get(b);
    if (hydrated !== undefined) {
      return hydrated;
    }
    const inlineKids = b[blockType]?.children;
    return Array.isArray(inlineKids) ? (inlineKids as ReadonlyArray<NotionBlock>) : [];
  };

  const sections: string[] = [];
  let numberedIndex = 0;

  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx]!;
    const t: string = b.type;
    if (t !== "numbered_list_item") {
      numberedIndex = 0;
    }

    if (idx === 0 && indent === "" && t === "code") {
      const cap = richTextToPlain(b.code?.caption);
      if (cap === "ntn-frontmatter") {
        const fm = richTextToPlain(b.code?.rich_text).trim();
        if (fm) {
          sections.push(`---\n${fm}\n---`);
          continue;
        }
      }
    }

    if (t === "paragraph") {
      sections.push(`${indent}${richTextToInlineMarkdown(b.paragraph?.rich_text)}`);
    } else if (t === "heading_1" || t === "heading_2" || t === "heading_3") {
      const depth = t === "heading_1" ? "#" : t === "heading_2" ? "##" : "###";
      let text = `${indent}${depth} ${richTextToInlineMarkdown(b[t]?.rich_text)}`;
      const kids = getDirectChildren(b, t);
      if (kids.length > 0) {
        const kidMd = renderBlocksSync(kids, indent, childrenByBlock);
        if (kidMd) text += `\n\n${kidMd}`;
      }
      sections.push(text);
    } else if (t === "bulleted_list_item") {
      let text = `${indent}- ${richTextToInlineMarkdown(b.bulleted_list_item?.rich_text)}`;
      const kids = getDirectChildren(b, t);
      if (kids.length > 0) {
        const kidMd = renderBlocksSync(kids, `${indent}  `, childrenByBlock);
        if (kidMd) text += `\n${kidMd}`;
      }
      sections.push(text);
    } else if (t === "numbered_list_item") {
      numberedIndex++;
      let text = `${indent}${numberedIndex}. ${richTextToInlineMarkdown(b.numbered_list_item?.rich_text)}`;
      const kids = getDirectChildren(b, t);
      if (kids.length > 0) {
        const kidMd = renderBlocksSync(kids, `${indent}   `, childrenByBlock);
        if (kidMd) text += `\n${kidMd}`;
      }
      sections.push(text);
    } else if (t === "to_do") {
      const mark = b.to_do?.checked ? "x" : " ";
      let text = `${indent}- [${mark}] ${richTextToInlineMarkdown(b.to_do?.rich_text)}`;
      const kids = getDirectChildren(b, t);
      if (kids.length > 0) {
        const kidMd = renderBlocksSync(kids, `${indent}  `, childrenByBlock);
        if (kidMd) text += `\n${kidMd}`;
      }
      sections.push(text);
    } else if (t === "quote" || t === "callout") {
      const payload = b[t];
      const raw = richTextToInlineMarkdown(payload?.rich_text);
      let quoted = raw
        .split("\n")
        .map((l) => `${indent}> ${l}`)
        .join("\n");
      const kids = getDirectChildren(b, t);
      if (kids.length > 0) {
        const kidMd = renderBlocksSync(kids, "", childrenByBlock);
        if (kidMd) {
          quoted += `\n${kidMd
            .split("\n")
            .map((l) => `${indent}> ${l}`)
            .join("\n")}`;
        }
      }
      sections.push(quoted);
    } else if (t === "code") {
      if (richTextToPlain(b.code?.caption).trim() === TEXT_CODE_CAPTION) {
        let rawText = richTextToPlain(b.code?.rich_text);
        while (
          idx + 1 < blocks.length &&
          blocks[idx + 1]!.type === "code" &&
          richTextToPlain(blocks[idx + 1]!.code?.caption).trim() === TEXT_CODE_CAPTION
        ) {
          idx++;
          rawText += richTextToPlain(blocks[idx]!.code?.rich_text);
        }
        const trimmedTrailing = rawText.replace(/\n$/, "");
        sections.push(
          indent
            ? trimmedTrailing
                .split("\n")
                .map((l) => `${indent}${l}`)
                .join("\n")
            : trimmedTrailing,
        );
      } else {
        const codeBody = richTextToPlain(b.code?.rich_text);
        const langRaw: string = b.code?.language ?? "";
        const lang = langRaw === "plain text" ? "" : langRaw;
        const fenceLen = Math.max(3, longestBacktickRun(codeBody) + 1);
        const fence = "`".repeat(fenceLen);
        sections.push(`${indent}${fence}${lang}\n${codeBody}\n${indent}${fence}`);
      }
    } else if (t === "divider") {
      sections.push(`${indent}---`);
    } else if (t === "table") {
      const rows = getDirectChildren(b, t);
      const renderedRows: string[] = [];
      rows.forEach((r: NotionBlock, rIdx: number) => {
        const cells: NotionRichText[][] = r.table_row?.cells ?? [];
        const line = `${indent}| ${cells.map((c) => richTextToInlineMarkdown(c).replace(/\|/g, "\\|").replace(/\n/g, "<br>")).join(" | ")} |`;
        renderedRows.push(line);
        if (rIdx === 0) {
          renderedRows.push(`${indent}| ${cells.map(() => "---").join(" | ")} |`);
        }
      });
      if (renderedRows.length > 0) sections.push(renderedRows.join("\n"));
    } else if (t === "toggle") {
      let text = `${indent}- ${richTextToInlineMarkdown(b.toggle?.rich_text)}`;
      const kids = getDirectChildren(b, t);
      if (kids.length > 0) {
        const kidMd = renderBlocksSync(kids, `${indent}  `, childrenByBlock);
        if (kidMd) text += `\n${kidMd}`;
      }
      sections.push(text);
    }
  }

  // Merge adjacent list items cleanly while separating block sections with blank lines
  const out: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    const cur = sections[i]!;
    const prev = i > 0 ? sections[i - 1]! : null;
    const isList = (s: string) => /^\s*([-*]|\d+\.)\s/.test(s);
    if (prev !== null && isList(prev) && isList(cur)) {
      out.push(cur);
    } else if (prev !== null) {
      out.push("", cur);
    } else {
      out.push(cur);
    }
  }
  const joined = out.join("\n").replace(/\n+$/, "");
  return indent === "" ? joined.trim() : joined.replace(/^\n+/, "");
}

export async function renderBlocksToMarkdown(
  blocks: ReadonlyArray<NotionBlock>,
  fetchChildren: (blockId: string) => Promise<ReadonlyArray<NotionBlock>>,
  indent = "",
): Promise<string> {
  const childrenByBlock = new WeakMap<NotionBlock, ReadonlyArray<NotionBlock>>();
  await hydrateRemoteBlockChildren(blocks, fetchChildren, childrenByBlock);
  return renderBlocksSync(blocks, indent, childrenByBlock);
}

/**
 * Symmetric dual-track Notion Markdown equivalence check:
 * strips authoritative `name`/`description` frontmatter on both `leftMd` and `rightMd`,
 * accepting both direct prepared text equality (fast path / FakeNotionBackend) and symmetric Notion block-roundtrip equality
 * (`markdownToBlocks -> renderBlocksToMarkdown`, handling code fence aliases like `sh` -> `shell`, table padding, and blank lines).
 */
export function isNotionMarkdownEquivalent(leftMd: string, rightMd: string): boolean {
  const preparedLeft = prepareSkillMarkdownForNotionBody(leftMd).cleanNotionMarkdown.trim();
  const preparedRight = prepareSkillMarkdownForNotionBody(rightMd).cleanNotionMarkdown.trim();
  if (preparedLeft === preparedRight) {
    return true;
  }
  const renderedLeft = renderBlocksSync(markdownToBlocks(preparedLeft)).trim();
  const renderedRight = renderBlocksSync(markdownToBlocks(preparedRight)).trim();
  return (
    preparedLeft === renderedRight ||
    renderedLeft === preparedRight ||
    renderedLeft === renderedRight
  );
}

export async function extractSkillPageContent(
  topBlocks: ReadonlyArray<NotionBlock>,
  fetchChildren: (blockId: string) => Promise<ReadonlyArray<NotionBlock>>,
): Promise<{ readonly rawMarkdown: string; readonly upstreamFilesPageId: string | null }> {
  let upstreamFilesPageId: string | null = null;
  let bodyBlocks = topBlocks;

  if (
    topBlocks.length > 0 &&
    topBlocks[0]!.type === "child_page" &&
    topBlocks[0]!.child_page?.title === UPSTREAM_FILES_PAGE_TITLE
  ) {
    upstreamFilesPageId = normalizeUuid(topBlocks[0]!.id);
    bodyBlocks = topBlocks.slice(1);
  }

  // Filter out any stray child_page or child_database blocks from SKILL.md body
  const filtered = bodyBlocks.filter((b) => b.type !== "child_page" && b.type !== "child_database");
  const rawMarkdown = await renderBlocksToMarkdown(filtered, fetchChildren);
  return { rawMarkdown, upstreamFilesPageId };
}

function isBlankParagraphBlock(b: NotionBlock): boolean {
  return (
    b.type === "paragraph" &&
    !b.has_children &&
    !(Array.isArray(b.paragraph?.children) && b.paragraph.children.length > 0) &&
    richTextToPlain(b.paragraph?.rich_text).trim() === ""
  );
}

export async function extractSupportingFileContent(
  topBlocks: ReadonlyArray<NotionBlock>,
  filePath: string,
  fetchChildren: (blockId: string) => Promise<ReadonlyArray<NotionBlock>>,
): Promise<string> {
  const nonEmptyBlocks = topBlocks.filter((b) => !isBlankParagraphBlock(b));
  const codeBlocks = nonEmptyBlocks.filter((b) => b.type === "code");
  const binaryBlocks = codeBlocks.filter(
    (b) => richTextToPlain(b.code?.caption).trim() === BINARY_BASE64_CAPTION,
  );
  if (binaryBlocks.length > 0 && binaryBlocks.length === nonEmptyBlocks.length) {
    const b64 = binaryBlocks
      .map((b) => richTextToPlain(b.code?.rich_text))
      .join("")
      .replace(/\s+/g, "");
    return `${NTN_BINARY_TEXT_PREFIX}${b64}`;
  }
  const taggedTextBlocks = codeBlocks.filter(
    (b) => richTextToPlain(b.code?.caption).trim() === TEXT_CODE_CAPTION,
  );
  if (taggedTextBlocks.length > 0 && taggedTextBlocks.length === nonEmptyBlocks.length) {
    return taggedTextBlocks.map((b) => richTextToPlain(b.code?.rich_text)).join("");
  }
  const unmarkedCodeBlocks = codeBlocks.filter(
    (b) => richTextToPlain(b.code?.caption).trim() === "",
  );
  if (
    taggedTextBlocks.length > 0 &&
    taggedTextBlocks.length + unmarkedCodeBlocks.length === nonEmptyBlocks.length
  ) {
    let out = "";
    let prevWasTagged = true;
    for (const b of nonEmptyBlocks) {
      const isTagged = richTextToPlain(b.code?.caption).trim() === TEXT_CODE_CAPTION;
      const piece = richTextToPlain(b.code?.rich_text);
      if (out.length > 0 && (!prevWasTagged || !isTagged) && !out.endsWith("\n")) {
        out += "\n";
      }
      out += piece;
      prevWasTagged = isTagged;
    }
    return out;
  }
  if (
    unmarkedCodeBlocks.length > 0 &&
    unmarkedCodeBlocks.length === nonEmptyBlocks.length &&
    !/\.mdx?$/i.test(filePath)
  ) {
    return unmarkedCodeBlocks.map((b) => richTextToPlain(b.code?.rich_text)).join("");
  }
  const md = await renderBlocksToMarkdown(topBlocks, fetchChildren);
  return md ? `${md}\n` : "";
}
