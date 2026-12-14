import * as crypto from "node:crypto";
import * as path from "node:path";
import ts from "typescript";

export interface RepoSourceFile {
  readonly relPath: string;
  readonly content: string;
}

// Allowed internal-only fs.rm / fs.unlink sites (cache, lockfile, or symlink-pointer swaps — never user workdirs/exports)
const ALLOWED_RAW_FS_DELETE_PATHS = new Set<string>([
  "packages/core/src/store/store.ts",
  "packages/core/src/sync/sync-engine.ts",
  "packages/core/src/upstream/upstream.ts",
]);

// Allowed raw Node timer adapters for HTTP socket / child-process abort deadlines (core domain/retry sleeps must use Effect Clock)
const ALLOWED_RAW_SETTIMEOUT_PATHS = new Set<string>([
  "packages/core/src/notion/notion-client.ts",
  "packages/core/src/upstream/upstream.ts",
  "packages/core/src/schedule/scheduler.ts",
  "packages/core/src/store/store.ts",
]);

// SHA-256 digests of forbidden lowercase private/internal org, host, and personal Notion library tokens
const FORBIDDEN_TOKEN_SHA256 = new Set<string>([
  "7ca00396904ceea931c11f8e960d0ca80b3a2f2fb312f9f20c91e6fc1594f2c7",
  "f16ce26520e0393875a991393b2a239e2a45690c64e0eba0152878e33d1b50ef",
  "5ef5a7a7d0d1aa7235659acc2e982d6b8d52fa56cabcccc06a298421d3e6305b",
  "31378e21f7db52b4295bf351f6e9854877e7e1346b9c5262ee7e92f1e8950514",
  "269ceeb4fd492567eaa8b25df5bd7239e9e49fcdd84b12f9678269e0ee0ed253",
  "47dbad983d6c87c88794b4656bce38e243caa2250bd89bd3b81dcbf65cd3fa4c",
  "e2ba41e575105ab6c79048943498fb2f768eb78e3e99824a8e39433e05ca2d42",
  "d7b58ad7ba68a9a838afe80822358601a777f2d87c304c0a30fbbee2ce85e0b3",
  "8534a12cd00c1df26722a4166ef8ede1159d1d090d5aabf8f47606773cf68850",
  "243a0f3481659550d18bf9703bab0ffc5a08c1339d6dee724bbffd86b25d30d2",
  "af7e3717645a264cea66bd43cba7692a3402fcdbd89779086b745b5a053f70a4",
  "d5ce10026d0a74ec2ad3a3c7516de6f302b2c063c41351407608a0cb148cabdc",
  "f5f82abcf9f146909a888fa012ea6bb56c4e317bca126cede3ce8e5cbb3d0821",
]);

const PRIVATE_TAILNET_RE = new RegExp(
  ["\\b[a-z0-9-]+\\.tail[0-9a-f]{4,}", "ts", "net\\b"].join("\\."),
  "i",
);
const SHELL_RM_RF_RE = /\brm\s+(?:-[A-Za-z]*r[A-Za-z]*|--recursive\b)/;
const FS_MODULE_SPECIFIERS = new Set<string>(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const PROCESS_MODULE_SPECIFIERS = new Set<string>(["process", "node:process"]);
const FORBIDDEN_FS_DELETE_METHODS = new Set<string>(["rm", "rmSync", "unlink", "unlinkSync"]);
const DEEP_CORE_SRC_SPEC_RE = /(?:^|\/)core\/src(?:\/|$)|^@ntn-skills\/core\/src(?:\/|$)/;
const DUPLICATE_QUALIFIED_FORMATTER_RE =
  /^(?:format.*Qualified.*(?:Candidate|Entry|Skill|Label|Name)|qualified(?:Entry|Skill|Catalog)(?:Label|Candidate|Name))$/i;

function parseTsAst(relPath: string, content: string): ts.SourceFile {
  return ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
      continue;
    }
    return cur;
  }
}

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
  );
}

function getMemberOrIdentifierName(expr: ts.Expression): string | null {
  const target = unwrapExpr(expr);
  if (ts.isIdentifier(target)) return target.text;
  if (ts.isPropertyAccessExpression(target)) return target.name.text;
  if (
    ts.isElementAccessExpression(target) &&
    target.argumentExpression &&
    ts.isStringLiteralLike(target.argumentExpression)
  ) {
    return target.argumentExpression.text;
  }
  return null;
}

function extractStaticTemplateOrStringText(expr: ts.Expression): string | null {
  const target = unwrapExpr(expr);
  if (ts.isStringLiteralLike(target)) return target.text;
  if (ts.isTemplateExpression(target)) {
    return `${target.head.text}${target.templateSpans.map((s) => `\${...}${s.literal.text}`).join("")}`;
  }
  return null;
}

function isProcessOrBunRoot(expr: ts.Expression): boolean {
  const target = unwrapExpr(expr);
  if (ts.isIdentifier(target)) {
    return target.text === "process" || target.text === "Bun";
  }
  if (ts.isPropertyAccessExpression(target)) {
    const owner = unwrapExpr(target.expression);
    return (
      ts.isIdentifier(owner) &&
      owner.text === "globalThis" &&
      (target.name.text === "process" || target.name.text === "Bun")
    );
  }
  if (
    ts.isElementAccessExpression(target) &&
    target.argumentExpression &&
    ts.isStringLiteralLike(target.argumentExpression)
  ) {
    const owner = unwrapExpr(target.expression);
    return (
      ts.isIdentifier(owner) &&
      owner.text === "globalThis" &&
      (target.argumentExpression.text === "process" || target.argumentExpression.text === "Bun")
    );
  }
  return false;
}

function collectBindingIdentifiers(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (!ts.isOmittedExpression(el)) {
      collectBindingIdentifiers(el.name, out);
    }
  }
}

function collectUnionTypeMembers(sf: ts.SourceFile, node: ts.TypeNode, out: Set<string>): void {
  if (ts.isParenthesizedTypeNode(node)) {
    collectUnionTypeMembers(sf, node.type, out);
    return;
  }
  if (ts.isUnionTypeNode(node)) {
    for (const member of node.types) {
      collectUnionTypeMembers(sf, member, out);
    }
    return;
  }
  const cleaned = node.getText(sf).replace(/\s+/g, " ").trim();
  if (cleaned && cleaned !== "never") {
    out.add(cleaned);
  }
}

function extractEffectErrorUnionFromTypeNode(
  sf: ts.SourceFile,
  typeNode: ts.TypeNode | undefined,
): Set<string> | null {
  if (!typeNode) return null;
  let cur = typeNode;
  while (ts.isParenthesizedTypeNode(cur)) {
    cur = cur.type;
  }
  if (!ts.isTypeReferenceNode(cur)) return null;
  const isEffectQualified =
    ts.isQualifiedName(cur.typeName) &&
    ts.isIdentifier(cur.typeName.left) &&
    cur.typeName.left.text === "Effect" &&
    cur.typeName.right.text === "Effect";
  const isEffectIdent =
    ts.isIdentifier(cur.typeName) &&
    cur.typeName.text === "Effect" &&
    Boolean(cur.typeArguments && cur.typeArguments.length >= 1);
  if (!isEffectQualified && !isEffectIdent) return null;

  const members = new Set<string>();
  const errArg = cur.typeArguments?.[1];
  if (errArg) {
    collectUnionTypeMembers(sf, errArg, members);
  }
  return members;
}

function auditStatementListEffectOverloads(
  relPath: string,
  sf: ts.SourceFile,
  statements: ReadonlyArray<ts.Statement>,
  errors: string[],
): void {
  let idx = 0;
  while (idx < statements.length) {
    const st = statements[idx]!;
    if (ts.isModuleDeclaration(st) && st.body && ts.isModuleBlock(st.body)) {
      auditStatementListEffectOverloads(relPath, sf, st.body.statements, errors);
    } else if (ts.isFunctionDeclaration(st) && st.body) {
      auditStatementListEffectOverloads(relPath, sf, st.body.statements, errors);
    }

    if (!ts.isFunctionDeclaration(st) || !st.name) {
      idx++;
      continue;
    }
    const fnName = st.name.text;
    const group: ts.FunctionDeclaration[] = [st];
    let nextIdx = idx + 1;
    while (nextIdx < statements.length) {
      const candidate = statements[nextIdx]!;
      if (ts.isFunctionDeclaration(candidate) && candidate.name?.text === fnName) {
        group.push(candidate);
        nextIdx++;
      } else {
        break;
      }
    }
    idx = nextIdx;

    const overloads = group.filter((d) => d.body === undefined);
    if (overloads.length === 0) continue;
    const impl = group.find((d) => d.body !== undefined);
    const overloadEffects = overloads.map((ov) => ({
      decl: ov,
      errors: extractEffectErrorUnionFromTypeNode(sf, ov.type),
    }));
    const implErrors = impl ? extractEffectErrorUnionFromTypeNode(sf, impl.type) : null;
    const anyEffect = overloadEffects.some((o) => o.errors !== null) || implErrors !== null;
    if (!anyEffect) continue;

    if (impl && implErrors === null) {
      errors.push(
        `[no-unsound-effect-overload] ${relPath}:${lineOf(sf, impl)} implementation of overloaded Effect function '${fnName}' must explicitly declare ': Effect.Effect<A, E, R>' (Fix: annotate implementation return type to match overload error channels)`,
      );
    }

    const requiredErrors =
      implErrors ??
      new Set<string>(overloadEffects.flatMap((o) => (o.errors ? [...o.errors] : [])));

    for (const { decl: ov, errors: ovErrors } of overloadEffects) {
      if (ovErrors === null) {
        errors.push(
          `[no-unsound-effect-overload] ${relPath}:${lineOf(sf, ov)} overload of Effect function '${fnName}' must return 'Effect.Effect<...>' matching implementation`,
        );
        continue;
      }
      const isZeroArgNarrowing = ov.parameters.length === 0;
      const missing = [...requiredErrors].filter((err) => {
        if (ovErrors.has(err)) return false;
        if (isZeroArgNarrowing && err === "ValidationError") return false;
        return true;
      });
      if (missing.length > 0) {
        errors.push(
          `[no-unsound-effect-overload] ${relPath}:${lineOf(sf, ov)} overload of '${fnName}' omits Effect error type(s) [${missing.join(", ")}] declared by implementation (${[...requiredErrors].join(" | ")})`,
        );
      }
    }
  }
}

function resolveRelativeCoreTsPath(fromRelPath: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const baseDir = path.posix.dirname(fromRelPath);
  const joined = path.posix.normalize(path.posix.join(baseDir, spec));
  if (joined.endsWith(".ts")) return joined;
  if (joined.endsWith(".js")) return `${joined.slice(0, -3)}.ts`;
  if (joined.endsWith(".mjs") || joined.endsWith(".mts")) return `${joined.slice(0, -4)}.ts`;
  return `${joined}.ts`;
}

interface ParsedCorePublicBarrel {
  readonly wildcardModules: ReadonlySet<string>;
  readonly moduleExports: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allExportedSymbols: ReadonlySet<string>;
}

function collectTopLevelExportedNames(sf: ts.SourceFile, out: Set<string>): void {
  for (const st of sf.statements) {
    if (
      (ts.isInterfaceDeclaration(st) ||
        ts.isTypeAliasDeclaration(st) ||
        ts.isFunctionDeclaration(st) ||
        ts.isClassDeclaration(st) ||
        ts.isEnumDeclaration(st)) &&
      hasExportModifier(st) &&
      st.name
    ) {
      out.add(st.name.text);
    } else if (ts.isVariableStatement(st) && hasExportModifier(st)) {
      for (const decl of st.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) out.add(decl.name.text);
      }
    } else if (
      ts.isExportDeclaration(st) &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    ) {
      for (const el of st.exportClause.elements) {
        out.add(el.name.text);
      }
    }
  }
}

function parseCorePublicBarrelAst(
  corePublicSf: ts.SourceFile,
  astByPath: ReadonlyMap<string, ts.SourceFile>,
): ParsedCorePublicBarrel {
  const wildcardModules = new Set<string>();
  const moduleExports = new Map<string, Set<string>>();
  const allExportedSymbols = new Set<string>();

  collectTopLevelExportedNames(corePublicSf, allExportedSymbols);

  for (const st of corePublicSf.statements) {
    if (
      !ts.isExportDeclaration(st) ||
      !st.moduleSpecifier ||
      !ts.isStringLiteralLike(st.moduleSpecifier)
    ) {
      continue;
    }
    const targetRel = resolveRelativeCoreTsPath(
      "packages/core/src/core.public.ts",
      st.moduleSpecifier.text,
    );
    if (!targetRel) continue;
    if (!st.exportClause) {
      wildcardModules.add(targetRel);
      const wildSf = astByPath.get(targetRel);
      if (wildSf) {
        collectTopLevelExportedNames(wildSf, allExportedSymbols);
      }
      continue;
    }
    if (ts.isNamedExports(st.exportClause)) {
      const bucket = moduleExports.get(targetRel) ?? new Set<string>();
      for (const el of st.exportClause.elements) {
        const localName = (el.propertyName ?? el.name).text;
        const exportedName = el.name.text;
        bucket.add(localName);
        allExportedSymbols.add(exportedName);
      }
      moduleExports.set(targetRel, bucket);
    }
  }

  return { wildcardModules, moduleExports, allExportedSymbols };
}

function collectOptionsTypeRefs(
  typeNode: ts.TypeNode | undefined,
  ignoredTypeParams: ReadonlySet<string>,
  out: Set<string>,
): void {
  if (!typeNode) return;
  const visit = (n: ts.Node): void => {
    if (
      ts.isTypeReferenceNode(n) &&
      ts.isIdentifier(n.typeName) &&
      n.typeName.text.endsWith("Options") &&
      !ignoredTypeParams.has(n.typeName.text)
    ) {
      out.add(n.typeName.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(typeNode);
}

function auditCoreModulePublicCommandOptions(
  relPath: string,
  sf: ts.SourceFile,
  barrel: ParsedCorePublicBarrel,
  errors: string[],
): void {
  const isWildcardModule = barrel.wildcardModules.has(relPath);
  const reexportedHere = barrel.moduleExports.get(relPath);
  if (!isWildcardModule && (!reexportedHere || reexportedHere.size === 0)) return;

  const externalImports = new Set<string>();
  const localOptionsDecls = new Map<
    string,
    { readonly line: number; readonly exported: boolean }
  >();
  const exportedCommands = new Map<
    string,
    { readonly line: number; readonly referencedOptions: Set<string> }
  >();

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteralLike(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      if (!spec.startsWith(".") && st.importClause) {
        if (st.importClause.name) externalImports.add(st.importClause.name.text);
        if (st.importClause.namedBindings && ts.isNamedImports(st.importClause.namedBindings)) {
          for (const el of st.importClause.namedBindings.elements) {
            externalImports.add(el.name.text);
          }
        }
      }
    } else if (
      (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) &&
      st.name.text.endsWith("Options")
    ) {
      localOptionsDecls.set(st.name.text, {
        line: lineOf(sf, st),
        exported: hasExportModifier(st),
      });
    } else if (
      ts.isFunctionDeclaration(st) &&
      hasExportModifier(st) &&
      st.name &&
      /^[a-z][A-Za-z0-9]*Command$/.test(st.name.text)
    ) {
      const cmdName = st.name.text;
      const entry = exportedCommands.get(cmdName) ?? {
        line: lineOf(sf, st),
        referencedOptions: new Set<string>(),
      };
      const typeParams = new Set((st.typeParameters ?? []).map((tp) => tp.name.text));
      for (const param of st.parameters) {
        collectOptionsTypeRefs(param.type, typeParams, entry.referencedOptions);
      }
      exportedCommands.set(cmdName, entry);
    } else if (ts.isVariableStatement(st) && hasExportModifier(st)) {
      for (const decl of st.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !/^[a-z][A-Za-z0-9]*Command$/.test(decl.name.text)) {
          continue;
        }
        const cmdName = decl.name.text;
        const entry = exportedCommands.get(cmdName) ?? {
          line: lineOf(sf, decl),
          referencedOptions: new Set<string>(),
        };
        collectOptionsTypeRefs(decl.type, new Set(), entry.referencedOptions);
        if (decl.initializer) {
          const init = unwrapExpr(decl.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            const typeParams = new Set((init.typeParameters ?? []).map((tp) => tp.name.text));
            for (const param of init.parameters) {
              collectOptionsTypeRefs(param.type, typeParams, entry.referencedOptions);
            }
          }
        }
        exportedCommands.set(cmdName, entry);
      }
    }
  }

  for (const [cmdName, cmdInfo] of exportedCommands) {
    const cmdIsPublic = isWildcardModule || Boolean(reexportedHere?.has(cmdName));
    if (!cmdIsPublic) continue;

    const requiredOptions = new Set<string>();
    for (const refOpt of cmdInfo.referencedOptions) {
      if (!externalImports.has(refOpt)) {
        requiredOptions.add(refOpt);
      }
    }

    const prefix = cmdName.slice(0, -"Command".length);
    const pascalPrefix = `${prefix[0]!.toUpperCase()}${prefix.slice(1)}`;
    for (const candidateOpt of [`${pascalPrefix}Options`, `${pascalPrefix}CommandOptions`]) {
      if (localOptionsDecls.get(candidateOpt)?.exported) {
        requiredOptions.add(candidateOpt);
      }
    }

    for (const optName of requiredOptions) {
      const localDecl = localOptionsDecls.get(optName);
      const localMissingExport = localDecl !== undefined && !localDecl.exported;
      const publicExported = !localMissingExport && barrel.allExportedSymbols.has(optName);
      if (!publicExported) {
        const errLine = localDecl?.line ?? cmdInfo.line;
        errors.push(
          `[public-command-options-exported] ${relPath}:${errLine} defines/references '${optName}' for public '${cmdName}', which must also be exported and re-exported in 'packages/core/src/core.public.ts' (Fix: export type ${optName} from packages/core/src/core.public.ts)`,
        );
      }
    }
  }
}

function auditSingleFileAstRules(
  relPath: string,
  sf: ts.SourceFile,
  flags: {
    readonly isDts: boolean;
    readonly isPiSrc: boolean;
    readonly isConsumerPkg: boolean;
  },
): string[] {
  const errors: string[] = [];
  const allowRawFsDelete = ALLOWED_RAW_FS_DELETE_PATHS.has(relPath);
  const allowRawSetTimeout = ALLOWED_RAW_SETTIMEOUT_PATHS.has(relPath);

  const forbiddenDeleteIdents = new Set<string>();
  const importedProcessArgvIdents = new Set<string>();
  const directArgvAliases = new Set<string>();
  const argvDerivedIdents = new Set<string>();

  const isArgvRootExpr = (expr: ts.Expression): boolean => {
    const target = unwrapExpr(expr);
    if (ts.isIdentifier(target)) {
      return importedProcessArgvIdents.has(target.text) || directArgvAliases.has(target.text);
    }
    if (ts.isPropertyAccessExpression(target) && target.name.text === "argv") {
      return isProcessOrBunRoot(target.expression);
    }
    if (
      ts.isElementAccessExpression(target) &&
      target.argumentExpression &&
      ts.isStringLiteralLike(target.argumentExpression) &&
      target.argumentExpression.text === "argv"
    ) {
      return isProcessOrBunRoot(target.expression);
    }
    return false;
  };

  const exprTouchesArgv = (root: ts.Node): boolean => {
    let found = false;
    const scan = (n: ts.Node): void => {
      if (found) return;
      if (ts.isExpression(n) && isArgvRootExpr(n)) {
        found = true;
        return;
      }
      if (ts.isIdentifier(n) && argvDerivedIdents.has(n.text)) {
        found = true;
        return;
      }
      if (ts.isPropertyAccessExpression(n) && n.name.text === "argv") {
        found = true;
        return;
      }
      if (
        ts.isElementAccessExpression(n) &&
        n.argumentExpression &&
        ts.isStringLiteralLike(targetOrNull(n.argumentExpression)) &&
        (unwrapExpr(n.argumentExpression) as ts.StringLiteralLike).text === "argv"
      ) {
        found = true;
        return;
      }
      ts.forEachChild(n, scan);
    };
    scan(root);
    return found;
  };

  function targetOrNull(expr: ts.Expression | undefined): ts.Node {
    return expr ? unwrapExpr(expr) : sf;
  }

  const prepass = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (
        clause &&
        !clause.isTypeOnly &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings)
      ) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = (el.propertyName ?? el.name).text;
          if (PROCESS_MODULE_SPECIFIERS.has(spec) && importedName === "argv") {
            importedProcessArgvIdents.add(el.name.text);
            argvDerivedIdents.add(el.name.text);
          }
          if (
            !allowRawFsDelete &&
            FS_MODULE_SPECIFIERS.has(spec) &&
            FORBIDDEN_FS_DELETE_METHODS.has(importedName)
          ) {
            forbiddenDeleteIdents.add(el.name.text);
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (ts.isIdentifier(node.name) && isArgvRootExpr(init)) {
        directArgvAliases.add(node.name.text);
        argvDerivedIdents.add(node.name.text);
      } else if (ts.isObjectBindingPattern(node.name) && isProcessOrBunRoot(init)) {
        for (const el of node.name.elements) {
          const prop = el.propertyName
            ? ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)
              ? el.propertyName.text
              : null
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
          if (prop === "argv" && ts.isIdentifier(el.name)) {
            directArgvAliases.add(el.name.text);
            argvDerivedIdents.add(el.name.text);
          }
        }
      } else if (exprTouchesArgv(init)) {
        collectBindingIdentifiers(node.name, argvDerivedIdents);
      }
    }
    ts.forEachChild(node, prepass);
  };
  prepass(sf);

  const checkDeepCoreSpecifier = (owner: ts.Node, specExpr: ts.Node | undefined): void => {
    if (!flags.isConsumerPkg || !specExpr) return;
    let specText: string | null = null;
    if (ts.isStringLiteralLike(specExpr)) specText = specExpr.text;
    else if (ts.isTemplateExpression(specExpr)) specText = specExpr.head.text;
    if (specText && DEEP_CORE_SRC_SPEC_RE.test(specText)) {
      errors.push(
        `[sole-core-public-barrel] ${relPath}:${lineOf(sf, owner)} bypasses '@ntn-skills/core' public barrel via deep core/src import (Canonical: packages/core/src/core.public.ts | Fix: import from "@ntn-skills/core")`,
      );
    }
  };

  const visit = (node: ts.Node): void => {
    // Rule 4: [sole-core-public-barrel]
    if (ts.isImportDeclaration(node)) {
      checkDeepCoreSpecifier(node, node.moduleSpecifier);
      // Rule 1a: [no-raw-unlink-or-rm] named import from fs / node:fs / fs/promises / node:fs/promises
      if (
        !allowRawFsDelete &&
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        FS_MODULE_SPECIFIERS.has(node.moduleSpecifier.text) &&
        node.importClause &&
        !node.importClause.isTypeOnly &&
        node.importClause.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const el of node.importClause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = (el.propertyName ?? el.name).text;
          if (FORBIDDEN_FS_DELETE_METHODS.has(importedName)) {
            errors.push(
              `[no-raw-unlink-or-rm] ${relPath}:${lineOf(sf, el)} imports raw '${importedName}' from '${node.moduleSpecifier.text}'; use moveToSystemTrash from packages/core/src/store/store.ts (or removeInternalCachePath for verified internal/git-tracked paths)`,
            );
          }
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      checkDeepCoreSpecifier(node, node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      checkDeepCoreSpecifier(node, node.argument.literal);
    } else if (ts.isNewExpression(node)) {
      const ctor = unwrapExpr(node.expression);
      if (ts.isIdentifier(ctor) && ctor.text === "URL") {
        checkDeepCoreSpecifier(node, node.arguments?.[0]);
      }
    }

    // Rule 2: [no-ctx-has-ui] in packages/pi-extension/src/**/*.ts (non-.d.ts)
    if (flags.isPiSrc) {
      if (ts.isPropertyAccessExpression(node) && node.name.text === "hasUI") {
        errors.push(
          `[no-ctx-has-ui] ${relPath}:${lineOf(sf, node)} accesses '.hasUI'; headless RPC hosts set hasUI=true without TUI support (Fix: gate strictly on ctx.mode === "tui")`,
        );
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === "hasUI"
      ) {
        errors.push(
          `[no-ctx-has-ui] ${relPath}:${lineOf(sf, node)} accesses '["hasUI"]'; headless RPC hosts set hasUI=true without TUI support (Fix: gate strictly on ctx.mode === "tui")`,
        );
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const prop = node.propertyName
          ? ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)
            ? node.propertyName.text
            : null
          : ts.isIdentifier(node.name)
            ? node.name.text
            : null;
        if (prop === "hasUI") {
          errors.push(
            `[no-ctx-has-ui] ${relPath}:${lineOf(sf, node)} destructures 'hasUI'; headless RPC hosts set hasUI=true without TUI support (Fix: gate strictly on ctx.mode === "tui")`,
          );
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isObjectLiteralExpression(unwrapExpr(node.left))
      ) {
        const obj = unwrapExpr(node.left) as ts.ObjectLiteralExpression;
        for (const p of obj.properties) {
          if (
            (ts.isShorthandPropertyAssignment(p) && p.name.text === "hasUI") ||
            (ts.isPropertyAssignment(p) &&
              ((ts.isIdentifier(p.name) && p.name.text === "hasUI") ||
                (ts.isStringLiteralLike(p.name) && p.name.text === "hasUI")))
          ) {
            errors.push(
              `[no-ctx-has-ui] ${relPath}:${lineOf(sf, p)} destructures 'hasUI'; headless RPC hosts set hasUI=true without TUI support (Fix: gate strictly on ctx.mode === "tui")`,
            );
          }
        }
      }
    }

    // Rule 3: [no-bunfs-argv1] across packages/*/src/**/*.ts (non-.d.ts)
    if (!flags.isDts) {
      if (ts.isElementAccessExpression(node) && isArgvRootExpr(node.expression)) {
        const arg = unwrapExpr(node.argumentExpression);
        if (ts.isNumericLiteral(arg) && arg.text === "1") {
          errors.push(
            `[no-bunfs-argv1] ${relPath}:${lineOf(sf, node)} inspects 'argv[1]'; breaks standalone compiled Bun '/$bunfs/' binaries (Fix: use process.argv.slice(2) or import.meta.url)`,
          );
        }
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isArrayBindingPattern(node.name) &&
        node.initializer &&
        isArgvRootExpr(node.initializer) &&
        node.name.elements.length >= 2 &&
        !ts.isOmittedExpression(node.name.elements[1]!)
      ) {
        errors.push(
          `[no-bunfs-argv1] ${relPath}:${lineOf(sf, node.name.elements[1]!)} destructures 'argv[1]'; breaks standalone compiled Bun '/$bunfs/' binaries (Fix: use process.argv.slice(2) or import.meta.url)`,
        );
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isArrayLiteralExpression(unwrapExpr(node.left)) &&
        isArgvRootExpr(node.right)
      ) {
        const lhsArr = unwrapExpr(node.left) as ts.ArrayLiteralExpression;
        if (lhsArr.elements.length >= 2 && !ts.isOmittedExpression(lhsArr.elements[1]!)) {
          errors.push(
            `[no-bunfs-argv1] ${relPath}:${lineOf(sf, lhsArr.elements[1]!)} destructures 'argv[1]'; breaks standalone compiled Bun '/$bunfs/' binaries (Fix: use process.argv.slice(2) or import.meta.url)`,
          );
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      const calleeName = getMemberOrIdentifierName(callee);

      // Rule 4 dynamic import(...) / require(...)
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        checkDeepCoreSpecifier(node, node.arguments[0]);
      } else if (
        (ts.isIdentifier(callee) &&
          (callee.text === "require" || callee.text.endsWith("Require"))) ||
        calleeName === "resolve"
      ) {
        checkDeepCoreSpecifier(node, node.arguments[0]);
      }

      // Rule 1b: [no-raw-unlink-or-rm] call expressions & subprocess `rm -rf`
      if (!flags.isDts && !allowRawFsDelete) {
        const isDirectForbiddenCall =
          ts.isIdentifier(callee) && forbiddenDeleteIdents.has(callee.text);
        const isMemberForbiddenCall =
          !ts.isIdentifier(callee) &&
          calleeName !== null &&
          FORBIDDEN_FS_DELETE_METHODS.has(calleeName);
        if (isDirectForbiddenCall || isMemberForbiddenCall) {
          errors.push(
            `[no-raw-unlink-or-rm] ${relPath}:${lineOf(sf, node)} calls raw fs.${calleeName}; use moveToSystemTrash from packages/core/src/store/store.ts (or removeInternalCachePath for verified internal/git-tracked paths)`,
          );
        } else if (calleeName && /^(?:exec|spawn)/i.test(calleeName)) {
          const arg0Text = node.arguments[0]
            ? extractStaticTemplateOrStringText(node.arguments[0])
            : null;
          let shellRmDetected = false;
          for (const arg of node.arguments) {
            const staticText = extractStaticTemplateOrStringText(arg);
            if (staticText && SHELL_RM_RF_RE.test(staticText)) {
              shellRmDetected = true;
              break;
            }
            if (ts.isArrayLiteralExpression(arg)) {
              for (const el of arg.elements) {
                if (ts.isExpression(el)) {
                  const elText = extractStaticTemplateOrStringText(el);
                  if (elText && SHELL_RM_RF_RE.test(elText)) {
                    shellRmDetected = true;
                    break;
                  }
                }
              }
            }
          }
          if (
            !shellRmDetected &&
            arg0Text &&
            /^(?:\/bin\/|\/usr\/bin\/)?rm$/.test(arg0Text.trim())
          ) {
            shellRmDetected = true;
          }
          if (shellRmDetected) {
            errors.push(
              `[no-raw-unlink-or-rm] ${relPath}:${lineOf(sf, node)} invokes subprocess 'rm -rf'; use moveToSystemTrash from packages/core/src/store/store.ts (or removeInternalCachePath for verified internal/git-tracked paths)`,
            );
          }
        }
      }

      // Rule 3c: [no-bunfs-argv1] realpath / realpathSync referencing argv
      if (!flags.isDts && (calleeName === "realpath" || calleeName === "realpathSync")) {
        if (node.arguments.some((arg) => exprTouchesArgv(arg))) {
          errors.push(
            `[no-bunfs-argv1] ${relPath}:${lineOf(sf, node)} passes argv-derived path into '${calleeName}'; breaks standalone compiled Bun '/$bunfs/' binaries`,
          );
        }
      }

      // Rule 5: [no-wall-clock-timeout]
      if (!flags.isDts && !allowRawSetTimeout && calleeName === "setTimeout") {
        errors.push(
          `[no-wall-clock-timeout] ${relPath}:${lineOf(sf, node)} calls raw 'setTimeout'; use Effect.sleep / Clock (or AbortSignal.timeout on child_process spawn) so TestClock controls virtual time`,
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return errors;
}

export function auditSourceArchitectureInvariants(
  sourceFiles: ReadonlyArray<RepoSourceFile>,
  corePackageJsonRaw?: string,
): string[] {
  const errors: string[] = [];

  if (corePackageJsonRaw !== undefined) {
    const corePkg = JSON.parse(corePackageJsonRaw) as {
      readonly exports?: Record<string, unknown>;
    };
    const exportKeys = Object.keys(corePkg.exports ?? {});
    if (exportKeys.length !== 1 || corePkg.exports?.["."] !== "./src/core.public.ts") {
      errors.push(
        `packages/core/package.json must expose './src/core.public.ts' as its sole package barrel (found ${JSON.stringify(corePkg.exports)})`,
      );
    }
  }

  const relevantFiles = sourceFiles.filter(
    (f) =>
      f.relPath.startsWith("packages/") && f.relPath.includes("/src/") && f.relPath.endsWith(".ts"),
  );
  const astByPath = new Map<string, ts.SourceFile>();
  for (const file of relevantFiles) {
    astByPath.set(file.relPath, parseTsAst(file.relPath, file.content));
  }

  const corePublicSf = astByPath.get("packages/core/src/core.public.ts");
  const barrelExports = corePublicSf ? parseCorePublicBarrelAst(corePublicSf, astByPath) : null;

  for (const file of relevantFiles) {
    const { relPath } = file;
    const sf = astByPath.get(relPath)!;
    if (relPath === "packages/core/src/index.ts") {
      errors.push(
        "Unexpected secondary barrel 'packages/core/src/index.ts' — keep 'packages/core/src/core.public.ts' as sole barrel",
      );
    }

    const isDts = relPath.endsWith(".d.ts");
    const isPiSrc = relPath.startsWith("packages/pi-extension/src/") && !isDts;
    const isConsumerPkg =
      relPath.startsWith("packages/cli/src/") || relPath.startsWith("packages/pi-extension/src/");

    // Rules 1..5 via TypeScript AST
    errors.push(...auditSingleFileAstRules(relPath, sf, { isDts, isPiSrc, isConsumerPkg }));

    // Rule 6: [no-unsound-effect-overload] via TypeScript AST
    if (!isDts) {
      auditStatementListEffectOverloads(relPath, sf, sf.statements, errors);
    }

    // Rule 7: [public-command-options-exported] via TypeScript AST
    if (
      !isDts &&
      barrelExports !== null &&
      relPath.startsWith("packages/core/src/") &&
      relPath !== "packages/core/src/core.public.ts"
    ) {
      auditCoreModulePublicCommandOptions(relPath, sf, barrelExports, errors);
    }

    // Rule 8: [single-domain-qualified-candidate-formatter] keep qualified candidate formatting unified in domain/policy.ts
    if (
      !isDts &&
      relPath.startsWith("packages/core/src/") &&
      relPath !== "packages/core/src/domain/policy.ts" &&
      relPath !== "packages/core/src/core.public.ts"
    ) {
      const scanDupFormatter = (n: ts.Node): void => {
        if (
          ts.isFunctionDeclaration(n) &&
          n.name &&
          DUPLICATE_QUALIFIED_FORMATTER_RE.test(n.name.text)
        ) {
          errors.push(
            `[single-domain-qualified-candidate-formatter] ${relPath}:${lineOf(sf, n)} declares '${n.name.text}'; import and reuse 'formatQualifiedSkillCandidate' / 'formatCatalogEntryQualifiedName' from 'packages/core/src/domain/policy.ts'`,
          );
        } else if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          DUPLICATE_QUALIFIED_FORMATTER_RE.test(n.name.text) &&
          n.initializer &&
          (ts.isArrowFunction(unwrapExpr(n.initializer)) ||
            ts.isFunctionExpression(unwrapExpr(n.initializer)))
        ) {
          errors.push(
            `[single-domain-qualified-candidate-formatter] ${relPath}:${lineOf(sf, n)} declares '${n.name.text}'; import and reuse 'formatQualifiedSkillCandidate' / 'formatCatalogEntryQualifiedName' from 'packages/core/src/domain/policy.ts'`,
          );
        }
        ts.forEachChild(n, scanDupFormatter);
      };
      scanDupFormatter(sf);
    }
  }

  return errors;
}

function sha256Lower(token: string): string {
  return crypto.createHash("sha256").update(token.toLowerCase()).digest("hex");
}

function normalize32HexToUuid(hex32: string): string {
  const lower = hex32.toLowerCase();
  return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
}

export function auditPublicRepoHygiene(
  trackedTextFiles: ReadonlyArray<RepoSourceFile>,
  extraForbiddenSha256?: ReadonlyArray<string>,
): string[] {
  const errors: string[] = [];
  const forbiddenSet =
    extraForbiddenSha256 && extraForbiddenSha256.length > 0
      ? new Set<string>([
          ...FORBIDDEN_TOKEN_SHA256,
          ...extraForbiddenSha256.map((d) => d.toLowerCase()),
        ])
      : FORBIDDEN_TOKEN_SHA256;
  const wordAndUuidRe =
    /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}|[A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*)\b/gi;

  for (const { relPath, content } of trackedTextFiles) {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const loc = `${relPath}:${i + 1}`;
      const tailnetMatch = line.match(PRIVATE_TAILNET_RE);
      if (tailnetMatch) {
        errors.push(
          `[public-repo-hygiene] ${loc} leaks concrete Tailnet hostname '${tailnetMatch[0]}'`,
        );
      }
      for (const m of line.matchAll(wordAndUuidRe)) {
        const tok = m[0]!;
        const digest = sha256Lower(tok);
        if (forbiddenSet.has(digest)) {
          errors.push(
            `[public-repo-hygiene] ${loc} contains non-public identifier/UUID (sha256=${digest.slice(0, 12)}…)`,
          );
          continue;
        }
        if (/^[0-9a-f]{32}$/i.test(tok)) {
          const uuidDigest = sha256Lower(normalize32HexToUuid(tok));
          if (forbiddenSet.has(uuidDigest)) {
            errors.push(
              `[public-repo-hygiene] ${loc} contains non-public dashless 32-hex Notion UUID (sha256=${uuidDigest.slice(0, 12)}…)`,
            );
          }
          continue;
        }
        if ((tok.includes("-") || tok.includes("_")) && !/^[0-9a-f-]{36}$/i.test(tok)) {
          for (const seg of tok.split(/[-_]+/)) {
            if (!seg) continue;
            if (/^[0-9a-f]{32}$/i.test(seg)) {
              const segUuidDigest = sha256Lower(normalize32HexToUuid(seg));
              if (forbiddenSet.has(segUuidDigest)) {
                errors.push(
                  `[public-repo-hygiene] ${loc} contains non-public 32-hex Notion UUID segment in '${tok}'`,
                );
                break;
              }
            }
            if (seg.length >= 3 && forbiddenSet.has(sha256Lower(seg))) {
              errors.push(
                `[public-repo-hygiene] ${loc} contains non-public identifier segment in '${tok}'`,
              );
              break;
            }
          }
        }
      }
    }
  }
  return errors;
}

interface AstCliCommandNode {
  readonly cmdName: string;
  readonly subRefs: Array<
    | { readonly kind: "var"; readonly name: string }
    | { readonly kind: "inline"; readonly node: AstCliCommandNode }
  >;
  hasParent: boolean;
}

export function extractCliCommandsFromMain(mainTs: string): string[] {
  const sf = parseTsAst("packages/cli/src/main.ts", mainTs);
  const fnFactories = new Map<
    string,
    { readonly params: ReadonlyArray<string>; readonly returnExpr: ts.Expression }
  >();
  const varCommands = new Map<string, AstCliCommandNode>();
  const allCommandNodes: AstCliCommandNode[] = [];
  const visitedExprs = new Set<ts.Node>();

  const parseCommandExpr = (
    rawExpr: ts.Expression,
    paramEnv: ReadonlyMap<string, string> = new Map(),
  ): AstCliCommandNode | null => {
    const expr = unwrapExpr(rawExpr);
    if (!ts.isCallExpression(expr)) return null;
    visitedExprs.add(expr);
    const callee = unwrapExpr(expr.expression);

    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(unwrapExpr(callee.expression)) &&
      (unwrapExpr(callee.expression) as ts.Identifier).text === "Command" &&
      callee.name.text === "make"
    ) {
      const arg0 = expr.arguments[0] ? unwrapExpr(expr.arguments[0]) : undefined;
      let cmdName: string | null = null;
      if (arg0 && ts.isStringLiteralLike(arg0)) {
        cmdName = arg0.text;
      } else if (arg0 && ts.isIdentifier(arg0) && paramEnv.has(arg0.text)) {
        cmdName = paramEnv.get(arg0.text)!;
      }
      if (!cmdName) return null;
      const node: AstCliCommandNode = { cmdName, subRefs: [], hasParent: false };
      allCommandNodes.push(node);
      return node;
    }

    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "pipe") {
      const base = parseCommandExpr(callee.expression, paramEnv);
      if (!base) return null;
      for (const pipeArgRaw of expr.arguments) {
        const pipeArg = unwrapExpr(pipeArgRaw);
        if (!ts.isCallExpression(pipeArg)) continue;
        const pipeCallee = unwrapExpr(pipeArg.expression);
        if (
          ts.isPropertyAccessExpression(pipeCallee) &&
          ts.isIdentifier(unwrapExpr(pipeCallee.expression)) &&
          (unwrapExpr(pipeCallee.expression) as ts.Identifier).text === "Command" &&
          pipeCallee.name.text === "withSubcommands"
        ) {
          const subArr = pipeArg.arguments[0] ? unwrapExpr(pipeArg.arguments[0]) : undefined;
          if (subArr && ts.isArrayLiteralExpression(subArr)) {
            for (const elRaw of subArr.elements) {
              if (!ts.isExpression(elRaw)) continue;
              const el = unwrapExpr(elRaw);
              if (ts.isIdentifier(el)) {
                base.subRefs.push({ kind: "var", name: el.text });
              } else {
                const inlineNode = parseCommandExpr(el, paramEnv);
                if (inlineNode) {
                  inlineNode.hasParent = true;
                  base.subRefs.push({ kind: "inline", node: inlineNode });
                }
              }
            }
          }
        }
      }
      return base;
    }

    if (ts.isIdentifier(callee) && fnFactories.has(callee.text)) {
      const factory = fnFactories.get(callee.text)!;
      const env = new Map<string, string>(paramEnv);
      factory.params.forEach((pName, idx) => {
        const arg = expr.arguments[idx] ? unwrapExpr(expr.arguments[idx]!) : undefined;
        if (pName && arg && ts.isStringLiteralLike(arg)) {
          env.set(pName, arg.text);
        }
      });
      return parseCommandExpr(factory.returnExpr, env);
    }

    return null;
  };

  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) {
      const ret = st.body.statements.find(ts.isReturnStatement);
      if (ret?.expression) {
        const params = st.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""));
        fnFactories.set(st.name.text, { params, returnExpr: ret.expression });
      }
    }
  }

  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const node = parseCommandExpr(decl.initializer);
          if (node) {
            varCommands.set(decl.name.text, node);
          }
        }
      }
    }
  }

  const scanStandalone = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name && fnFactories.has(n.name.text)) return;
    if (ts.isCallExpression(n) && !visitedExprs.has(n)) {
      parseCommandExpr(n);
    }
    ts.forEachChild(n, scanStandalone);
  };
  scanStandalone(sf);

  for (const node of allCommandNodes) {
    for (const ref of node.subRefs) {
      if (ref.kind === "var") {
        const target = varCommands.get(ref.name);
        if (target) target.hasParent = true;
      } else {
        ref.node.hasParent = true;
      }
    }
  }

  const commandPaths = new Set<string>();
  const expandPaths = (node: AstCliCommandNode, prefix: ReadonlyArray<string>): void => {
    const nextPrefix = node.cmdName === "ntn-skills" ? prefix : [...prefix, node.cmdName];
    if (node.subRefs.length === 0) {
      if (nextPrefix.length > 0) {
        commandPaths.add(nextPrefix.join(" "));
      }
      return;
    }
    for (const ref of node.subRefs) {
      if (ref.kind === "var") {
        const child = varCommands.get(ref.name);
        if (child) expandPaths(child, nextPrefix);
      } else {
        expandPaths(ref.node, nextPrefix);
      }
    }
  };

  for (const node of allCommandNodes) {
    if (!node.hasParent) {
      expandPaths(node, []);
    }
  }

  return [...commandPaths].sort();
}

function collectCliInvocationsFromTestAst(sf: ts.SourceFile, seen: Set<string>): void {
  const varArrays = new Map<string, ts.ArrayLiteralExpression>();
  const loopStringDomains = new Map<string, ReadonlyArray<string>>();

  const prepass = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      ts.isArrayLiteralExpression(unwrapExpr(n.initializer))
    ) {
      varArrays.set(n.name.text, unwrapExpr(n.initializer) as ts.ArrayLiteralExpression);
    } else if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
      const loopDecl = n.initializer.declarations[0];
      const expr = unwrapExpr(n.expression);
      const arr = ts.isArrayLiteralExpression(expr)
        ? expr
        : ts.isIdentifier(expr)
          ? varArrays.get(expr.text)
          : undefined;
      if (loopDecl && ts.isIdentifier(loopDecl.name) && arr) {
        const vals = arr.elements
          .filter((e): e is ts.Expression => ts.isExpression(e))
          .map(unwrapExpr)
          .filter(ts.isStringLiteralLike)
          .map((s) => s.text);
        if (vals.length > 0) {
          loopStringDomains.set(loopDecl.name.text, vals);
        }
      }
    }
    ts.forEachChild(n, prepass);
  };
  prepass(sf);

  const expandElementCandidates = (el: ts.Expression | undefined): ReadonlyArray<string> => {
    if (!el) return [];
    const unwrapped = unwrapExpr(el);
    if (ts.isStringLiteralLike(unwrapped)) return [unwrapped.text];
    if (ts.isIdentifier(unwrapped) && loopStringDomains.has(unwrapped.text)) {
      return loopStringDomains.get(unwrapped.text)!;
    }
    return [];
  };

  const recordArgvArray = (arr: ts.ArrayLiteralExpression, startIndex = 0): void => {
    const firstEl = arr.elements[startIndex];
    const secondEl = arr.elements[startIndex + 1];
    const thirdEl = arr.elements[startIndex + 2];
    const firstVals = firstEl && ts.isExpression(firstEl) ? expandElementCandidates(firstEl) : [];
    const secondVals =
      secondEl && ts.isExpression(secondEl) ? expandElementCandidates(secondEl) : [];
    const thirdVals = thirdEl && ts.isExpression(thirdEl) ? expandElementCandidates(thirdEl) : [];
    for (const p0 of firstVals) {
      seen.add(p0);
      for (const p1 of secondVals) {
        seen.add(`${p0} ${p1}`);
        for (const p2 of thirdVals) {
          seen.add(`${p0} ${p1} ${p2}`);
        }
      }
    }
  };

  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const calleeName = getMemberOrIdentifierName(n.expression) ?? "";
      if (/^(?:invokeCli\w*|runCli)$/.test(calleeName) && n.arguments[0]) {
        const arg0 = unwrapExpr(n.arguments[0]);
        if (ts.isArrayLiteralExpression(arg0)) {
          recordArgvArray(arg0);
        } else if (ts.isIdentifier(arg0) && varArrays.has(arg0.text)) {
          const arr = varArrays.get(arg0.text)!;
          recordArgvArray(arr);
          for (const el of arr.elements) {
            if (ts.isExpression(el) && ts.isArrayLiteralExpression(unwrapExpr(el))) {
              recordArgvArray(unwrapExpr(el) as ts.ArrayLiteralExpression);
            }
          }
        }
      } else if (
        /^(?:spawn|spawnSync|execFile|execFileSync|runAsync|runOrThrow)$/.test(calleeName) &&
        n.arguments.length >= 2
      ) {
        const binArg = unwrapExpr(n.arguments[0]!);
        const argvArg = unwrapExpr(n.arguments[1]!);
        const binStatic = extractStaticTemplateOrStringText(binArg) ?? binArg.getText(sf);
        const argvText = argvArg.getText(sf);
        const isGitCall = /^(?:git|\/usr\/bin\/git)$/.test(binStatic.trim());
        if (
          !isGitCall &&
          (/ntn-skills|bin\.(?:ts|js)|NTN_BIN/i.test(binStatic) ||
            /bin\.(?:ts|js)/.test(argvText)) &&
          ts.isArrayLiteralExpression(argvArg)
        ) {
          const firstArgText = argvArg.elements[0]?.getText(sf) ?? "";
          const offset = /bin\.(?:ts|js)/.test(firstArgText) ? 1 : 0;
          recordArgvArray(argvArg, offset);
        }
      } else if (/^(?:exec|execSync)$/.test(calleeName) && n.arguments[0]) {
        const cmdText = extractStaticTemplateOrStringText(n.arguments[0]);
        if (cmdText) {
          for (const m of cmdText.matchAll(
            /\b(?:ntn-skills|bin\.(?:ts|js))\s+([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*))?)?/g,
          )) {
            if (m[1]) seen.add(m[1]);
            if (m[1] && m[2]) seen.add(`${m[1]} ${m[2]}`);
            if (m[1] && m[2] && m[3]) seen.add(`${m[1]} ${m[2]} ${m[3]}`);
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

export function auditCliCommandExecutableParity(args: {
  readonly mainTs: string;
  readonly rootSkillMd: string;
  readonly cliTestsCorpus?: string;
  readonly cliTestFiles?: ReadonlyArray<RepoSourceFile>;
}): { readonly commands: ReadonlyArray<string>; readonly errors: string[] } {
  const errors: string[] = [];
  const commands = extractCliCommandsFromMain(args.mainTs);
  const testedCliPhrases = new Set<string>();

  if (args.cliTestFiles && args.cliTestFiles.length > 0) {
    for (const tf of args.cliTestFiles) {
      collectCliInvocationsFromTestAst(parseTsAst(tf.relPath, tf.content), testedCliPhrases);
    }
  } else if (args.cliTestsCorpus) {
    collectCliInvocationsFromTestAst(
      parseTsAst("packages/cli/test/corpus.test.ts", args.cliTestsCorpus),
      testedCliPhrases,
    );
  }

  for (const cmd of commands) {
    const escapedDoc = cmd.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&").replace(/\s+/g, "[\\s|/]+");
    const docRe = new RegExp(`\\b${escapedDoc}\\b`);
    if (!docRe.test(args.rootSkillMd)) {
      errors.push(`CLI command '${cmd}' is missing from skills/ntn-skills/SKILL.md`);
    }
    if (!testedCliPhrases.has(cmd)) {
      errors.push(
        `CLI command '${cmd}' has no executable CLI test invocation in packages/cli/test/*.test.ts`,
      );
    }
  }

  return { commands, errors };
}
