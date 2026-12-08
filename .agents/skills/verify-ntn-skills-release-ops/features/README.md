# ntn-skills Release & Ops Verification Feature Map

| Feature | File | Primary Surfaces |
| :--- | :--- | :--- |
| **1. Offline Installer & Pi Extension Link** | [`01-offline-installer-and-pi-link.md`](01-offline-installer-and-pi-link.md) | `scripts/install.sh` (`--repo`, `--ref`, `--with-pi`, `.bun-lock.sha256` skip, non-git guard) |
| **2. Tarball Hygiene & Release Tag State Machine** | [`02-tarball-hygiene-and-release-state.md`](02-tarball-hygiene-and-release-state.md) | `scripts/build-cli.ts`, `scripts/verify-pack.ts`, `scripts/release.ts`, `packages/cli/src/release-policy.ts`, `publish.yml` |
| **3. Scheduler Snapshot & Dagu Template SSoT** | [`03-schedule-cleanroom-and-dagu.md`](03-schedule-cleanroom-and-dagu.md) | `syncReleaseSnapshotIdempotent`, `ops/dagu/ntn-skills-upstream-sync.yaml`, `schedule export` |
