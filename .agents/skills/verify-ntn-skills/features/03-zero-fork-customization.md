# Feature 03 — Zero-Fork Customization (`Custom Description` & `Local Patch` Validation)

Covers locking routing descriptions (`Custom Description = true`) across `upstream apply` and `push --overwrite`, code-span-safe `@replace` vs `@replace-all`, `@prepend` / `@append`, write-time syntax validation, and `doctor` `local_patches` drift detection.

## Sub-features

- `ntn-skills set <name> --description "..."` / `--reset-description`
- `ntn-skills set <name> --patch "..."` / `--clear-patch` (fail-fast syntax check + 0-match warning)
- `ntn-skills push <dir> --overwrite [--force-description]`
- `ntn-skills doctor` (`local_patches` check)

## How to get to it (user POV)

Users customize third-party upstream skills without setting `Custom Main = true` so upstream body/script updates keep flowing automatically while aggressive descriptions and host-specific terms stay controlled locally.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# 1. Malformed directive must fail fast with exit code 2
set +e
$NTN_BIN set verify-flow --patch '@repalce "a" => "b"' </dev/null 2>"$EVIDENCE_DIR/03-bad-patch.err"
RC=$?
set -e
test "$RC" -eq 2

# 2. 0-match rule emits warning on set AND surfaces warn in doctor local_patches
$NTN_BIN set verify-flow --patch '@replace "PhraseThatDoesNotExist" => "X"' </dev/null >"$EVIDENCE_DIR/03-zero-match.out"
grep -q "PhraseThatDoesNotExist" "$EVIDENCE_DIR/03-zero-match.out"
$NTN_BIN doctor --json </dev/null > "$EVIDENCE_DIR/03-doctor-warn.json"
node -e '
  const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const lp = d.checks.find((c) => c.name === "local_patches");
  if (lp?.status !== "warn") throw new Error("Expected local_patches status=warn!");
' "$EVIDENCE_DIR/03-doctor-warn.json"

# 3. Clear patch -> doctor returns local_patches=pass
$NTN_BIN set verify-flow --clear-patch </dev/null
```

## Gotchas

- `@replace` intentionally skips fenced code blocks (` ``` `) and inline backticks so prose terms like `"Cursor"` can be replaced without breaking CLI binary invocations; use `@replace-all` when targeting code spans or backticked tags.
- Prefix literal `@word` lines inside `@prepend` / `@append` prose with `\@` (fenced code blocks inside `@prepend` / `@append` automatically allow `@decorator` syntax).
