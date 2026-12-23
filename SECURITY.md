# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `2.x` | Yes |
| `< 2.0.0` | No |

## Data, Network & Credential Boundaries

- **Local & Ephemeral Secret Storage**: `ntn-skills` reads `NOTION_TOKEN` and optional `GITHUB_TOKEN` from `$XDG_CONFIG_HOME/ntn-skills/credentials.env` (default `~/.config/ntn-skills/credentials.env`, verified `0600` via `ntn-skills doctor`). On Linux cloud workers, it also discovers ephemeral in-memory credentials at `/dev/shm/ntn-skills-$UID/credentials.env` (`0700` parent directory, `0600` file) so tokens never persist to disk.
- **Zero Consumer-Time Network Access & Sealed Projections**: Everyday skill consumption reads immutable local snapshots (`0444/0555`) under `$XDG_DATA_HOME/ntn-skills/store/` or sealed `:copy` exports (`.ntn-managed-copy.json` v2 SHA-256 manifest blocks silent clobbering of dirty copies). Network calls to `api.notion.com` and configured Git remotes occur only during explicit CLI commands or user-installed background sync jobs.
- **Restricted Cloud Worker Fence (`scope` & `readonly`)**: Multi-tenant or ephemeral workers can set `"readonly": true` and `"scope": { "profiles": [...], "strict": true, "readonly": true }` in `config.json` to push visibility filters down to Notion (zero out-of-scope metadata written to disk) and hard-block out-of-scope reads (`scope_restricted`, exit `2`) and mutating commands (`readonly_mode`, exit `2`).
- **Local-Only Telemetry**: Usage counters (`telemetry/usage.jsonl`) and API latency logs are bounded (`2 MiB` rotation) and stored strictly on the local machine. Nothing is transmitted to third-party analytics endpoints.
- **Dual Fail-Closed Sensitive File & Inline Token Scanner**: Before uploading to Notion or Git, `new`, `push`, and `migrate` block out-of-root symlinks, sensitive filenames (`.env` / `.envrc` / `*/*.env.*` except `*.example`/`.sample`/`.template`/`.dist`, private keys/certs `*.pem`/`*.key`/`*.p12`/`*.pfx`/`id_(rsa|dsa|ecdsa|ed25519)*`, `.aws/credentials`, `credentials.*`, `secrets.*`, `token.json`/`.netrc`/`.git-credentials`/`.pypirc`, and `.npmrc` with `_authToken`), and scan **all text files (including template allowlists)** for PEM private-key headers and high-confidence API tokens (`ntn_`, `secret_`, `gh[pousr]_`, `github_pat_`, `sk-(proj|ant|live)-`, `AKIA...`) without echoing file contents.

## Reporting a Vulnerability

Please **do not** open public issues for suspected security vulnerabilities or credential exposure bugs. Instead, report privately via [GitHub Private Vulnerability Reporting](https://github.com/yoyooyooo/ntn-skills/security/advisories/new) with reproduction steps and affected versions. We aim to acknowledge reports within 72 hours.
