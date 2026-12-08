#!/usr/bin/env bash
set -euo pipefail

ARG_VERIFY_ROOT="${1:?Usage: cleanup-sandbox.sh <verify-root> <evidence-dir>}"
ARG_EVIDENCE_DIR="${2:?Usage: cleanup-sandbox.sh <verify-root> <evidence-dir>}"
VERIFY_ROOT="$ARG_VERIFY_ROOT"

if [[ -f "$VERIFY_ROOT/env.sh" ]]; then
  # shellcheck source=/dev/null
  source "$VERIFY_ROOT/env.sh"
fi

VERIFY_ROOT="$ARG_VERIFY_ROOT"
EVIDENCE_DIR="$ARG_EVIDENCE_DIR"
mkdir -p "$EVIDENCE_DIR"
export VERIFY_ROOT EVIDENCE_DIR

DEFAULT_SYNTHETIC_TEST_LIB="00000000-0000-4000-8000-000000000002"
if [[ -f "$VERIFY_ROOT/twin.pid" ]]; then
  TWIN_PID="$(tr -d '\r\n' < "$VERIFY_ROOT/twin.pid" || true)"
  if [[ -n "$TWIN_PID" ]] && kill -0 "$TWIN_PID" 2>/dev/null; then
    kill "$TWIN_PID" 2>/dev/null || true
    wait "$TWIN_PID" 2>/dev/null || true
  fi
  printf '{\n  "mode": "offline-wire-twin",\n  "testLibraryId": "%s",\n  "twinPidStopped": "%s"\n}\n' \
    "${NTN_SKILLS_TEST_LIBRARY_ID:-$DEFAULT_SYNTHETIC_TEST_LIB}" "${TWIN_PID:-none}" > "$EVIDENCE_DIR/cleanup-summary.json"
elif [[ -n "${NTN_SKILLS_TEST_LIBRARY_ID:-}" && -f "$VERIFY_ROOT/config/config.json" && -s "$VERIFY_ROOT/config/credentials.env" ]]; then
  bun -e '
    import fs from "node:fs";
    const cfg = JSON.parse(fs.readFileSync(process.env.NTN_SKILLS_CONFIG, "utf8"));
    const testLib = (process.env.NTN_SKILLS_TEST_LIBRARY_ID ?? "").trim().toLowerCase();
    const protectedIds = new Set(
      (process.env.NTN_SKILLS_PROTECTED_LIBRARY_IDS ?? "00000000-0000-4000-8000-000000000001")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    if (!testLib || protectedIds.has(testLib) || !cfg.libraries?.[testLib]) {
      throw new Error("Refusing cleanup on unexpected library: " + testLib);
    }
    const binding = cfg.libraries[testLib];
    const credRaw = fs.readFileSync(process.env.VERIFY_ROOT + "/config/credentials.env", "utf8");
    const token = credRaw.match(/^NOTION_TOKEN=(.+)$/m)?.[1]?.trim()?.replace(/^["\x27]|["\x27]$/g, "");
    const headers = {
      Authorization: `Bearer ${token}`,
      "Notion-Version": "2025-09-03",
      "Content-Type": "application/json",
    };
    let archived = 0;
    if (binding) {
      for (const dsId of [binding.files_ds, binding.skills_ds, binding.sources_ds]) {
        let cursor = undefined;
        do {
          const r = await fetch(`https://api.notion.com/v1/data_sources/${dsId}/query`, {
            method: "POST",
            headers,
            body: JSON.stringify(cursor ? { start_cursor: cursor, page_size: 100 } : { page_size: 100 }),
          });
          const data = await r.json();
          for (const page of data.results ?? []) {
            if (!page.in_trash && !page.archived) {
              await fetch(`https://api.notion.com/v1/pages/${page.id}`, {
                method: "PATCH",
                headers,
                body: JSON.stringify({ in_trash: true }),
              });
              archived++;
            }
          }
          cursor = data.has_more ? data.next_cursor : undefined;
        } while (cursor);
      }
    }
    fs.writeFileSync(
      process.env.EVIDENCE_DIR + "/cleanup-summary.json",
      JSON.stringify({ testLibraryId: testLib, archivedPages: archived, cleanedAt: new Date().toISOString() }, null, 2),
    );
  ' </dev/null
fi

if [[ -d "$VERIFY_ROOT" ]]; then
  if [[ -n "${NTN_SKILLS_VERIFY_OUTER_TRASH:-}" ]]; then
    mkdir -p "$NTN_SKILLS_VERIFY_OUTER_TRASH"
    mv "$VERIFY_ROOT" "$NTN_SKILLS_VERIFY_OUTER_TRASH/$(basename "$VERIFY_ROOT")-$$"
  elif [[ -x /usr/bin/trash ]]; then
    /usr/bin/trash "$VERIFY_ROOT"
  elif command -v gio >/dev/null 2>&1; then
    gio trash "$VERIFY_ROOT"
  else
    TRASH_FALLBACK="${XDG_DATA_HOME:-$HOME/.local/share}/Trash/files"
    mkdir -p "$TRASH_FALLBACK"
    mv "$VERIFY_ROOT" "$TRASH_FALLBACK/$(basename "$VERIFY_ROOT")-$$"
  fi
fi

if [[ ! -d "$EVIDENCE_DIR" ]]; then
  echo "[FAIL] Evidence directory missing after cleanup: $EVIDENCE_DIR" >&2
  exit 1
fi
echo "[PASS] Sandbox cleaned -> Trash; evidence preserved at $EVIDENCE_DIR"
