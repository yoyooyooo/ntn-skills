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

---

`ntn-skills` 将 **Notion 的 3 张数据表**（`Sources`、`Skills`、`Files`）作为可视化、跨机器同步的技能控制面；同时在消费侧彻底去耦合，通过只读不可变快照、标准软链（`~/.agents/skills`）、默认只读封存的受管副本目录（`:copy` 模式）与自动合成的本地目录路由技能（`skill-catalog`），在任何 Agent 宿主上实现 **0 毫秒纯本地读取消费**。

日常业务对话不挂重型 MCP、不发 Notion 网络请求、不塞爆默认上下文；而你随时可以在 Notion 网页或手机上改分组、调可见性、写草稿，或让 Agent 在安全沙箱中给任意上游技能打热补丁并沉淀回 Git。

<p align="center">
  <img src="./docs/assets/01-skills-control-plane.png" alt="ntn-skills Notion Skills 主控台 Active 与 Retired 视图" width="100%" />
</p>
<p align="center">
  <sub><b>Skills 日常主控台</b> — <code>Active</code> 与 <code>Retired</code> 归档双视图，一屏统管三档可见性（<code>always</code> / <code>discoverable</code> / <code>manual</code>）、多机与公私 <code>Profiles</code>、领域 <code>Scenes</code>、描述锁与声明式 <code>Local Patch</code> 钩子。</sub>
</p>

---

## 快速开始

将下面这句话直接发给 **Claude Code、Cursor、Pi、Codex、Antigravity、Windsurf** 或任何具备终端能力的 Agent：

```text
请阅读 https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/INSTALL.md 并帮我完成 ntn-skills 的安装与初始化。
```

你的 Agent 会自动检测本机环境、安装 CLI（自动挂载随包内置的 `ntn-skills` 管理技能）、引导你将 Notion Token 写入 `0600` 权限的本地文件（绝不经聊天记录泄露），并在你提供的空白 Notion 页面上一键创建纯净 3 表、开启后台增量同步，最后用 `ntn-skills doctor` 完成验收。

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
ntn-skills doctor
ntn-skills skill                # 直接打印随当前二进制内置的权威 Agent 指南
```

</details>

### 运行前提与支持平台

- **操作系统**：macOS（原生 `launchd` 定时同步与系统废纸篓）与 Linux（`systemd --user` 定时同步与 XDG 回收站）；Windows 建议通过 WSL2 运行。
- **运行依赖**：`git`，以及 **Node.js `>= 20`**（支持 `npm install -g ntn-skills` 直接运行）或 **[Bun](https://bun.sh) `>= 1.2.0`**。
- **Notion 准备**：一个 [Notion 内部集成令牌](https://www.notion.so/profile/integrations)，并将该集成授权给你准备的一个空白 Notion 页面（或已有 `ntn-skills` 根页面）。
- **宿主兼容**：开箱兼容 Claude Code、Codex、Cursor、Pi、Antigravity、Windsurf、Custom Agent（`${HOME}/.custom-agent/workflows:copy`）及所有支持从本地目录读取 `SKILL.md` 的 Agent 环境。

---

## Skill 全生命周期流转

每一个技能从外部引入或草稿孵化、零延迟三层投影消费、渐进式无损定制，到毕业沉淀回 Git 与按血缘退出，遵循确定性的五阶段闭环：

```mermaid
flowchart TD
  S1["1. 引入与孵化 (Intake & Draft)
source add repo-url | new dir / new --pending"]
  S2["2. 权威面与三层消费 (SSoT & 3-Tier Projection)
Notion 三表控制面 -> sync -> 只读 store/ (0444/0555)
always: 软链 / 只读封存 :copy | discoverable: skill-catalog | manual: $skill / load"]
  S3A["3a. 零分叉微调 (首选)
set skill --description / --patch
Custom Main = false (持续自动吸收上游更新)"]
  S3B["3b. 安全沙箱覆盖闭环
edit -> 本地测试 -> diff --remote -> push
Custom Main = true + Files override/delete
(误改消费目录抢救: push dir --to source/name --overwrite --adopt)"]
  S4A["4a. 自有仓一键毕业
migrate / graduate skill --to-repo repo --push
原子推送 Git + 原地改绑 Origin + 覆盖层归零"]
  S4B["4b. 受保护分支 PR 与自动收敛
migrate skill --to-repo repo --pr (合并前严禁 reset-overlay 或 rm)
PR 合并后: 同源已绑定 -> sync --upstream --all | 新草稿/跨仓 -> attach --clear-patches"]
  S5["5. 按血缘精准退出 (Provenance-Aware Exit)
第三方仓: rm source/name (软退役保留防回流墓碑)
自有仓: rm source/name --rm-from-repo --push (双边删除 + Notion 回收站)
跨仓迁移 (A != B): migrate name --to-repo B --from-repo A --push"]

  S1 --> S2
  S2 --> S3A
  S2 --> S3B
  S3B -- "reset-overlay (一键还原上游)" --> S2
  S3A --> S4A
  S3B --> S4A
  S3A --> S4B
  S3B --> S4B
  S4A --> S2
  S4B --> S2
  S2 --> S5
```

| 阶段 | 核心场景 | 标准命令 | 控制面状态变化 | 本机消费投影 |
| :--- | :--- | :--- | :--- | :--- |
| **① 引入与孵化** | 接入上游/自有 Git 源或收编本地草稿 | `source add <url> [--root skills]` / `new [<dir...>] [--pending]` | 写入 `Sources` 与 `Skills` 行（绑定 `Origin` 或留空作为纯草稿） | 本地源目录移入废纸篓，原地切换为受管软链或编入 `skill-catalog` |
| **② 权威面与三层投影** | 将 Notion 与 Git 真值单向拉取落盘 | `sync [--full \| --upstream --all]` / `export` | 直读底层 Data Source（2 分钟重叠窗口 + 子树哈希剪枝） | 物化 `0444/0555` `store/`、`by-name/`、`by-source/`、软链及只读封存 `:copy` |
| **③ 渐进式无损定制** | 调选路描述/宿主词，或改脚本与正文 | `set <name> --description / --patch` 或 `edit -> diff --remote -> push` | 锁定 `Custom Description` / `Local Patch`，或置 `Custom Main = true` + `Files` 差异层 | 合成「Git 基线 + Notion 补丁」快照（`effectiveRev` 跨机器原子切换） |
| **④ Git 毕业与自动收敛** | 将成熟草稿或热补丁定稿回流至 Git | `migrate <name> --to-repo <dir> [--push \| --pr]`（合并后跑 `sync --upstream --all` 或 `attach <name> --source <src> --clear-patches`） | `--push` 原地改绑并清空覆盖层；`--pr` 合并前保留兜底（**严禁在合并前跑 `reset-overlay` 或 `rm`**）：合并后同源已有技能跑 `sync --upstream --all` 自动归零，未绑定新草稿或跨仓 PR 跑 `attach --clear-patches` 改绑收口 | 收敛回干净上游版本，`Skill ID` 与 `Requires` 依赖关系 100% 不断链 |
| **⑤ 按血缘精准退出** | 剔除无用技能、双边下线或跨仓搬家 | `rm <source/name>` / `rm <source/name> --rm-from-repo --push` / `migrate <name> --to-repo B --from-repo A --push` | 第三方保留 `Status = retired` 墓碑；自有仓移入 Notion 回收站；跨仓原子改绑 `Origin` | 自动撤回所有已同步机器上的软链或受管 `:copy` 副本 |

<p align="center">
  <img src="./docs/assets/03-skill-side-peek.png" alt="ntn-skills 单技能 Side Peek 抽屉展示 Upstream Files 子页与 SKILL.md 热补丁正文" width="100%" />
</p>
<p align="center">
  <sub><b>单技能 Side Peek 抽屉与热补丁预览</b> — 展开 <code>k8s-incident-triage</code> 查看 <code>Source Path</code>、<code>Requires</code>、<code>Revision</code>、正文第 1 行只读 <code>Upstream Files</code> 子页及 <code>SKILL.md</code> 定制正文。</sub>
</p>

| Agent 状态 | 触发时机 | Agent 看到与执行的内容 |
| :--- | :--- | :--- |
| **日常干活（消费态，99% 会话）** | 所有普通编码、调研、设计、运维任务 | **零 Notion 感知、0 网络请求**：顶层直读 `always` 技能，通过 `skill-catalog` 两跳纯文件直读 `discoverable` 技能，通过 `$skill`、`skill_find / skill_load` 或 `ntn-skills load` 按需唤醒 `manual` 长尾储备；严禁原地修改 `exports/`、`:copy` 或 `store/`。 |
| **技能维护（管理态，1% 会话）** | 仅当明确要求安装、导入、创建、打补丁或排障技能库时 | 读取随 CLI 内置的 **`ntn-skills`** 手册（`ntn-skills skill`），走 `set` 或隔离 `edit -> diff --remote -> push` / `migrate` 闭环，完活后将临时工作区移入系统废纸篓。 |

---

## 核心最佳实践（Human × Agent 协同准则）

1. **消费投影只读封存；Agent 走 `edit/push` 沙箱且禁调通用 Notion API；人类可网页微调并由 `sync` 收敛**
   - *做法*：Agent 改任何技能必须走 `ntn-skills edit "<source/name>" -> 本地测试 -> diff --remote -> push`（若不慎原地改了导出目录，用 `push "<dir>" --to "<source/name>" --overwrite --adopt` 一键收编抢救），严禁直接改软链/`:copy`/`store/`，也严禁调用 `notion-update-page` 等通用 Notion 工具；人类可随时在 Notion 网页/手机改属性或草稿正文（改上游技能正文需同时勾选 `Custom Main`）。
   - *原因*：`store/` 与 `:copy` 默认 `0444/0555` 只读封存（配 v2 SHA-256 脏保护），防静默漂移；通用 Notion 写接口会破坏首行 `Upstream Files` 子页锚点、`Preview Hash` / `Revision` 锁及代码块/二进制分片契约。
2. **用 `always / discoverable / manual` 三层可见度严控上下文预算**
   - *做法*：`always` 严控在 **15～30 个**高频底座与路由技能；**50～250 个**领域专长设为 `discoverable` 并按 **5～8 个粗粒度 `Scenes`**（`coding`、`ops`、`design`、`research`、`automation`）分片；**1,000+ 个**外部整仓储备留在 `manual`。定期看 `ntn-skills status` 的 30 天 `Hot Loads` 决定升降级。
   - *原因*：让每轮会话的顶层提示词开销恒定为 $O(1)$，同时保证所有 `discoverable` 技能两次本地文件读取即可直达。
3. **遵循「先 `set` 零分叉补丁、后 `edit` 沙箱分叉」的渐进定制阶梯**
   - *做法*：优先用 `ntn-skills set <skill> --description "..."` 锁定选路边界，用 `--patch '@replace "OldHost" => "your agent"'` 做宿主术语替换或首尾注入（自动跳过代码块与行内反引号）；仅当需修改附属脚本或重写全文时才升级走 `edit -> push`。
   - *原因*：保持 `Custom Main = false` 可免维护合并、持续自动吸收上游 Git 更新，且 `doctor` 与 `sync` 会自动校验补丁语法与 0 命中失效规则。
4. **在 `local_upstreams` 绑定自有仓工作树，实现双入口编辑与 `sync --upstream` 自动归零收敛**
   - *做法*：将个人/团队自有 Git 技能仓（及桌面 App 自带技能目录）配入 `~/.config/ntn-skills/config.json` 的 `local_upstreams`，手动或定时运行 `ntn-skills sync --upstream --all`。
   - *原因*：无论通过 `migrate --push` 直推、同源 `--pr` 合入受保护分支（PR 合并前切勿执行 `reset-overlay` 或 `rm`；未绑定新草稿或跨仓 `--pr` 合并后执行 `attach <name> --source <src> --clear-patches`），还是直接在 Git 仓提交推送，`sync --upstream --all` 都会推进 `Pinned Commit`，并在上游内容追平后自动将 Notion 的 `Custom Main`、已吸收的 `Local Patch` 与冗余 Overlay 归零。
5. **用 `Profiles` 物理隔离常驻面，用 `--profile` 与 `<source>/<skill>` 按需跨面调阅与同名消歧**
   - *做法*：按机器/组织配置 `config.profiles`（如桌面机 `["default", "pro"]`、服务器 `["default"]`、团队专属 `["company"]`）；跨 Profile 检索用 `find/status --profile <p>`（或 `--all-profiles`，CLI / MCP / Pi 全端一致），跨源同名技能显式写 `<source>/<skill>`（Pi 中写 `$source/skill`）。
   - *原因*：既不让非当前环境技能污染常驻导出目录，又能离线调阅全库快照，彻底杜绝多源同名静默误取首项。
6. **按技能血缘匹配精准退出动作**
   - *做法*：外部第三方仓不想要的子技能跑 `ntn-skills rm <source/name>`；已在 `local_upstreams` 绑定的自有仓技能跑 `ntn-skills rm <name...> --rm-from-repo --push`；跨仓迁移跑 `ntn-skills migrate <name...> --to-repo <repo-B> --from-repo <repo-A> --push`（`--from-repo` 仅限跨仓 `Repo A != Repo B`）。
   - *原因*：第三方软退役保留 `Origin` 墓碑防止上游新提交死灰复燃；自有仓执行事务级 Git 删除 + Notion 回收站双边清理；跨仓因果改绑确保 `Skill ID` 与 `Requires` 零断链。

---

## 架构总览

```mermaid
flowchart LR
  subgraph Control["Notion 控制面 (人类可视化工作台)"]
    SRC["Sources 表
(外部与私有 Git 源)"]
    SKL["Skills 表
(Visibility / Scenes / SKILL.md)"]
    FIL["Files 表
(草稿附属文件 & 热补丁差异层)"]
  end

  subgraph Local["本机只读运行时 ($XDG_DATA_HOME/ntn-skills)"]
    CAT["catalog.json & manifest.json
(增量游标 + 静态机器可读清单)"]
    STO["只读不可变快照 store/
(0444/0555 · by-name/ & by-source/)"]
  end

  subgraph Hosts["跨宿主零延迟消费层"]
    EXP["~/.agents/skills/ 或只读封存 :copy 目录
(always 技能 + 自动合成 skill-catalog)"]
    ANY["任意宿主 (Claude Code / Codex / Cursor / Antigravity / Custom Agent)
纯文件 Read 两跳直达"]
    PI["Pi 扩展与内置 MCP
($skill / skill_find / skill_load)"]
  end

  SRC --> SKL
  FIL --> SKL
  Control -- "每 12 分钟增量同步 (launchd / systemd)" --> CAT
  CAT --> STO
  STO -- "原子软链 / 只读封存副本" --> EXP
  EXP --> ANY
  CAT --> PI
  STO --> PI
```

---

## 极简三表结构

由 `ntn-skills init --root <空白页链接>` 自动创建并双向关联（同时通过 Notion Views API 自动将 `Skills` 默认主视图设为过滤 `Status != retired` 并创建独立的 `Retired` 归档视图；网页视图纯属人类仪表盘，`ntn-skills` 直连底层 Data Source 读取真值）：

| 数据表 | 职责 | 核心字段 |
| :--- | :--- | :--- |
| **`Sources`** | 管理外部上游与自有私有 Git 仓库 | `Name`、`Repo URL`、`Ref`、`Pinned Commit`、`Policy` (`track \| pinned \| manual`)、`Root Prefix`、`Enabled`、`Last Checked`、`Skills` |
| **`Skills`** | 技能总目录、三档可见性路由、本地无分叉定制与 `SKILL.md` 正文 | `Name`（规范小写 `a-b-c` slug）、`Description`、`Enabled`、`Visibility` (`always \| discoverable \| manual`)、`Profiles`、`Scenes`、`Requires`、`Origin`、`Source Path`、`Custom Main`、`Custom Description`、`Local Patch`、`Status` (`active \| draft \| retired`)、`Revision`、`Preview Hash`、`Supporting Files` |
| **`Files`** | 自有技能附属文件与上游技能差异补丁 | `Name`、`Skill`、`Path`、`Status` (`override \| delete`)、`Executable`、`SHA256`、`External URL`、`Attachment` |

> **子树哈希剪枝与零冗余**：未改动的上游技能在 `Files` 表占 **0 行**（上游文件清单挂载在技能页第 1 行的只读子页 `Upstream Files`）。`Sources.Root Prefix` 持久化子目录前缀，也支持嵌套的 `*/skill` 与 `tasks/*/skill`（技能名默认取父目录，只打包 `skill/` 内文件；同一 Source 的两个 root 发现同名技能会报错），并自动过滤 `test/fixtures/dist` 等镜像目录；多技能仓库有新提交时，未改动兄弟技能触发 **0 次 Notion 写入**。

<p align="center">
  <img src="./docs/assets/02-sources-and-files.png" alt="ntn-skills Sources 与 Files 上下游联动及零冗余差异表" width="100%" />
</p>
<p align="center">
  <sub><b>Sources 与 Files 上下游联动</b> — 支持 <code>track</code> / <code>pinned</code> / <code>manual</code> 策略与持久化 <code>Root Prefix</code> 的 Git 仓库源，搭配零冗余的 <code>Files</code> 差异表。</sub>
</p>

### 字段与本机 `config.json` 协同心智

Notion 控制面只声明**「逻辑属性」**，每台机器的 `~/.config/ntn-skills/config.json` 只声明**「本机物理挂载」**：

- **`Visibility`（何时占用上下文）**：
  - `always`（约 15～30 个高频底座与路由）：直接挂入宿主默认目录，每轮常驻；
  - `discoverable`（约 50～250 个领域专长）：预物化至 `by-name/` 与 `by-source/`，日常仅占 `skill-catalog` 的 $O(1)$ 常数索引；
  - `manual`（1,000+ 个外部长尾储备）：仅同步轻量元数据，由 `$skill`、`skill_load`、`Requires` 或 `load` 按需唤醒。
- **`Profiles`（投递边界）**：将 `Skills.Profiles`（空值默认 `["default"]`）与 `config.profiles` 及 `exports[i].profiles` 取交集，实现桌面/服务器（`pro`）、宿主（`claude`、`cursor`）或团队（`company`）隔离。
- **`Scenes`（目录物理分片与 MCP 沙箱）**：按场景切分 `skill-catalog/references/<scene>.md`（跨源同名项自动消歧为 `<source>/<slug>` 并指向 `by-source/<source>/<slug>/SKILL.md`），支持 `export --scene` 场景提权导出及 `ntn-skills mcp --scenes ops,coding` 服务端硬隔离。
- **网页端可选「一键退役 / 恢复上线」按钮**：可在活跃视图添加 `一键退役` 按钮（`Enabled -> 未勾选, Visibility -> manual, Status -> retired`），在 `Retired` 视图添加 `恢复上线` 按钮（`Enabled -> 已勾选, Status -> active`），零误触切换状态而不动废纸篓。

```jsonc
{
  "profiles": ["default", "pro"],
  "local_upstreams": [{ "dir": "~/code/my-skills", "source": "my-skills" }],
  "bundles": { "core-ops": ["dagu-automation", "k8s-incident-triage"] },
  "include_exports": ["~/code/team-workspace/exports.spec.json"],
  "exports": [
    { "dir": "~/.agents/skills", "profiles": ["default", "pro"], "default_only": true, "mode": "symlink" },
    { "dir": "${HOME}/.custom-agent/workflows", "profiles": ["default"], "default_only": true, "mode": "copy" }
  ]
}
```

---

## 命令速查

所有命令均支持 `--json`（报错时同样在 `stdout` 输出结构化 `{ ok: false, error: { code, tag, kind, exitCode, message, details, hints } }`）与非交互 `</dev/null`。

### 初始化、体检、离线检索、打包与同步
```bash
# 初始化或绑定技能库（:copy 默认 0444/0555 只读封存；仅当宿主运行时需在技能目录内写文件时才用 :copy:writable）
ntn-skills init [--root <notion-page-url>] [--export ~/.agents/skills] [--export '${HOME}/.custom-agent/workflows:copy'] [--mode symlink|copy] [--profile default,pro] [--prefetch discoverable]
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall]
ntn-skills doctor [--json]
ntn-skills status [--days 30] [--profile <p> | --all-profiles] [--json]
ntn-skills telemetry [--hours 24] [--json]

# 单向同步（加 --upstream [--all] 可一步完成「上游 Git 对账更新 + Notion -> 本机物化导出」闭环）
ntn-skills sync [--upstream [--all | --include-manual] [--strict-drift]] [--full] [--dry-run] [--coalesce] [--json]

# 零网络目录检索、按需物化与便携压缩包导出
ntn-skills find [关键词] [--scene <场景>] [--source <源>] [--visibility always|discoverable|manual] [--profile <p> | --all-profiles] [--json]
ntn-skills info <name-or-source/name> [--path] [--file <subpath>] [--no-materialize] [--profile <p> | --all-profiles] [--json]
ntn-skills load <name-or-source/name> [<file...>] [--refresh] [--path-only] [--json]
ntn-skills path <name-or-source/name> [<subpath>] [--refresh] [--json]
ntn-skills run [--runner <program>] [--refresh] [--json] <name-or-source/name> <script> [--] [<arg...>]
ntn-skills pack <name-or-source/name> [-o <file-or-dir>] [--format zip|tar.gz] [--with-requires] [--path-only] [--refresh] [--json]
```

### 精确白名单与声明式投影导出
```bash
# 对账同步配置中的全部导出目标（含 config.json 的 `bundles` 与 `include_exports`）
ntn-skills export [--force] [--dry-run] [--json]

# 按精确白名单投影（自动按需物化 manual 技能、默认闭合 Requires，支持 :copy 只读封存与 :copy:writable）
ntn-skills export --to <dir[:symlink|:copy|:copy:writable]> --skills skill-a,skill-b [--exclude noisy-dep] [--with-requires | --no-requires] [--no-router] [--mode symlink|copy] [--writable] [--force] [--dry-run] [--json]
ntn-skills export --spec ./exports.spec.json [--mode symlink|copy] [--writable] [--force] [--dry-run] [--json]
```

### 沙箱编辑、误改收编、批量元数据与归属流转
```bash
# 隔离工作区编辑闭环（diff / push / abort 均支持直接传 "$WORKDIR" 或 <name-or-source/name> 技能名！）
WORKDIR=$(ntn-skills edit "<name-or-source/name>" [--reuse | --new])
ntn-skills diff "<workdir-or-name-or-source/name>" --remote
ntn-skills push [<workdir-or-name-or-source/name...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--json]
ntn-skills abort [<workdir-or-name-or-source/name...>] [--unchanged] [--dry-run] [--json]
ntn-skills work list [--json]
ntn-skills work clean [--days 7] [--force-dirty] [--dry-run] [--json]   # 默认保护未推送脏工作区，传 --force-dirty 才一并回收
ntn-skills gc [--dry-run] [--grace-hours 24] [--no-git-gc] [--json]     # 可达性驱动的 store/ 历史快照与 repos/ 缓存回收

# 普通目录直推覆盖或误改消费目录一键抢救（位于配置导出目录内默认自动 --adopt 移入废纸篓并重建软链/只读 :copy）
ntn-skills push <plain-dir> --overwrite [--to <name-or-source/name>] [--adopt | --no-adopt] [--force-description] [--dry-run] [--json]

# 单个/批量新建草稿与零分叉声明式调优
ntn-skills new [<dir...>] [--pending] [--exclude <name,...>] [--include-symlinks] [--name <slug>] [--always | --discoverable | --manual] [--profiles default] [--scenes ops] [--adopt | --no-adopt] [--dry-run] [--json]
ntn-skills set [<name-or-source/name...>] [--source <source>] [--always | --discoverable | --manual] [--enable | --disable] \
  [--add-profile <p>] [--rm-profile <p>] [--add-scene <s>] [--rm-scene <s>] [--require <dep>] \
  [--description <text> | --reset-description] [--patch <rules> | --clear-patch]

# 入仓毕业（--push 直推或受保护分支 --pr）、跨仓搬家（--from-repo 仅限 Repo A != Repo B）、回退与按血缘退役
ntn-skills migrate <name-or-source/name...> --to-repo ~/code/my-skills [--source <src>] [--subdir skills] [--from-repo <old-repo>] [--push | --pr [--branch <b>] [--base main]] [--dry-run] [--json]
ntn-skills graduate <name-or-source/name...> --to-repo ~/code/my-skills [--push | --pr [--branch <b>] [--base main]] [--dry-run]
ntn-skills pull <name-or-source/name> <git-repo-skill-dir> --clean [--bake-patch]
ntn-skills attach [<name-or-source/name...>] --source <source> [--path <subdir>] [--all-matching] [--clear-patches] [--rm-from-repo <old-repo> [--push]] [--dry-run]
ntn-skills detach <name-or-source/name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]
ntn-skills reset-overlay <name-or-source/name> [<file-path>]
ntn-skills rm <name-or-source/name...> [--rm-from-repo [--from-repo <owned-git-repo>] [--push]] [--archive] [--dry-run] [--json]
```

### 上游源维护与后台定时调度
```bash
# 接入与治理 Git 源（持久化 --root 子目录前缀；外部社区仓默认 manual，主力仓可加 --discoverable）
ntn-skills source add <repo-url> [--name <name>] [--ref main] [--root skills] [--policy track|pinned|manual] [--profiles company] [--discoverable] [--scenes ops,coding]
ntn-skills source list [--json]
ntn-skills source info <source> [--json]
ntn-skills source set <source> [--policy track|pinned|manual] [--ref <branch>] [--root <prefix,...>] [--enable | --disable]
ntn-skills source sync <source> [--root <subdir>] [--prune] [--update-pinned] [--include-retired] [--visibility manual|discoverable|always | --discoverable] [--profiles <p1,p2>] [--dry-run] [--json]
ntn-skills upstream check [<source>] [--all | --include-manual] [--strict-drift] [--json]
ntn-skills upstream apply [<source>] [--all | --include-manual] [--sync] [--full] [--dry-run] [--max-sources 10] [--timeout-sec 900] [--strict-drift] [--json]

# 原生系统定时任务（macOS launchd / Linux systemd）与外部调度器模板导出
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] [--upstream-every 6h]
ntn-skills schedule status [--json]
ntn-skills schedule run <sync | sync-full | upstream> [--all] [--max-sources <n>] [--timeout-sec <sec>] [--strict-drift]
ntn-skills schedule uninstall
ntn-skills schedule export <dagu | github-actions | crontab> [--track-only] [--every 2h] [--max-sources <n>] [--timeout-sec <sec>]
```

---

## 内置只读 MCP Server（`ntn-skills mcp`）

任意支持标准 `stdio` JSON-RPC 2.0 MCP 的宿主（如 Claude Code、Cursor、Antigravity `agy`、Windsurf 等）均可按需检索与加载本地技能库：

```bash
ntn-skills mcp [--library <uuid>] [--scenes ops,coding] [--instructions "<text>"]
```

仅暴露 2 个只读工具（`readOnlyHint: true`）：
- **`skill_find`**：空调用返回各场景 `discoverable` 数量概览；支持 `query`、`scene`、`source`、`visibility`、`profile` 与 `all_profiles`（当前 Profile 0 命中但其他 Profile 有匹配时自动给出跨 Profile 提示）。
- **`skill_load`**：支持按 `<name>`、slug 或 `<source>/<skill>` 加载及通过 `files`（如 `['references/guide.md']`）同次随载附属文本文件，自动拦截多源同名歧义并返回候选清单，同时注入 `ntn-skills edit "<qualifiedName>"` 只读边界声明。

通用 `mcp_config.json` 配置示例（如需限定宿主仅可见特定场景，可将 `args` 设为 `["mcp", "--scenes", "ops,coding"]`）：

```json
{
  "mcpServers": {
    "ntn-skills": {
      "command": "ntn-skills",
      "args": ["mcp"],
      "eager": true
    }
  }
}
```

---

## Pi 扩展

安装时追加 `--with-pi`（或将 `packages/pi-extension` 软链至 `~/.pi/agent/extensions/ntn-skills`），即可在 Pi 中获得：
- **`$skill`、`$source/skill` 与 `$native/skill` 内联自动物化**：多源同名自动消歧提示，支持离线回退读取未激活 Profile 在 `catalog.json` / `store/` 中的只读快照，对同名冲突或已知源下缺失子技能输出可操作诊断，同时在非 TUI（RPC/无头）模式下安静忽略普通 `$var` 变量不触发阻塞同步。
- **`skill_find`、`skill_load` 与 `/skills` 巡检**：零网络跨 Profile 检索、`skill_load({ name, files })` 附属文档同次随载并记录 `Hot Loads` 热度；运行 `/skills` 即时展示 `localPending`（`unmanagedNewSkills`、`collidingExportDirs`、`dirtyManagedCopies`、`shadowingExportDirs`、`danglingLinks`）与同名冲突告警。

---

## 生态位与方案对比

不同层级的工具解决不同规模的问题。`ntn-skills` 不取代本地软链或多 Agent 网关，而是专注解决**大规模 Skill 资产的可视化治理、上游演进与分层物化**：

1. **纯本地 / Git 软链**（dotfiles、`skills.sh`、手工软链）：启动最快、零外部依赖，所有变更留在本地文件与 Git 历史中。
2. **多 Agent 网关 / 运行时（Multi-Agent Gateway / Runtime）**：统一管理模型路由与回退、本地 API 网关与配额预算、共享 MCP 服务分发、全局指令及单机工具路由；离线优先的运行时编排底座。
3. **`ntn-skills`**：以 Notion 3 表（`Sources`、`Skills`、`Files`）为可视化知识中台，结合上游 Git 追踪、零分叉 `Local Patch` 与可回退 Overlay、三层可见性、依赖自动闭合的多目录切片导出及 MCP / Pi 按需物化。

| 对比维度 | 纯本地 / Git 软链 | 多 Agent 网关 / 运行时 | `ntn-skills` |
| :--- | :--- | :--- | :--- |
| **真相源与编辑体验** | 本地目录与 Git 提交；完全受控于编辑器与 PR，跨机同步需自行维护 | 本地 Library 目录与配置（`library.json`），桌面 / TUI / Web 与 CLI 管理，可选加密同步 | Notion 3 表数据库 + Git 上游源；网页与手机端随时改元数据与草稿，单向同步至不可变快照（`0444/0555`） |
| **规模与多视图治理** | 扁平清单直观透明；规模扩大后缺少结构化筛选、热度与生命周期视图 | 支持按 Agent 勾选、单机禁用（`off-here`）、按项目挂载与单一 Skill 路由（`routed` / `direct`） | 面向 50–1,000+ 技能；在 Notion 按 `Scenes`、`Profiles`、`Visibility`、`Origin`、`Status` 多维分组，配离线 `status` 与 30 天 `Hot Loads` |
| **上游追踪与热补丁** | 依赖 Git submodule 或 Fork；微调上游技能通常需要长期维护 Fork | 内置从 GitHub / Git 更新与 `auto-update`；本地改动默认跳过更新（除非 `--replace-edits`） | `track` / `pinned` / `manual` 源 + `Root Prefix` 与子树哈希剪枝；零分叉 `Local Patch` + Notion Overlay、一键 `reset-overlay` 与 `--push`/`--pr` 毕业 |
| **上下文与多目录切片** | 链接的技能默认全在顶层；按目录切片与依赖闭合需手工维护 | 支持按 Agent / 项目分发软链或副本，配本地单入口 Skill 路由（`routed` / `direct`）收口提示词开销 | 三层可见性、`by-name/` 与 `by-source/` 映射及 `skill-catalog`、声明式切片（`--skills`、`bundles`、`--spec`、只读封存 `:copy`）自动闭合 `Requires` |
| **外部依赖与适用场景** | 仅依赖本地文件系统与 Git；适合 `< 20` 个稳定技能或单仓小团队 | 离线优先、零外部 SaaS 依赖；适合一站式管理模型、路由、MCP、全局指令与中小规模技能库 | **代价**：需要 Notion 令牌与定时同步；最适合跨多上游源、多机器与多宿主治理 50–1,000+ 技能且保持消费端零网络请求 |

### 坦诚的边界与取舍

- **引入 Notion 与同步链路**：控制面依赖 Notion Integration Token，网页端修改通过后台定时同步（或手动 `ntn-skills sync`）生效，并非无账户纯离线方案。
- **小规模场景不必过重**：活跃技能少于 20 个且几乎不做多上游二次定制时，纯本地软链或多 Agent 网关内置的本地技能目录更轻便。
- **刻意保持单一职责**：不接管模型路由、API Gateway、全局共享指令或通用 MCP 代理。

### 推荐互补组合

由**多 Agent 网关 / 运行时**负责运行底座（模型回退、配额预算、全局指令与本地 MCP 分发），由 **`ntn-skills`** 负责百级至千级 Skill 知识中台与分层目录投影：将 `ntn-skills mcp` 作为本机直连 `stdio` MCP 服务分发给各 Agent（或直接挂载 `~/.agents/skills` 与只读封存 `:copy` 目录），确保日常会话 100% 本地零延迟读取。

---

## 安全与数据边界

- **日常消费零网络请求与只读封存快照**：日常会话仅读取 `$XDG_DATA_HOME/ntn-skills/store/`（`0444/0555`）及默认只读封存的 `:copy` 副本（`.ntn-managed-copy.json` v2 SHA-256 清单防止脏副本被静默覆盖）；仅在显式运行 CLI 或定时任务时访问 `api.notion.com` 与配置的 Git 远端。
- **本地凭据保护与 Fail-Closed 敏感扫描**：`credentials.env` 强制 `0600` 权限；`new`、`push` 与 `migrate` 上传前自动阻断越界软链、高危敏感文件名（`.env*`、私钥证书、`*credentials*`、`secrets.*`、`.netrc`、含 `_authToken` 的 `.npmrc`）及正文内嵌私钥/Token 且绝不回显内容。调用统计与 `2 MiB` 轮转日志 100% 留在本机。
- **真机 `HOME` 测试隔离、废纸篓回收与形式化验证**：自动化测试强制开启 `NTN_SKILLS_TEST_ONLY=1` 与真机 `HOME` 写保护拦截；本地清理统一移入系统废纸篓（`work clean` 默认保护脏工作区，除非显式 `--force-dirty`）；重叠窗口同步、不可变发布、血缘迁移、崩溃续推、`:copy` 共存与 Pi 预取不变量均由 [`verification/`](./verification) 下的 6 套 TLA+ 规约完成模型检验。

---

## 适用范围与非目标

- **聚焦 Agent Skills 生命周期**：专注管理基于 `SKILL.md` 与附属脚本/文档的技能资产；不承担 MCP 托管代理、通用密钥管理或宿主初始化编排。
- **单向三通道边界**：`ntn-skills sync` 仅从 Notion/Git 单向只读拉取并在 `localPending` 报告本地未收编项；新建收编走 `new`，零分叉元数据/补丁走 `set`，正文与附属文件修改走 `edit -> diff --remote -> push`（或 `migrate` / `graduate` 入仓）。

---

## 升级与卸载

```bash
# 无损升级至最新版（保留已有配置、凭据与本地快照）
npm install -g ntn-skills@latest   # 若通过源码脚本安装则重跑 scripts/install.sh

# 干净卸载本机运行时（绝不会删除你的 Notion 云端数据）
ntn-skills schedule uninstall
ntn-skills skill --uninstall
# 随后将 ~/.local/share/ntn-skills、~/.config/ntn-skills 与 ~/.local/bin/ntn-skills 移入系统废纸篓即可
```

---

## 开发与开源治理

```bash
bun install
NTN_SKILLS_TEST_ONLY=1 bun run check   # 依次执行治理门禁、biome lint、tsc 类型检查、打包冒烟与并行不变量单元测试
bash verification/run-tlc.sh           # 运行 6 套 TLA+ 形式化模型与 21 个单故障反例配置检验
```

- [贡献指南 (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [安全策略 (`SECURITY.md`)](./SECURITY.md)
- [变更日志 (`CHANGELOG.md`)](./CHANGELOG.md)
- [MIT 许可证 (`LICENSE`)](./LICENSE)

## 多租户宿主共存、全宿主旁路雷达与无仓本地 App 治理

- **五阶导出与宿主冲突状态机**：
  1. **受管项**：健康软链/`:copy`、坏死软链（`danglingLinks`）与独立统计的脏副本（`dirtyManagedCopies`）。
  2. **物理占槽冲突（`slotCollisions` / `collidingDirs`）**：仅当物理目录名命中该导出根真实 `desiredSlots` 时归入，细分为 `same_origin_unpacked`（唯一允许提示 `ntn-skills push "<dir>" --to "<source>/<skill>" --overwrite --adopt` 的非受管分支）与 `foreign_occupant`（含外部自管指纹、外部软链、普通文件或异名 `frontmatter.name`，严禁生成 `--overwrite --adopt`）。
  3. **名字影子遮蔽（`shadowingDirs` / `[name_shadowing]`）**：目录名未占槽（如 `acme-swarm`），但 `SKILL.md` 生效 `name` 命中活跃受管技能（含 `always`、`discoverable`、`manual`）。严禁提示覆写收编，在 `sync`、`status`、`doctor` 与 Pi `/skills` 输出专项告警。
  4. **合法外部共存邻居（`externalManagedDirs` / `ignoredEntries`）**：`.` 隐藏目录、命中 `ignore` / `export_ignore` 通配符（如 `"acme-*"`）或带外部指纹（`<!-- <tool>-managed-skill -->`、`.*-skills.marker`、`.sync-manifest.json`、`/Applications/*.app/...` 软链）且无遮蔽的目录，静默共存零告警。
  5. **未纳管新草稿（`unmanagedNewDirs`）**：纯用户草稿，引导 `ntn-skills new --pending`（自动跳过外部指纹与忽略项）。
- **全宿主旁路只读雷达（`extra_audit_dirs` / `auto_audit_host_dirs`）**：默认（`auto_audit_host_dirs: true`）只读巡检本机存在但未纳入 `exports` 的标准宿主目录（`~/.codex/skills`、`~/.pi/agent/skills`、`~/.omp/agent/skills`、`~/.agents/skills`、`~/.claude/skills`），捕获跨目录名字影子劫持（独立展示在 `Host Radar:`，不与 `Exports:` 重复计数）。
- **无仓本地 App 技能治理原语**：
  - `local_upstreams[].readonly: true`：只读单向同步本地 `.app` 包内技能至 Notion（保留 Notion 权威命名、描述锁、可见性与 `Local Patch`），并在 `rm --rm-from-repo`、`migrate --to-repo` / `--from-repo`、`attach --rm-from-repo` 与 `detach --rm-from-repo` 全反向写仓路径（含同远端跨本地克隆识别）上硬拦截。
  - `file://` 本地源在异机路径不存在时在 `sync`、`export --to/--spec`、`sync --upstream` 与 `status` 中自动软跳过（`skipped_unreachable_local_source`，退出码 `0`，`doctor` 不判 `fail`）。
  - `foreign_tame`：支持 `mode: "trash" | "vendor"`（默认 `require_external_fingerprint: true`；`vendor_dir` 统一作为父级容器目录落盘至 `<vendor_dir>/<slug>` 并写入 `.ntn-vendor-tamed.json` 哨兵，前置执行 `scanLocalSkillDirectory` 敏感扫描，拒绝覆盖无哨兵的非空既有目录，且淘汰旧文件 100% 移入系统废纸篓）：

```json
{
  "export_ignore": ["acme-internal-*"],
  "auto_audit_host_dirs": true,
  "extra_audit_dirs": ["~/.custom-host/skills"],
  "local_upstreams": [
    { "dir": "/Applications/Acme.app/Contents/Resources/skills/acme-helper", "to": "acme-helper", "readonly": true }
  ],
  "foreign_tame": [
    {
      "match": "acme-*",
      "mode": "vendor",
      "require_external_fingerprint": true,
      "vendor_dir": "~/.local/share/ntn-skills/vendor"
    }
  ]
}
```
