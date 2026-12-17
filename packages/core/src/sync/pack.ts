import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import * as zlib from "node:zlib";
import { Effect } from "effect";
import {
  type AuthError,
  ConfigError,
  ConflictError,
  type NotFoundError,
  type NotionApiError,
  StoreError,
  type UpstreamError,
} from "../domain/errors.ts";
import type { CatalogEntry } from "../domain/models.ts";
import {
  formatCatalogEntryQualifiedName,
  normalizeSkillSlug,
  resolveEntrySourceInfo,
  sha256Hex,
} from "../domain/policy.ts";
import {
  detectHardcodedStorePathsInFileMap,
  formatHardcodedStorePathWarning,
} from "../edit/skill-dir-scan.ts";
import type { NotionPort } from "../notion/notion-client.ts";
import {
  type StorePaths,
  type StorePort,
  assertTestModeSafeTargetPath,
  resolveHomePath,
} from "../store/store.ts";
import type { UpstreamPort } from "../upstream/upstream.ts";
import { loadSkillCommand } from "./sync-engine.ts";

export type PackArchiveFormat = "zip" | "tar.gz";

export interface SkillLocalPaths {
  readonly storePath: string | null;
  readonly byNamePath: string | null;
  readonly bySourcePath: string | null;
}

export interface PackSkillOptions {
  readonly name: string;
  readonly outPath?: string;
  readonly format?: PackArchiveFormat;
  readonly includeRequires?: boolean;
  readonly refresh?: boolean;
  readonly libraryId?: string;
}

export interface PackSkillResult {
  readonly skillName: string;
  readonly skillSlug: string;
  readonly effectiveRev: string;
  readonly format: PackArchiveFormat;
  readonly archivePath: string;
  readonly fileCount: number;
  readonly byteSize: number;
  readonly sha256: string;
  readonly bundledSkills: ReadonlyArray<string>;
  readonly warnings?: ReadonlyArray<string>;
}

interface ArchiveFileEntry {
  readonly archivePath: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

const INTERNAL_PACK_EXCLUDED_FILES = new Set([
  ".ntn-manifest.json",
  ".ntn-skill.json",
  ".ntn-managed-copy.json",
  ".DS_Store",
]);

const FIXED_ARCHIVE_EPOCH_SEC = Math.floor(Date.UTC(2026, 0, 1, 0, 0, 0) / 1000);
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

let crc32LookupTable: Uint32Array | null = null;
function computeCrc32(bytes: Uint8Array): number {
  const nativeCrc = (zlib as { readonly crc32?: (data: Uint8Array) => number }).crc32;
  if (typeof nativeCrc === "function") {
    return nativeCrc(bytes) >>> 0;
  }
  if (!crc32LookupTable) {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[i] = c >>> 0;
    }
    crc32LookupTable = table;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = crc32LookupTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toSafeArchiveFolderSlug(rawName: string, fallbackSeed: string): string {
  const normalized = normalizeSkillSlug(rawName);
  if (normalized) return normalized;
  const cleaned = Array.from(rawName.trim())
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f || ch === "/" || ch === "\\" || ch === ":" ? "-" : ch;
    })
    .join("")
    .replace(/-+/g, "-")
    .replace(/^\.+$/, "");
  if (cleaned && cleaned !== "." && cleaned !== "..") {
    return cleaned;
  }
  return `skill-${sha256Hex(fallbackSeed || rawName).slice(0, 8)}`;
}

export async function resolveSkillLocalPaths(
  storePaths: StorePaths,
  entry: CatalogEntry,
): Promise<SkillLocalPaths> {
  const candidateStore = entry.materializedPath ?? null;
  const storeExists = candidateStore
    ? await fsp
        .stat(candidateStore)
        .then((st) => st.isDirectory())
        .catch(() => false)
    : false;
  if (!candidateStore || !storeExists) {
    return { storePath: null, byNamePath: null, bySourcePath: null };
  }
  const realStore = await fsp
    .realpath(candidateStore)
    .catch(() => nodePath.resolve(candidateStore));
  const slug = normalizeSkillSlug(entry.name) || entry.name.trim();
  const srcInfo = resolveEntrySourceInfo(entry);
  const candidateByName = nodePath.join(storePaths.byNameRoot, slug);
  const byNameMatches = await fsp
    .realpath(candidateByName)
    .then((rp) => rp === realStore)
    .catch(() => false);

  let bySourcePath: string | null = null;
  const bucketSlug = entry.skillId.startsWith("_router-") ? null : (srcInfo.sourceSlug ?? "native");
  if (bucketSlug) {
    const candidateBySource = nodePath.join(storePaths.bySourceRoot, bucketSlug, slug);
    const bySourceMatches = await fsp
      .realpath(candidateBySource)
      .then((rp) => rp === realStore)
      .catch(() => false);
    if (bySourceMatches) {
      bySourcePath = candidateBySource;
    }
  }

  return {
    storePath: candidateStore,
    byNamePath: byNameMatches ? candidateByName : null,
    bySourcePath,
  };
}

/**
 * Strips machine-local `Requires: foo=/Users/...` hints injected into `store/` SKILL.md
 * so shared archives never leak local filesystem paths. When `portableRequires` is provided
 * (`--with-requires`), rewrites them to portable relative sibling paths (`../<slug>`).
 */
export function sanitizePackedSkillMarkdown(
  markdown: string,
  portableRequireSlugs?: ReadonlyArray<string>,
): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = normalized.match(
    /^(---\n[\s\S]*?\n---\n)(?:\n?Requires: [^\n]*=(?:\/|[A-Za-z]:\\)[^\n]*\n)?([\s\S]*)$/,
  );
  if (!match) return normalized;
  const frontmatter = match[1]!;
  const rest = match[2]!;
  if (portableRequireSlugs && portableRequireSlugs.length > 0) {
    const sorted = [...new Set(portableRequireSlugs)].sort((a, b) => a.localeCompare(b));
    const relPairs = sorted.map((slug) => `${slug}=../${slug}`).join(", ");
    return `${frontmatter}\nRequires: ${relPairs}\n${rest}`;
  }
  return `${frontmatter}${rest}`;
}

async function collectSkillArchiveEntries(args: {
  readonly storeDir: string;
  readonly topFolderSlug: string;
  readonly portableRequireSlugs?: ReadonlyArray<string>;
}): Promise<ReadonlyArray<ArchiveFileEntry>> {
  const rawEntries: ArchiveFileEntry[] = [];

  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const dirents = await fsp.readdir(absDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (INTERNAL_PACK_EXCLUDED_FILES.has(d.name) || d.name.startsWith(".ntn-")) continue;
      const absPath = nodePath.join(absDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const lst = await fsp.lstat(absPath);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        await walk(absPath, relPath);
        continue;
      }
      if (!lst.isFile()) continue;
      let bytes: Uint8Array = await fsp.readFile(absPath);
      if (relPath === "SKILL.md") {
        const cleaned = sanitizePackedSkillMarkdown(
          new TextDecoder().decode(bytes),
          args.portableRequireSlugs,
        );
        bytes = new TextEncoder().encode(cleaned);
      }
      const executable = (lst.mode & 0o111) !== 0 || relPath.toLowerCase().endsWith(".sh");
      rawEntries.push({
        archivePath: `${args.topFolderSlug}/${relPath}`,
        bytes,
        executable,
      });
    }
  };

  await walk(args.storeDir, "");
  rawEntries.sort((a, b) => {
    const aIsMain = a.archivePath === `${args.topFolderSlug}/SKILL.md`;
    const bIsMain = b.archivePath === `${args.topFolderSlug}/SKILL.md`;
    if (aIsMain && !bIsMain) return -1;
    if (!aIsMain && bIsMain) return 1;
    return a.archivePath.localeCompare(b.archivePath);
  });
  return rawEntries;
}

export function buildZipArchive(entries: ReadonlyArray<ArchiveFileEntry>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.archivePath, "utf8");
    const rawBuf = Buffer.from(entry.bytes);
    const crc = computeCrc32(rawBuf);
    const deflated =
      rawBuf.byteLength > 0 ? zlib.deflateRawSync(rawBuf, { level: 9 }) : Buffer.alloc(0);
    const useDeflate = rawBuf.byteLength > 0 && deflated.byteLength < rawBuf.byteLength;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawBuf;

    const localHeader = Buffer.alloc(30 + nameBuf.byteLength);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(rawBuf.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const unixMode = entry.executable ? 0o100755 : 0o100644;
    const extAttr = ((unixMode & 0xffff) << 16) >>> 0;
    const centralHeader = Buffer.alloc(46 + nameBuf.byteLength);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(rawBuf.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(extAttr, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    nameBuf.copy(centralHeader, 46);

    localChunks.push(localHeader, payload);
    centralChunks.push(centralHeader);
    localOffset += localHeader.byteLength + payload.byteLength;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

function writeTarOctal(buf: Buffer, offset: number, width: number, value: number): void {
  const oct = Math.max(0, Math.floor(value))
    .toString(8)
    .padStart(width - 1, "0");
  buf.write(oct.slice(-(width - 1)), offset, width - 1, "ascii");
  buf[offset + width - 1] = 0;
}

function makeUstarHeader(args: {
  readonly name: string;
  readonly mode: number;
  readonly size: number;
  readonly typeflag: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  const asciiName = args.name.replace(/[^\x20-\x7e]/g, "_");
  Buffer.from(asciiName, "ascii").subarray(0, 100).copy(header, 0);
  writeTarOctal(header, 100, 8, args.mode);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, args.size);
  writeTarOctal(header, 136, 12, FIXED_ARCHIVE_EPOCH_SEC);
  header.fill(0x20, 148, 156);
  header[156] = args.typeflag.charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  const chk = sum.toString(8).padStart(6, "0");
  header.write(chk, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function makePaxPathRecord(archivePath: string): Buffer {
  const suffix = ` path=${archivePath}\n`;
  const suffixLen = Buffer.byteLength(suffix, "utf8");
  let totalLen = suffixLen + String(suffixLen).length;
  while (String(totalLen).length + suffixLen !== totalLen) {
    totalLen = suffixLen + String(totalLen).length;
  }
  return Buffer.from(`${totalLen}${suffix}`, "utf8");
}

export function buildTarGzArchive(entries: ReadonlyArray<ArchiveFileEntry>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const pathBytes = Buffer.from(entry.archivePath, "utf8");
    const hasNonAscii = /[^\x20-\x7e]/.test(entry.archivePath);
    if (pathBytes.byteLength > 99 || hasNonAscii) {
      const paxPayload = makePaxPathRecord(entry.archivePath);
      blocks.push(
        makeUstarHeader({
          name: `PaxHeader/${nodePath.posix.basename(entry.archivePath).slice(0, 64)}`,
          mode: 0o644,
          size: paxPayload.byteLength,
          typeflag: "x",
        }),
      );
      blocks.push(paxPayload);
      const paxRem = paxPayload.byteLength % 512;
      if (paxRem !== 0) blocks.push(Buffer.alloc(512 - paxRem, 0));
    }

    const rawBuf = Buffer.from(entry.bytes);
    blocks.push(
      makeUstarHeader({
        name: entry.archivePath,
        mode: entry.executable ? 0o755 : 0o644,
        size: rawBuf.byteLength,
        typeflag: "0",
      }),
    );
    if (rawBuf.byteLength > 0) {
      blocks.push(rawBuf);
      const rem = rawBuf.byteLength % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 });
}

function resolvePackDestination(args: {
  readonly rootSlug: string;
  readonly rawOutPath?: string;
  readonly explicitFormat?: PackArchiveFormat;
  readonly outIsExistingDir: boolean;
}): { readonly format: PackArchiveFormat; readonly archivePath: string } {
  const raw = args.rawOutPath?.trim();
  let inferredFormat: PackArchiveFormat = args.explicitFormat ?? "zip";
  if (!args.explicitFormat && raw) {
    const lower = raw.toLowerCase();
    if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
      inferredFormat = "tar.gz";
    } else if (lower.endsWith(".zip")) {
      inferredFormat = "zip";
    }
  }
  const ext = inferredFormat === "tar.gz" ? "tar.gz" : "zip";
  if (!raw) {
    return {
      format: inferredFormat,
      archivePath: nodePath.resolve(process.cwd(), `${args.rootSlug}.${ext}`),
    };
  }
  const resolved = resolveHomePath(raw);
  const endsWithSep = raw.endsWith("/") || raw.endsWith(nodePath.sep);
  if (args.outIsExistingDir || endsWithSep) {
    return {
      format: inferredFormat,
      archivePath: nodePath.join(resolved, `${args.rootSlug}.${ext}`),
    };
  }
  return {
    format: inferredFormat,
    archivePath: resolved,
  };
}

export function packSkillCommand(
  options: PackSkillOptions,
): Effect.Effect<
  PackSkillResult,
  | AuthError
  | ConfigError
  | ConflictError
  | NotFoundError
  | NotionApiError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const trimmedName = options.name.trim();
    if (!trimmedName) {
      return yield* Effect.fail(
        new ConfigError({ message: "Skill name is required for 'ntn-skills pack <name>'." }),
      );
    }

    const loaded = yield* loadSkillCommand({
      name: trimmedName,
      ...(options.refresh ? { refresh: true } : {}),
      ...(options.libraryId ? { libraryId: options.libraryId } : {}),
    });

    const rootSlug = toSafeArchiveFolderSlug(loaded.entry.name, loaded.entry.skillId);
    const reqEntries = Object.entries(loaded.requiresPaths).map(([reqName, reqStoreDir]) => ({
      name: reqName,
      slug: toSafeArchiveFolderSlug(reqName, `${reqName}:${reqStoreDir}`),
      storeDir: reqStoreDir,
    }));
    reqEntries.sort((a, b) => a.slug.localeCompare(b.slug));

    const includeReqs = Boolean(options.includeRequires && reqEntries.length > 0);
    const portableReqSlugs = includeReqs ? reqEntries.map((r) => r.slug) : undefined;

    const outIsExistingDir = options.outPath?.trim()
      ? yield* Effect.promise(() =>
          fsp
            .stat(resolveHomePath(options.outPath!.trim()))
            .then((st) => st.isDirectory())
            .catch(() => false),
        )
      : false;
    const dest = resolvePackDestination({
      rootSlug,
      ...(options.outPath ? { rawOutPath: options.outPath } : {}),
      ...(options.format ? { explicitFormat: options.format } : {}),
      outIsExistingDir,
    });

    return yield* Effect.tryPromise({
      try: async () => {
        assertTestModeSafeTargetPath(dest.archivePath, "pack-skill");
        const allArchiveEntries: ArchiveFileEntry[] = [];
        const bundledSkills: string[] = [rootSlug];
        const rootFiles = await collectSkillArchiveEntries({
          storeDir: loaded.storeDir,
          topFolderSlug: rootSlug,
          ...(portableReqSlugs ? { portableRequireSlugs: portableReqSlugs } : {}),
        });
        allArchiveEntries.push(...rootFiles);
        const portabilityHits = detectHardcodedStorePathsInFileMap({
          skillName: loaded.entry.name,
          skillId: loaded.entry.skillId,
          files: rootFiles.map((f) => [f.archivePath.slice(rootSlug.length + 1), f.bytes] as const),
        });
        const portabilityWarn = formatHardcodedStorePathWarning(
          formatCatalogEntryQualifiedName(loaded.entry),
          portabilityHits,
        );
        const warnings: string[] = portabilityWarn ? [portabilityWarn] : [];

        if (includeReqs) {
          const seenSlugDirs = new Map<string, string>([[rootSlug, loaded.storeDir]]);
          for (const req of reqEntries) {
            const existingDir = seenSlugDirs.get(req.slug);
            if (existingDir) {
              if (existingDir === req.storeDir) continue;
              throw new ConflictError({
                kind: "duplicate_name",
                message: `Archive folder collision on '${req.slug}' while packing '${loaded.entry.name}' (dependency '${req.name}' maps to the same archive directory as another bundled skill).`,
              });
            }
            seenSlugDirs.set(req.slug, req.storeDir);
            bundledSkills.push(req.slug);
            const reqFiles = await collectSkillArchiveEntries({
              storeDir: req.storeDir,
              topFolderSlug: req.slug,
            });
            allArchiveEntries.push(...reqFiles);
            const reqWarn = formatHardcodedStorePathWarning(
              req.name,
              detectHardcodedStorePathsInFileMap({
                skillName: req.name,
                files: reqFiles.map(
                  (f) => [f.archivePath.slice(req.slug.length + 1), f.bytes] as const,
                ),
              }),
            );
            if (reqWarn && !warnings.includes(reqWarn)) {
              warnings.push(reqWarn);
            }
          }
        }

        const archiveBuf =
          dest.format === "tar.gz"
            ? buildTarGzArchive(allArchiveEntries)
            : buildZipArchive(allArchiveEntries);

        await fsp.mkdir(nodePath.dirname(dest.archivePath), { recursive: true });
        const tmpPath = `${dest.archivePath}.tmp-${process.pid}-${Date.now()}`;
        await fsp.writeFile(tmpPath, archiveBuf);
        await fsp.rename(tmpPath, dest.archivePath);

        return {
          skillName: loaded.entry.name,
          skillSlug: rootSlug,
          effectiveRev: loaded.entry.effectiveRev,
          format: dest.format,
          archivePath: dest.archivePath,
          fileCount: allArchiveEntries.length,
          byteSize: archiveBuf.byteLength,
          sha256: sha256Hex(archiveBuf),
          bundledSkills,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      },
      catch: (err) =>
        err instanceof ConflictError
          ? err
          : new StoreError({
              path: dest.archivePath,
              message: `Failed writing skill archive to '${dest.archivePath}': ${String(err)}`,
            }),
    });
  });
}
