<h1 align="center">ntn-skills</h1>
<p align="center">基于 Notion 极简三表控制面与零延迟本地消费的 AI Agent 技能管理器。</p>
<p align="center">
  <a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#skill-全生命周期流转">Skill 全生命周期流转</a> ·
  <a href="#核心最佳实践human--agent-协同准则">核心最佳实践</a> ·
  <a href="#架构总览">架构总览</a> ·
  <a href="#命令速查">命令速查</a> ·
  <a href="#生态位与方案对比">生态位与方案对比</a> ·
  <a href="#安全与数据边界">安全与数据边界</a> ·
  <a href="./INSTALL.md">Agent 安装协议 (<code>INSTALL.md</code>)</a> ·
  <a href="./skills/ntn-skills/SKILL.md">内置手册 (<code>SKILL.md</code>)</a>
</p>

`ntn-skills` 将 **Notion 的 3 张数据表**（`Sources`、`Skills`、`Files`）作为可视化、跨机器同步的技能控制面；同时在消费侧彻底去耦合，通过只读不可变快照、标准软链（`~/.agents/skills`）、默认只读封存的受管副本目录（`:copy` 模式）与自动合成的本地目录路由技能（`skill-catalog`），在任何 Agent 宿主上实现 **0 毫秒纯本地读取消费**。

日常业务对话不挂重型 MCP、不发 Notion 网络请求、不塞爆默认上下文；而你随时可以在 Notion 网页或手机上改分组、调可见性、写草稿，或让 Agent 在安全沙箱中给任意上游技能打热补丁并沉淀回 Git。

<p align="center">
  <img src="./docs/assets/01-skills-control-plane.png" alt="ntn-skills Notion Skills 主控台 Active 与 Retired 视图" width="100%" />
</p>
<p align="center">
  <sub><b>Skills 日常主控台</b> — <code>Active</code> 与 <code>Retired</code> 归档双视图，一屏统管三档可见性（<code>always</code> / <code>discoverable</code> / <code>manual</code>）、多机与公私 <code>Profiles</code>、领域 <code>Scenes</code>、描述锁与声明式 <code>Local Patch</code> 钩子。</sub>
</p>

## 快速开始

将下面这句话直接发给 **Claude Code、Cursor、Pi、Codex、Antigravity、Windsurf** 或任何具备终端能力的 Agent：

```text
请阅读 https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/INSTALL.md 并帮我完成 ntn-skills 的安装与初始化。
```

你的 Agent 会自动检测本机环境、安装 CLI（空白新库自动挂载内置 `ntn-skills` 引导技能，库内已纳管 `ntn-skills` 时自动按库内可见性退让）、引导你将 Notion Token 写入 `0600` 本地文件（绝不经聊天记录泄露），一键创建 Notion 3 表、开启后台增量同步并用 `ntn-skills doctor` 验收。

<details>
<summary>偏好手动安装？点击展开</summary>

```bash
# 1. 通过 npm / Bun 一键全局安装 CLI（需 Node >= 20 或 Bun >= 1.2；使用 Pi 可用下方 install.sh --with-pi）
npm install -g ntn-skills && ntn-skills skill --install
# 备选（含 Pi 扩展挂载）：curl -fsSL https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/scripts/install.sh | bash -s -- --with-pi

# 2. 写入 Notion Integration Token（强制 0600 权限，原生遵循 XDG_CONFIG_HOME）
mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills"
cat > "${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills/credentials.env" <<'EOF'
NOTION_TOKEN=ntn_你的令牌
# 可选：避免 GitHub API 限流及拉取私有 GitHub 技能仓
# GITHUB_TOKEN=ghp_你的令牌
EOF
chmod 600 "${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills/credentials.env"

# 3. 传入空白 Notion 页面 URL（自动建 3 表 + 默认开启 discoverable 预物化 + 首次同步）或已有 Library URL
ntn-skills init --root "https://www.notion.so/你的页面链接"

# 4. 开启原生后台静默增量同步（macOS launchd / Linux systemd）
ntn-skills schedule install

# 5. 一键体检验收（预期 0 fail）
ntn-skills doctor --strict
ntn-skills skill                # 直接打印随当前二进制内置的权威 Agent 指南
```

</details>

**运行前提**：macOS（`launchd`、系统废纸篓）或 Linux / WSL2（`systemd --user`、XDG 回收站）；`git` + **Node.js `>= 20`** 或 **[Bun](https://bun.sh) `>= 1.2.0`**；以及授权给目标 Notion 根页面的 [Notion 内部集成令牌](https://www.notion.so/profile/integrations)。开箱支持 Claude Code、Codex、Cursor、Pi、Antigravity、Windsurf 等任意本地文件技能宿主。

## Skill 全生命周期流转

```mermaid
flowchart TD
  S1["1. 引入与孵化: source add | new [--pending]"] --> S2["2. 三层只读投影: sync -> store/ (always | discoverable | manual)"]
  S2 --> S3A["3a. 零分叉微调: set --description / --patch (Custom Main = false)"]
  S2 --> S3B["3b. 沙箱覆盖: edit -> 测试 -> diff --remote -> push (或 push --overwrite --adopt)"]
  S3B -- "reset-overlay (一键还原上游)" --> S2
  S3A --> S4A["4a. 自有仓直推毕业: migrate / graduate --to-repo <repo> --push"]
  S3B --> S4A
  S3A --> S4B["4b. 受保护分支 PR: migrate --pr -> 合并后 sync --upstream --all | attach --clear-patches"]
  S3B --> S4B
  S4A --> S2
  S4B --> S2
  S2 --> S5["5. 按血缘退出: rm <src/name> [--into <target>] | rm --rm-from-repo --push | 跨仓 migrate"]
```

| 阶段 | 标准命令 | 控制面与本机收敛结果 |
| :--- | :--- | :--- |
| **① 引入与孵化** | `source add <url> [--root skills]` / `new [<dir...>] [--pending]` | 创建 `Sources` + `Skills` 行；原地孵化目录在远端提交且本地 `store/` 校验落盘后才移入废纸篓并输出三平面 `Landing Receipt` |
| **② 三层只读投影** | `sync [--full \| --upstream --all]` / `export` | 直读 Data Source（2 分钟重叠窗口 + 子树哈希剪枝），发布 `0444/0555` `store/`、`by-name/`、`by-source/` 逻辑软链与只读封存 `:copy` |
| **③ 渐进无损定制** | `set <name> --description / --patch` 或 `edit -> diff --remote -> push` | 锁定 `Custom Description` / `Local Patch`（保持 `Custom Main = false`），或写入 `Files` `override\|delete` 覆盖层（`Custom Main = true`） |
| **④ Git 毕业收敛** | `migrate <name> --to-repo <dir> [--push \| --pr]` | `--push` 原地改绑并清空覆盖层；`--pr` 合并前保留 Notion 兜底（合并后同源跑 `sync --upstream --all` 归零，新草稿/跨仓跑 `attach --clear-patches`） |
| **⑤ 按血缘退出** | `rm <src/name> [--into <target>]` / `rm ... --rm-from-repo --push` | 第三方保留 `Status = retired` 防回流墓碑（`--into` 自动注册 `@alias` 并改绑 `Requires`）；自有仓双边物理清理并移入 Notion 回收站 |

<p align="center">
  <img src="./docs/assets/03-skill-side-peek.png" alt="ntn-skills 单技能 Side Peek 抽屉展示 Upstream Files 子页与 SKILL.md 热补丁正文" width="100%" />
</p>
<p align="center">
  <sub><b>单技能 Side Peek 抽屉与热补丁预览</b> — 展开 <code>k8s-incident-triage</code> 查看 <code>Source Path</code>、<code>Requires</code>、<code>Revision</code>、正文第 1 行只读 <code>Upstream Files</code> 子页及 <code>SKILL.md</code> 定制正文。</sub>
</p>

## 核心最佳实践（Human × Agent 协同准则）

1. **99% 消费态与 1% 维护态严格分离**：日常任务零网络请求直读 `~/.agents/skills/<name>`（`always`）、`skill-catalog` -> `by-name/<name>/SKILL.md`（`discoverable`）或 `$skill` / `skill_load`（`manual`）。仅在维护技能库时加载内置 `ntn-skills` 手册（`ntn-skills skill`），严禁原地改软链/`:copy`/`store/`（误改走 `push "<dir>" --to "<source/name>" --overwrite --adopt` 抢救），严禁调 `notion-update-page` 等通用页面写接口。
2. **三层 `Visibility` 严控上下文预算**：`always` 控制在 10～30 个高频底座/路由，50～250 个领域技能设为 `discoverable` 按 5～8 个 `Scenes` 分片，1,000+ 社区导入留 `manual`（结合 `ntn-skills status` 30 天 `Hot Loads` 动态升降级）。
3. **先 `set` 零分叉补丁，后 `edit` 沙箱覆盖**：优先用 `set <skill> --description "..."` 与 `--patch '@replace "OldHost" => "your agent"'`（保持 `Custom Main = false` 自动跟进上游并跳过代码块/反引号）；仅改脚本或重写正文时走 `edit -> push`。
4. **绑定 `local_upstreams` 实现双入口自动归零**：将自有技能仓（或 `"readonly": true` 桌面 `.app` 技能目录）登记至 `config.json`，`sync --upstream --all` 会在 PR/提交合入后自动推进 `Pinned Commit` 并将已吸收的 `Custom Main`、`Local Patch` 与冗余 Overlay 归零。
5. **`Profiles` 隔离与血缘合并消歧**：按宿主/机器配置 `config.profiles`（用 `--profile <p>` 或 `--all-profiles` 跨面检索），跨源重名显式写 `<source>/<skill>`，合并不再使用的旧技能统一走 `rm <old> --into <target>` 自动继承 `@alias` 并改绑 `Requires`。

## 架构总览

```mermaid
flowchart LR
  subgraph Control["Notion 控制面 (人类可视化工作台)"]
    SRC["Sources (Git 仓库源)"] --> SKL["Skills (路由与 SKILL.md)"]
    FIL["Files (附属资产与差异层)"] --> SKL
  end
  subgraph Local["本机只读运行时 ($XDG_DATA_HOME/ntn-skills)"]
    CAT["catalog.json & manifest.json"] --> STO["只读快照 store/ (0444/0555 · by-name/ & by-source/)"]
  end
  subgraph Hosts["跨宿主零延迟消费层"]
    EXP["~/.agents/skills/ 或只读封存 :copy"] --> ANY["任意宿主 (两跳本地 Read)"]
    PI["Pi 扩展与内置 stdio MCP"]
  end
  Control -- "每 12 分钟增量同步 (launchd / systemd)" --> CAT
  STO -- "原子软链 / 只读封存副本" --> EXP
  CAT --> PI
  STO --> PI
```

### 极简三表结构与本机 `config.json`

| 数据表 | 职责 | 核心字段 |
| :--- | :--- | :--- |
| **`Sources`** | 管理外部上游与自有私有 Git 仓库 | `Name`、`Repo URL`、`Ref`、`Pinned Commit`、`Policy` (`track \| pinned \| manual`)、`Root Prefix`、`Enabled`、`Last Checked`、`Skills` |
| **`Skills`** | 技能总目录、三档可见性路由、零分叉定制与 `SKILL.md` 正文 | `Name`（`a-b-c` slug）、`Description`、`Enabled`、`Visibility` (`always \| discoverable \| manual`)、`Profiles`、`Scenes`、`Requires`、`Origin`、`Source Path`、`Custom Main`、`Custom Description`、`Local Patch`、`Status` (`active \| draft \| retired`)、`Revision`、`Preview Hash`、`Supporting Files` |
| **`Files`** | 自有附属文件（`ntn-text` 无损代码块）与上游差异补丁 | `Name`、`Skill`、`Path`、`Status` (`override \| delete`)、`Executable`、`SHA256`、`External URL`、`Attachment` |

> **子树哈希剪枝与资产边界**：未改动的上游技能在 `Files` 表占 **0 行**（首行挂载只读 `Upstream Files` 子页）。`Sources.Root Prefix` 支持逗号多根与 `*/skill` 嵌套发现并自动过滤 `test/fixtures/.agents/dist` 镜像，未改动兄弟技能触发 **0 次 Notion 写入**。大体积二进制统一沉淀入 Git Source 或走 `External URL + SHA256`（`doctor` 自动巡检 `encoded_binary_payload` 与 `retained_resource_stub`）。

<p align="center">
  <img src="./docs/assets/02-sources-and-files.png" alt="ntn-skills Sources 与 Files 上下游联动及零冗余差异表" width="100%" />
</p>

```jsonc
{
  "profiles": ["default", "pro"],
  "export_ignore": ["acme-internal-*"],
  "local_upstreams": [{ "dir": "~/code/my-skills", "source": "my-skills" }],
  "exports": [
    { "dir": "~/.agents/skills", "profiles": ["default", "pro"], "default_only": true, "mode": "symlink" },
    { "dir": "${HOME}/.custom-agent/workflows", "profiles": ["default"], "default_only": true, "mode": "copy" }
  ]
}
```

## 命令速查

所有命令在非交互调用时默认自动解绑 `stdin`，传入 `--json` 时无论成功或报错均在 `stdout` 输出唯一合法 JSON `{ ok: false, error: { code, tag, kind, exitCode, message, details, hints } }`。完整参数详见随包内置指南 [`skills/ntn-skills/SKILL.md`](./skills/ntn-skills/SKILL.md)（`ntn-skills skill`）。

```bash
# 初始化、配置管理、体检、垃圾回收与自升级（:copy 默认 0444/0555 只读封存；需运行时写入时用 :copy:writable）
ntn-skills init [--root <notion-page-url>] [--export ~/.agents/skills] [--export '${HOME}/.custom-agent/workflows:copy'] [--mode symlink|copy] [--profile default,pro] [--prefetch discoverable]
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall]
ntn-skills config show [--json]
ntn-skills config ignore [--add <pattern...>] [--rm <pattern...>] [--target <export-dir>] [--no-sync] [--dry-run] [--json]
ntn-skills doctor [--strict] [--json]
ntn-skills status [--days 30] [--profile <p> | --all-profiles] [--json]
ntn-skills gc [--dry-run] [--grace-hours 24] [--no-git-gc] [--json]
ntn-skills self-update [--check] [--target <vX.Y.Z>] [--json]
ntn-skills telemetry [--hours 24] [--json]

# 单向同步、离线检索、自描述 SkillPacket 加载、脚本运行与多目标切片导出
ntn-skills sync [--upstream [--all | --include-manual] [--strict-drift]] [--full] [--dry-run] [--coalesce] [--self-update] [--json]
ntn-skills find [query] [--scene <scene>] [--source <source>] [--visibility always|discoverable|manual] [--profile <p> | --all-profiles] [--json]
ntn-skills info <name-or-source/name> [--no-materialize] [--profile <p> | --all-profiles] [--json]
ntn-skills load <name-or-source/name> [<file...>] [--refresh] [--json]
ntn-skills path <name-or-source/name> [<subpath>] [--refresh] [--json]
ntn-skills run [--runner <program>] [--stdin] [--refresh] [--json] <name-or-source/name> [<script>] [--] [<arg...>]
ntn-skills pack <name-or-source/name> [-o <file-or-dir>] [--format zip|tar.gz] [--with-requires] [--path-only] [--refresh] [--json]
ntn-skills export [--to <dir[:symlink|:copy|:copy:writable]> --skills a,b | --spec ./exports.spec.json] [--exclude c] [--with-requires | --no-requires] [--no-router] [--force] [--dry-run] [--json]

# 隔离沙箱编辑、误改收编抢救、声明式调优、Git 毕业与血缘安全退役
WORKDIR=$(ntn-skills edit "<name-or-source/name>" [--reuse | --new])
ntn-skills diff "<workdir-or-name-or-source/name>" --remote
ntn-skills push [<workdir-or-name-or-source/name...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--json]
ntn-skills push <plain-dir> --overwrite [--to <name-or-source/name>] [--adopt | --no-adopt] [--force-description] [--dry-run] [--json]
ntn-skills abort [<workdir-or-name-or-source/name...>] [--unchanged] [--dry-run] [--json]
ntn-skills work list [--json]
ntn-skills work clean [--days 7] [--force-dirty] [--dry-run] [--json]
ntn-skills new [<dir...>] [--pending] [--name <slug>] [--always | --discoverable | --manual] [--draft] [--profiles default] [--scenes ops] [--adopt | --no-adopt] [--dry-run] [--json]
ntn-skills set [<name-or-source/name...>] [--always | --discoverable | --manual] [--enable | --disable] [--add-profile <p>] [--add-scene <s>] [--require <dep>] [--add-alias <slug>] [--rm-alias <slug>] [--description <text> | --reset-description] [--patch <rules> | --clear-patch]
ntn-skills migrate <name-or-source/name...> --to-repo ~/code/my-skills [--from-repo <old-repo>] [--push | --pr [--branch <b>] [--base main]] [--dry-run] [--json] # 别名: graduate
ntn-skills pull [<name-or-source/name...>] [--into <parent-dir>] [--manifest <path>] [--save] [--prune] [--check] [--with-requires] [--no-bake-patch] [--force] [--dry-run] [--json] # 或: pull <name> <skill-dir> --clean
ntn-skills attach [<name-or-source/name...>] --source <source> [--path <subdir>] [--all-matching] [--clear-patches] [--rm-from-repo <old-repo> [--push]] [--dry-run]
ntn-skills detach <name-or-source/name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]
ntn-skills reset-overlay <name-or-source/name> [<file-path>]
ntn-skills rm <name-or-source/name...> [--into <target> [--rewire-requires] | --force] [--rm-from-repo [--from-repo <owned-git-repo>] [--push]] [--archive] [--dry-run] [--json]

# 上游 Git 源、原生后台定时同步与只读 stdio MCP
ntn-skills source add <repo-url> [--name <name>] [--ref main] [--root skills] [--policy track|pinned|manual] [--profiles company] [--discoverable] [--scenes ops,coding]
ntn-skills source list | info <source> | set <source> [--policy ...] [--root ...] | sync <source> [--prune] [--update-pinned]
ntn-skills upstream check [<source>] [--all] [--strict-drift] | apply [<source>] [--all] [--sync] [--dry-run]
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] | status | run <sync|sync-full|upstream> | uninstall | export <dagu|github-actions|crontab>
ntn-skills mcp [--library <uuid>] [--scenes ops,coding] [--instructions "<text>"]
```

### 内置只读 MCP Server 与 Pi 扩展

- **只读 `stdio` MCP（`ntn-skills mcp`）**：暴露 `skill_find`（支持 `query`、`scene`、`source`、`visibility`、`profile`、`all_profiles`）与 `skill_load`（支持 `<source>/<skill>`、`files: ["references/guide.md"]` 同次随载与逻辑 `Requires` 路径），`readOnlyHint: true`。在任意 MCP 宿主配置 `{ "command": "ntn-skills", "args": ["mcp"] }` 即可接入。
- **Pi 扩展（`install.sh --with-pi`）**：统一寻址当前工作区 `.agents/skills`（`$local/<skill>`）与 Notion 技能（`$skill`、`$source/skill`、`$native/skill`、`$skill/<subpath>` 四元组文件级去重），完整保全 Pi 结构化 `<codemode>` / `<mcp_servers>` 提示词段，提供 `tool_call` `realpath` 只读写保护与 `/skills` 冲突诊断。

## 生态位与方案对比

| 对比维度 | 纯本地 / Git 软链 | 多 Agent 网关 / 运行时 | `ntn-skills` |
| :--- | :--- | :--- | :--- |
| **真相源** | 本地目录与 Git 提交；跨机同步需手维护 | 本地 `library.json` + 桌面/TUI/CLI；可选加密同步 | Notion 3 表控制面 + Git 上游 -> `0444/0555` 只读本地快照 |
| **规模与治理** | 扁平清单，缺多维视图与热度统计 | 按 Agent 勾选、单机 `off-here` 与单入口路由 | 50–1,000+ 技能；Notion 多维视图 + 离线 `status` 30 天 `Hot Loads` |
| **上游与补丁** | Git submodule 或长期维护 Fork | Git 更新（本地改动默认跳过，除非 `--replace-edits`） | 子树哈希剪枝 `track\|pinned\|manual` 源、零分叉 `Local Patch`、Overlay 与 `--push`/`--pr` 毕业 |
| **上下文切片** | 默认全挂顶层，依赖闭合靠手工 | 按 Agent/项目分发软链或副本 + 本地路由 | 三层可见性、`skill-catalog`、`--skills`/`bundles`/`--spec`、`Requires` 闭合与云端 `scope` 只读围栏 |
| **边界与组合** | 零 SaaS 依赖；适合 `< 20` 个静态技能 | 离线优先运行底座（模型路由、MCP、全局指令） | 需 Notion Token 与定时同步；适合多上游跨机器大规模技能治理（推荐与多 Agent 网关互补搭配） |

## 多租户宿主共存、本地 App 源与受限云端 Worker

- **五阶导出冲突状态机与旁路只读雷达**：精确区分健康/脏受管槽位、物理占槽 `slotCollisions`（`same_origin_unpacked` 抢救 vs `foreign_occupant` 保护）、异名遮蔽 `[name_shadowing]`、合法外部邻居（`export_ignore` / 外部指纹）与 `unmanagedNewDirs`（`new --pending`）。`auto_audit_host_dirs`（默认 `true`）与 `extra_audit_dirs` 只读巡检未纳入导出的宿主目录并独立归入 `Host Radar:`。
- **无仓本地 App 技能治理**：`local_upstreams[].readonly: true` 单向同步 `.app` 内置技能并在全反向写仓入口硬拦截；异机缺失的 `file://` 源自动软跳过（`skipped_unreachable_local_source`）；`foreign_tame`（`mode: "trash" | "vendor"`）在敏感扫描后将无开关外部注入收容至 `<vendor_dir>/<slug>/.ntn-vendor-tamed.json`。
- **云端受限作用域围栏（`scope` & `readonly`）**：在 `config.json` 配置 `"readonly": true` 与 `"scope": { "profiles": ["cursor"], "strict": true, "readonly": true }` 可将过滤条件下推至 Notion（仅拉取范围内技能及 `Requires` 闭包，越界元数据零落盘），越界查询与写命令分别以 `scope_restricted` / `readonly_mode`（退出码 `2`）硬拒，并在 Linux 自动发现 `/dev/shm/ntn-skills-$UID/credentials.env`（`0700`/`0600`）内存凭据。

## 安全与数据边界

- **日常消费零网络访问与只读封存**：日常会话仅读取本地 `0444/0555` 文件；仅显式运行 CLI 或定时同步时访问 `api.notion.com` 与配置的 Git 远端。本地统计与 `2 MiB` 轮转日志绝不外发。
- **双重敏感拦截与便携性门禁**：`credentials.env` 强制 `0600` 权限；`new`、`push` 与 `migrate` 上传前阻断越界软链、敏感文件名及所有文本文件内嵌的私钥/高置信 Token；`doctor` 静态巡检 `path_portability`、`authoring_portability`、`encoded_binary_payload` 与 `retained_resource_stub`。
- **双轨删除安全与形式化验证**：用户目录、编辑工作区（`work clean` 默认保护脏工作区）及 `--force` 脏副本统一移入系统废纸篓，内部可重建缓存（`ntn-skills gc`）与已校验干净的 v2 `:copy` 快照直接物理释放磁盘块。核心同步、不可变发布、血缘迁移、崩溃续推、`:copy`/内置技能退让与 Pi 预取不变量由 [`verification/`](./verification) 下 6 套 TLA+ 模型 + 23 个反例配置完成模型检验。

## 升级、卸载与开发治理

```bash
# 升级至最新稳定版（npm 全局安装或源码 release/.git 自升级）
npm install -g ntn-skills@latest   # 或运行: ntn-skills self-update

# 干净卸载本机运行时（绝不会删除你的 Notion 云端数据）
ntn-skills schedule uninstall && ntn-skills skill --uninstall

# 本地贡献者全量质量门
bun install
NTN_SKILLS_TEST_ONLY=1 bun run check   # 治理门禁、biome lint、tsgo 类型检查、构建打包冒烟与并行测试
bash verification/run-tlc.sh           # 6 套 TLA+ 形式化安全模型 + 23 个单故障反例配置检验
```

[贡献指南 (`CONTRIBUTING.md`)](./CONTRIBUTING.md) · [安全策略 (`SECURITY.md`)](./SECURITY.md) · [变更日志 (`CHANGELOG.md`)](./CHANGELOG.md) · [MIT 许可证 (`LICENSE`)](./LICENSE)
