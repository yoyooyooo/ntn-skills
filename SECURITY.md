# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `2.0.x` | Yes |
| `< 2.0.0` | No |

## Data, Network & Credential Boundaries

- **Local Secret Storage**: `ntn-skills` reads `NOTION_TOKEN` and optional `GITHUB_TOKEN` from `$XDG_CONFIG_HOME/ntn-skills/credentials.env` (default `~/.config/ntn-skills/credentials.env`) and verifies `0600` file permissions via `ntn-skills doctor`.
- **Zero Consumer-Time Network Access**: Everyday skill consumption reads immutable local files (`0444/0555`) under `$XDG_DATA_HOME/ntn-skills/store/`. Network calls to `api.notion.com` and configured Git remotes occur only during explicit CLI commands or user-installed background sync jobs.
- **Local-Only Telemetry**: Usage counters (`telemetry/usage.jsonl`) and API latency logs are bounded (`2 MiB` rotation) and stored strictly on the local machine. Nothing is transmitted to third-party analytics endpoints.
- **Fail-Closed Sensitive File Pre-Scan**: Before uploading to Notion, `new` and `push` scan local skill directories to block out-of-root symlinks and sensitive files (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`/`.dist`, private keys/certs `*.pem`/`*.key`/`*.p12`/`*.pfx`/`id_rsa`/`id_ed25519`/`id_ecdsa`, `*credentials*.json`/`*secret*.json`/`token.json`/`secrets.yaml`/`.netrc`, and `.npmrc` containing `_authToken`) without printing file contents.

## Reporting a Vulnerability

Please **do not** open public issues for suspected security vulnerabilities or credential exposure bugs. Instead, report privately via [GitHub Private Vulnerability Reporting](https://github.com/yoyooyooo/ntn-skills/security/advisories/new) with reproduction steps and affected versions. We aim to acknowledge reports within 72 hours.
