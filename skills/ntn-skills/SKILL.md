---
name: "ntn-skills"
description: "Maintain Notion 3-table Skills library, upstream Git sources, and sync schedules via ntn-skills CLI. Use ONLY to manage skills/sources/timers; NEVER load for consuming skills."
---

# ntn-skills (v2) — 控制面维护与调度运维手册

## 0. 5 秒维护路径决策表与两条操作红线

| 场景诉求 | 标准一步 / 闭环命令 | 关键机制与收敛结果 |
| :--- | :--- | :--- |
| **① 零分叉改描述 / 宿主补丁** | `ntn-skills set "<name-or-source/name>" --description "..."` / `--patch '@replace "old" => "new"'` | 保持 `Custom Main = false`，上游 Git 更新时自动无损叠加本地描述锁与补丁 |
| **② 改正文 / 脚本标准沙箱闭环** | `WORKDIR=$(ntn-skills edit "<name-or-source/name>")` -> 本地测试 -> `ntn-skills diff "<name-or-source/name>" --remote` -> `ntn-skills push "<name-or-source/name>"` | 在隔离 `work/` 沙箱修改并校验远端基线漂移，推送后自动刷新导出并回收工作区 |
| **③ 误改消费目录一键收编抢救** | `ntn-skills push "<dir>" --to "<name-or-source/name>" --overwrite --adopt` | 将导出目录内被误改的实体目录或脏 `:copy` 收编回 Notion，移入废纸篓并重建受管软链/只读 `:copy` |
| **④ 毕业沉淀回 Git 仓库** | 自有仓直推：`ntn-skills migrate "<name-or-source/name...>" --to-repo <repo> --push`（别名 `graduate`）<br>保护分支 PR：`ntn-skills migrate "<name-or-source/name...>" --to-repo <repo> --pr`（合并前禁 `reset-overlay`/`rm`；同源跑 `ntn-skills sync --upstream [--all]`，新草稿/跨仓跑 `ntn-skills attach <name> --source <src> --clear-patches`） | `--push` 原地原子改绑清零覆盖层；`--pr` 合并前保留 Notion 覆盖层兜底，合并后同源 `sync --upstream` 自动将 `Custom Main`、已烘焙 `Local Patch` 与冗余 Overlay 归零（新草稿/跨仓由 `attach --clear-patches` 原子绑定收口） |
| **⑤ 按血缘精准退出 / 跨仓搬家** | 第三方仓：`ntn-skills rm "<name-or-source/name>"`<br>自有仓：`ntn-skills rm "<name-or-source/name...>" --rm-from-repo --push`<br>跨仓搬家：`ntn-skills migrate "<name-or-source/name...>" --to-repo <repo-B> --from-repo <repo-A> --push` | 第三方软退役保留防回流墓碑；自有仓双边物理删除并移入 Notion 回收站；**`--from-repo` 仅限跨仓 `Repo A != Repo B`**（同仓沉淀严禁传 `--from-repo`） |

### 两条操作红线（严禁触碰）
1. **红线 ①：严禁原地修改任何消费投影或 `store/` 目录**：绝不允许直接编辑或 `chmod` 强写 `~/.agents/skills/` 软链、受管 `:copy` 副本目录（默认只读封存）或 `~/.local/share/ntn-skills/store/` 快照；多源同名激活技能必须显式带 `<source>/<name>` 消歧。
2. **红线 ②：严禁使用通用 Notion MCP / 页面编辑工具（如 `notion-update-page`）直接改技能页**：通用页面写接口会破坏首行 `Upstream Files` 只读子页锚点、`Preview Hash` / `Revision` 摘要锁，以及超长代码块分片与 Base64 二进制附件契约。

---

## 1. 核心心智与硬铁律

1. **消费侧与管理侧严格分离**
   - **日常消费 Skill 时**：直接按系统提示词读取本地导出路径，或在 MCP / Pi 中用 `skill_find` / `skill_load` / `$skill`（跨源同名用 `$source/skill`）；**不要**在普通业务任务里调用本手册中的维护命令。
   - **管理与运维时**：统一使用 CLI `ntn-skills`（若非登录 shell 未包含 `~/.local/bin`，使用 `~/.local/bin/ntn-skills`）。非交互 CLI 调用默认自动脱离 `stdin`（无需追加重定向仪式；仅当确需向脚本透传标准输入时用 `ntn-skills run --stdin ...`）；需要结构化解析时加 `--json`（失败时同样在 `stdout` 返回结构化 `{ ok: false, error: { code, tag, kind, exitCode, message, details, hints } }`）。
   - **全局 `--json` 错误码契约**：任何命令在任意位置传入 `--json`（无论业务冲突、参数缺失或未预期异常）均保证 `stdout` 输出唯一合法 JSON `{ ok: false, error: { code, tag, kind, exitCode, message, details, hints } }`。
2. **只读不可变 `store/` 与默认只读封存 `:copy`**
   - `~/.local/share/ntn-skills/store/<lib8>/<skill-id>/<effectiveRev>/` 为 `0444/0555` 只读不可变快照；`:copy` 模式导出的受管副本目录默认同样执行 `0444/0555` 只读封存并写入 `.ntn-managed-copy.json`（v2 含全文件 SHA-256 清单，若被强行改写则由脏副本保护拦截，绝不静默覆写丢失改动；已校验无本地修改的 v2 干净副本在修订更新、切换软链或退役撤回时直接物理释放，仅 `--force` 覆盖脏副本或升级无清单旧版时移入系统废纸篓保全）。
   - 仅当目标宿主运行时确需向技能目录内写缓存文件时，才显式声明 `<dir>:copy:writable`（或在导出配置设 `"writable": true`）。
3. **极简 3 表（`Sources` / `Skills` / `Files`）正本规则**
   - `Skills` 页面正文是自有 `SKILL.md` 唯一住处；`Skills.Name` 与 `Skills.Description` 是落盘 frontmatter `name/description` 的唯一权威（其余合法 frontmatter 字段原样保留）。
   - 上游 Git 导入的 Skill 页面第 1 行固定挂载只读子页 `Upstream Files`；当 `Custom Main = false` 时消费端以 Git 正本为准，当 `edit -> push` 修改了 `SKILL.md` 后自动置 `Custom Main = true`。
   - `Files` 表仅存放非 `SKILL.md` 的自有附属文件与局部覆盖（`Status = override` 或屏蔽上游文件的 `Status = delete` 墓碑）：仅 `Skills` 主文渲染为 Notion 原生富文本 Block 供在线阅读，所有 UTF-8 附属文本（含 `.md`、脚本与配置）统一以 `ntn-text` 代码块存储以保证 `Files.SHA256` 100% 字节无损与低传输体积（多文件长篇参考文档需原生 GFM/公式阅读时直接 `graduate` 入 Git Source，由 `Upstream Files` 直跳）；支持 `<= 200 KB` 小二进制文件（如 PNG 图标）Base64 字节无损往返；**严禁将音频、压缩包或编译产物编码为 `.b85` / `.b64` 或 `>= 32 KB` Base64/Base85 字符串伪装成文本塞入 Notion 代码块**（会触发 `encoded_binary_payload` 软告警并膨胀 Notion 块分片与 `catalog.json` 缓存）：
     - **整包已成熟**：直接 `ntn-skills graduate <name> --to-repo <owned-skills-repo> --push` 沉淀入自有 Git Source（原生存放二进制与多文件源码，`Files` 行自动归零）；
     - **草稿期或局部单文件大资产**：将非文本/大文件存入自有技能仓顶层 `assets/<skill-slug>/<file>`（无 `SKILL.md`，不会被误扫为独立技能）推送后，在对应 Notion `Files` 行填写 `External URL`（推荐带精确 commit SHA 的 GitHub Raw URL，私有仓自动复用本机 `GITHUB_TOKEN` / `gh` 鉴权拉取）与 `SHA256`，正文保持留空。
4. **安全删除与环境隔离**
   - **第三方开源仓保留墓碑 vs 自有仓双边彻底移除**：对外部第三方开源仓不想用的子技能，统一走 `ntn-skills rm <name-or-source/name>`（软标记 `Status=retired, Enabled=false, Visibility=manual`，保留 `Origin` 墓碑防回流并撤回本地导出）；对**自有 Git 仓库**（已在 `config.json` `local_upstreams` 绑定 `{"dir": "<repo-dir>", "source": "<source-name>"}` 或显式传 `--from-repo <repo-dir>` 且远端 URL 严格匹配 `Source.repoUrl`），支持一步到位双边清理 `ntn-skills rm <name-or-source/name...> --rm-from-repo --push`（在校验 Git 工作区干净与 realpath 边界后直接删除本地仓子目录、提交推送远端、推进 `Pinned Commit` 并自动将 Notion 页面与附属 `Files` 移入 Notion 回收站 `archived/in_trash=true`；第三方未注册开源仓误传 `--rm-from-repo` 会被内核硬拦截；纯原生或上游已删无回流风险页面亦可显式传 `--archive` 移入 Notion 回收站）。
   - 环境变量 `NTN_SKILLS_CONFIG` / `NTN_SKILLS_HOME`（或 `--library <uuid>`）可切换目标库；开启 `NTN_SKILLS_TEST_ONLY=1`（配合 `NTN_SKILLS_PROTECTED_LIBRARY_IDS` / `NTN_SKILLS_TEST_LIBRARY_ID`）时内核硬拒绝写入受保护生产库。

---

## 2. 查询、检查与手动同步（只读/本地）

```bash
# 打印随当前已安装 CLI 二进制内置的最新权威手册（或一键安装内置技能软链）
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall] [--json]

# 搜索本地目录缓存（零网络请求；默认严格按本机 config.profiles 过滤，显式传 --profile <p> 或 --all-profiles 可离线跨 Profile 检视全库启用技能）
ntn-skills find [query] [--scene <scene>] [--source <source>] [--visibility always|discoverable|manual] [--profile <p> | --all-profiles] [--json]

# 查看单个 Skill 详情与逻辑软链路径（支持跨 Profile 启用技能按精确名/slug 回退查询；未物化时默认自动物化到 by-name/，不污染宿主 exports；传 --no-materialize 纯离线只看元数据）
ntn-skills info <name-or-source/name> [--no-materialize] [--profile <p> | --all-profiles] [--json]

# 按需物化并输出自描述 SkillPacket（多文件自动附带 Files: 与 Entrypoints: 清单，正文 100% 原样输出；可附带一个或多个相对文本子文件如 references/guide.md 一并读取）
ntn-skills load <name-or-source/name> [<file...>] [--refresh] [--json]

# 解析单个 Skill 逻辑根目录或指定附属文件（如 scripts/tool.py、references/spec.md）的本地路径（按需自动物化，硬拦截 .. 越界与缺失文件）
ntn-skills path <name-or-source/name> [<subpath>] [--refresh] [--json]

# 保持调用方当前 cwd 直接运行 Skill 内置入口或脚本（单入口支持省略 <script> 按 package.json#bin -> 唯一脚本 -> scripts/<slug>.* 同名主入口 -> src/cli.* / scripts/{main,run,cli}.* 确定性推断；运行时自适应级联兜底 bun -> node(>=22.6) / node -> bun / python3 -> python / sh -> bash / pwsh -> powershell；自动注入 SKILL_DIR/NTN_SKILL_DIR/NTN_SKILL_NAME/NTN_SKILL_REV 并隔离 Python 字节码缓存；需要管道输入时传 --stdin）
ntn-skills run [--runner <program>] [--stdin] [--refresh] [--json] <name-or-source/name> [<script>] [--] [<arg...>]

# 一键打包单个 Skill（含非本机默认 Profile 的启用技能）为可分享压缩包（顶层目录自动规范化为 <slug>/，烘焙 Local Patch 并剥离本机路径；支持 .zip / .tar.gz 与 --with-requires）
ntn-skills pack <name-or-source/name> [-o|--out <file-or-dir>] [--format zip|tar.gz] [--with-requires] [--path-only] [--refresh] [--json]

# 增量同步（默认 2 分钟重叠窗口）、全量对账（--full）或零磁盘写入预演（--dry-run）
# 注：sync 严格单向只读 Notion，绝不静默向 Notion 回推本地改动；--dry-run 严格零磁盘变更并预览 pulled、plannedMaterializations、plannedExports、plannedPrunes 与 localPending
# 传 --upstream [--all] 可一步完成「上游 GitHub -> Notion 对账更新（--all 含全部 track + manual 非 pinned 源）+ Notion -> 本机物化导出」闭环！
ntn-skills sync [--upstream [--all | --include-manual] [--concurrency 6] [--max-sources <n>] [--timeout-sec <sec>] [--report-file <path>] [--strict-drift]] [--full] [--dry-run] [--coalesce] [--self-update] [--json]

# 检查或原子升级 release/.git 到最新稳定版 vX.Y.Z 标签（独占锁保护、阻断脏工作树与活跃 sync/push 锁、自动同步 .bun-lock.sha256 并刷新内置 ntn-skills 手册；普通 sync/doctor 仅在 stderr 输出单行版本偏斜提示，绝不静默改写代码）
ntn-skills self-update [--check] [--target <vX.Y.Z>] [--json]

# 幂等导出到指定宿主目录（支持 --dry-run 零写入预览、属性过滤、精确 --skills 白名单、--exclude 排除、Requires 依赖闭合与 --spec 声明文件批量投影）
# 注：精确白名单模式忽略全局 visibility/profiles/scenes，默认闭合 Requires（--no-requires 可关）且默认不生成 skill-catalog；对未预物化的 manual 技能会自动按需物化；:copy 模式默认只读封存（确需宿主运行时写入可声明 :copy:writable），并与非受管子目录安全共存
ntn-skills export [--to <dir[:symlink|:copy|:copy:writable]>] [--skills <a,b>] [--exclude <c>] [--with-requires | --no-requires] [--no-router] [--profile <p>] [--scene <s>] [--mode symlink|copy] [--writable] [--force] [--include-non-default] [--dry-run] [--json]
ntn-skills export --spec <export-spec.json> [--exclude <c>] [--with-requires | --no-requires] [--no-router] [--mode symlink|copy] [--writable] [--force] [--dry-run] [--json]

# 初始化新库（空白 Notion 页自动创建纯净 3 表及双向关系，并通过 Views API 自动配置默认主视图过滤 Status != retired 及独立 Retired 归档视图；已有 3 表则直接绑定并幂等补齐缺失的 Retired 视图）或扩展新机器
# 支持任意宿主目录（如独立宿主目录 ${HOME}/.custom-agent/workflows:copy 只读拷贝模式，或 :copy:writable 可写拷贝模式，搭配 ~/.agents/skills 软链双面同时导出）
ntn-skills init --root "<notion-page-url>" [--export ~/.agents/skills] [--export '${HOME}/.custom-agent/workflows:copy'] [--mode symlink|copy] [--profile default] [--json]

# 查看本机生效配置与导出目标，或以 0600 声明式增删全局 export_ignore / 单目标 exports[i].exclude 屏蔽规则（拒绝手改 JSON 注入路径分隔符）
ntn-skills config show [--json]
ntn-skills config ignore [--add <pattern...>] [--rm <pattern...>] [--target <export-dir>] [--no-sync] [--dry-run] [--json]

# 全链路健康体检（凭据 0600 权限、Notion 连通性、路由卫生 routing_hygiene、4 平面反向引用与目录缓存、路径可移植性 path_portability、自有技能编写便携性 authoring_portability、占位残片 retained_resource_stub、导出冲突、后台定时同步；--strict 强制非空 Profiles/Scenes 并将 routing_hygiene 与 catalog_warnings 升级为失败 exit 1，path_portability、authoring_portability 与 retained_resource_stub 保持软告警 warn）
ntn-skills doctor [--strict] [--json]

# 纯离线演进池与工作台治理总览（零网络请求；支持 --profile <p> 或 --all-profiles 跨 Profile 检视 Visibility 分布、草稿池、活跃 Overlay、未关闭 work/ 工作区、导出目录冲突、store/ 与 repos/ 存储占用及待 GC 摘要、local_upstreams 状态、后台调度报告、目录冲突告警与近 30 天按需加载热度榜）
ntn-skills status [--days 30] [--profile <p> | --all-profiles] [--json]

# 可达性驱动的本地存储垃圾回收（零网络请求；基于 catalog.json + by-name/ + by-source/ + exports/ 软链与 :copy 标记 + 默认 24h 宽限期保护活跃快照，回收孤儿 store/ 历史修订、淘汰过期 repos/{trees,subtrees} 解包树与退役 repos/git 缓存并执行离线 git gc --prune=14.days.ago；--dry-run 严格零磁盘写入）
ntn-skills gc [--dry-run] [--grace-hours 24] [--no-git-gc] [--library <uuid>] [--json]

# 启动内置只读 stdio MCP Server（向 Claude Desktop / Cursor / Antigravity 等任意 MCP 宿主暴露 skill_find 与 skill_load，支持 files 附属文档随载、profile / all_profiles 与多源同名消歧）
ntn-skills mcp [--library <uuid>] [--scenes <a,b>] [--instructions "<text>"]

# 查看上游源列表 / 单个源详情（含持久化 Root Prefix） / 孤儿编辑工作区 / 请求遥测统计
ntn-skills source list [--json]
ntn-skills source info <source> [--json]
ntn-skills work list [--json]
ntn-skills telemetry [--hours 24] [--json]
```

---

## 3. 修改已有 Skill（标准 `edit -> diff -> push` 闭环）

```bash
# 1) 拉取最新远端树到隔离工作区 work/<name>-<hash>/（stdout 单行输出路径；已有干净工作区默认复用，未推送脏工作区默认保护阻断，传 --reuse 继续编辑或 --new 并行另开沙箱）
WORKDIR=$(ntn-skills edit "<name-or-source/name>" [--reuse | --new])

# 2) 在 "$WORKDIR" 内编辑文件：
#    - 修改 SKILL.md 正文或 frontmatter description
#    - 新增/修改附属文件（如 references/guide.md、scripts/check.sh；.sh 或 +x 自动保留可执行位）
#    - 删除某个附属文件：移出工作区（如 /usr/bin/trash "$WORKDIR/scripts/old.sh"），
#      push 时对自有 Skill 会归档对应 Files 页，对上游 Skill 会写入 Status=delete 墓碑屏蔽上游文件

# 3) 单工作区直接按技能名检查远端漂移并推送（仅当通过 --new 并行打开了同一技能的多个并发工作区时，才需显式传入具体 "$WORKDIR" 即 work/<name>-<hash> 路径消歧）
ntn-skills diff "<name-or-source/name>" --remote

# 4) （可选）预演校验，不写入远端且保留工作区
ntn-skills push "<name-or-source/name>" --dry-run

# 5) 正式有序推送（先 Files -> 后 SKILL.md -> 再属性 -> 本地同步 -> 自动将 workdir 移入废纸篓；对自有技能自动附带 authoring_portability 软告警，绝不硬阻断紧急推送）
ntn-skills push "<name-or-source/name>"

# 6) 批量推送多个工作区或全部未推送工作区（--pending 扫描 work/；单条基线漂移失败隔离，末尾合并执行 1 次本地同步）
ntn-skills push [<workdir-or-name-or-source/name...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--library <uuid>] [--json]

# 7) 普通本地目录直推覆盖或抢救收编已有 Notion 技能（无 .ntn-skill.json 时必须显式传 --overwrite 或 --to <name-or-source/name>；若 <plain-dir> 位于配置导出根目录内默认自动 --adopt 移入废纸篓并重建受管软链/只读 :copy，传 --no-adopt 可保留源目录）
ntn-skills push <plain-dir> --overwrite [--to <name-or-source/name>] [--adopt | --no-adopt] [--force-description] [--dry-run] [--library <uuid>] [--json]

# 8) 放弃单个/多个编辑工作区，或一键回收所有未改动的干净工作区（--unchanged 默认保留含未推送修改的脏工作区）
ntn-skills abort [<workdir-or-name-or-source/name...>] [--unchanged] [--dry-run] [--library <uuid>] [--json]
```

- **单向三通道边界**：`sync` 永远只读单向拉取 Notion；新建与批量收编走 `new`；修改已有技能走 `edit -> diff --remote -> push`（误改消费目录抢救走 `push "<dir>" --to "<name-or-source/name>" --overwrite --adopt`）。
- **敏感文件与内嵌凭据双重 Fail-Closed 拦截**：`new` 与 `push` 在上传前自动扫描目录，阻断越界符号链接、高危文件名（`.env` / `.envrc` / `*/*.env.*`（豁免 `*.example`/`*.sample`/`*.template`/`*.dist` 模板后缀）、`.aws/credentials`、`credentials.{json,yaml,yml,toml,ini}`、`secrets.*`、`token.json`/`.netrc`/`.git-credentials`/`.pypirc`、`*.pem`/`*.p12`/`*.pfx`/`id_(rsa|dsa|ecdsa|ed25519)*`、默认拦截 `*.key`（仅豁免无私钥特征的 `i18n`/`keymap`/`shortcut` 键位描述文件）及含 `_authToken` 的 `.npmrc`），并对**所有文本文件（含模板白名单文件）**执行内容级 PEM 私钥头与高置信真实 Token（`ntn_`、`secret_`、`gh[pousr]_`、`github_pat_`、`sk-(proj|ant|live)-`、`AKIA...`）扫描，仅报相对路径且绝不回显文件内容。
- **崩溃幂等续推 vs 远端冲突处置**：若前次 `push` 在写入正文/附属文件后因网络超时或 `503` 在更新 `Revision` 前中断，**无需加 `--force`**，直接重跑 `ntn-skills push "<workdir-or-name-or-source/name>"` 即可自动识别自身半成品重放并幂等收口；仅当确有第三方并发修改导致 `diff --remote` 显示 `Remote drift detected` 或 `push` 报 `baseline_drift` 时才阻断——此时**严禁未经用户明确授权盲目加 `--force`**，应先核对远端变更，或用 `ntn-skills abort "<workdir-or-name-or-source/name>"` 放弃旧工作区后重新 `edit`。
- **清理陈旧工作区（默认保护未推送脏工作区）**：`ntn-skills work clean [--days 7] [--force-dirty] [--dry-run] [--json]`（默认跳过含本地修改的脏工作区并在 `skippedDirty` 提示，仅显式传 `--force-dirty` 时才一并移入系统废纸篓）。

---

## 4. 新建草稿、元数据、Overlay 调优与「草稿 -> 入仓沉淀」全链路

### 4.1 常用单命令
```bash
# 从含合法 SKILL.md（带 name/description frontmatter）的本地目录创建纯 Notion 草稿/自有 Skill
# 注：--profiles / --scenes / --add-profile / --add-scene / --require 既支持逗号分隔（ops,ci）也支持重复传参（--add-scene ops --add-scene ci）
# 注：new / set / push / attach / detach / reset-overlay / rm / source add / upstream apply 成功后均会自动同步本地 catalog.json 并刷新已配置的 exports 软链，无需额外手动跑 sync 或 export！
# 注：未显式指定单技能可见性时默认 discoverable，含 disable-model-invocation: true 的技能会自动归入 manual
# 若 <dir> 直接位于导出目录内（如先在 ~/.agents/skills/<name> 本地孵化试跑）或传 --adopt，严格按「原地校验与凭据扫描 -> 远端 Notion 提交 -> 本地 store/ 与 by-name/ 物化校验落盘 -> 最后才将源目录移入废纸篓并按可见性切换受管软链」执行（任何前置失败源目录 100% 原样不动），并输出三平面 Landing Receipt（export roots / skill-catalog / by-name）
# 支持多目录 <dir...>、--pending（扫描配置 exports 中所有非受管本地目录，强制要求显式指定可见性；默认跳过外部软链，--include-symlinks 可纳入）、--exclude 与 --dry-run 零写入预演
# 批量模式下单条失败（重名/敏感文件/解析异常）隔离记入 failed[] 不连坐健康项，成功项先移入废纸篓，末尾合并执行 1 次本地 sync 重建受管软链
ntn-skills new [<dir...>] [--pending] [--exclude <name,...>] [--include-symlinks] [--name <name>] [--visibility always|discoverable|manual | --always | --discoverable | --manual | --default] [--draft] [--profiles default,mini] [--scenes ops,ci] [--adopt | --no-adopt] [--dry-run] [--library <uuid>] [--json]

# 声明式修改单个或批量技能元数据（内置 push+sync 双锁与无变化剪枝 unchanged；--disable 前置拦截活跃反向引用且不篡改 Status=draft；支持 @alias 血缘别名增删）
ntn-skills set [<name-or-source/name...>] [--source <source-name-or-id>] \
  [--visibility always|discoverable|manual | --always | --discoverable | --manual] \
  [--enable | --disable [--force]] [--draft | --active] \
  [--set-profiles <p...> | --add-profile <p> --rm-profile <p>] \
  [--set-scenes <s...> | --clear-scenes | --add-scene <s> --rm-scene <s>] [--allow-empty-routing] \
  [--require <dep1,dep2> | --add-require <dep...> --rm-require <dep...>] \
  [--add-alias <slug...> --rm-alias <slug...>] \
  [--description <text> | --reset-description] \
  [--patch <rules> | --clear-patch] [--dry-run] [--json]

# 一键归属迁移 / 草稿毕业 / 补丁回流 / 跨仓搬家（严格保证 Skill ID、Visibility、Profiles、Scenes、Requires 不断链；支持直推 --push 或受保护分支零污染隔离 Worktree PR 模式 --pr；--from-repo 仅限跨仓 Repo A != Repo B）
ntn-skills migrate <name-or-source/name...> --to-repo <local-git-repo> [--source <source-name>] [--subdir skills] [--from-repo <old-git-repo>] [--push | --pr [--branch <branch>] [--base <base-ref>] [--title "<title>"] [--body "<body>"]] [--message "<msg>"] [--no-bake-patch] [--dry-run] [--json]
ntn-skills graduate <name-or-source/name...> --to-repo <local-git-repo> [--push | --pr [--branch <branch>] [--base <base-ref>] [--title "<title>"] [--body "<body>"]] [--dry-run]

# 手动分步导出、批量挂接与跨仓收编清理老仓（attach 支持 --rm-from-repo [--push] [--dry-run]，严格在 Notion Origin 改绑成功后才将老仓旧目录移入废纸篓并提交推送）
ntn-skills pull <name-or-source/name> <git-repo-skill-dir> --clean [--bake-patch]
ntn-skills attach [<name-or-source/name...>] --source <source-name-or-id> [--path <repo-relative-dir>] [--all-matching] [--clear-patches] [--rm-from-repo <old-git-repo> [--push] [--message "<msg>"]] [--dry-run] [--json]

# 回退上游 Skill 的局部魔改，恢复跟随干净上游：
#   - 传 <path>（如 references/guide.md 或 SKILL.md）仅回退该单文件/预览漂移
#   - 省略 <path> 回退全部（重置 Custom Main=false 并归档所有 Files overlay）
ntn-skills reset-overlay <name-or-source/name> [<path>]

# 将一个或多个上游 Git Skill 脱离回纯 Notion 自有 Skill（默认烘焙有效 Local Patch、持久化附属文件并回收 Upstream Files 子页；可选 --rm-from-repo 在校验洁净后直接移除老仓子目录并 --push 提交）
ntn-skills detach <name-or-source/name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]

# 下线、合并血缘或双边移除 Skill：前置执行 4 平面反向引用门禁（Requires / config.json / Local Patch / 正文引用）；传 --into <target>（别名 --superseded-by）自动在 <target> 登记 @alias、改绑活跃 Requires 依赖并写入 [Superseded by: <target>] 墓碑（无后继强拆需显式 --force）
ntn-skills rm <name-or-source/name...> [--into <target> [--rewire-requires] | --force] [--rm-from-repo [--from-repo <local-git-repo>] [--push] [--message "<msg>"]] [--archive] [--dry-run] [--json]
```

### 4.2 三层演进工作流（草稿孵化 -> Overlay 在线调优 -> 沉淀入自有 Git 仓）
- **阶段 ① 孵化草稿**：临时想法无需建 Git 分支，直接 `ntn-skills new <dir>` 放入 Notion 缓冲池，通过 `edit -> push` 跨机器快速迭代试跑。
- **阶段 ② 在线打补丁调优（无分叉定制 + Overlay）**：
  - **无分叉上游矫正（首选，保持 `Custom Main = false` 持续自动跟进上游正文更新）**：用 `ntn-skills set <name-or-source/name> --description "..."` 开启 `Custom Description` 锁死本地选路触发边界（不被 `upstream apply` 或 `push --overwrite` 覆盖）；用 `--patch`（或 Notion `Local Patch` 列）声明物化规则：`@replace "from" => "to"`（默认自动跳过代码块与行内反引号命令，全局替换用 `@replace-all`）、`@prepend`（置顶本机红线）、`@append`（追加联动说明）。`set --patch` 会前置拦截语法错误，Notion 手改拼写错误或 0 次命中规则会由 `sync`、`doctor`（`local_patches`）与 `info` 自动检出告警。
  - **本机桌面 App 自带技能目录跟随**：首次运行 `ntn-skills new <app-skill-dir> [--name <distinct-slug>] --no-adopt` 保源入库，并在该机 `~/.config/ntn-skills/config.json` 配置 `"local_upstreams": [{ "dir": "<app-skill-dir>", "to": "<skill-name>", "readonly": true }]`（对 `/Applications/*.app/...` 等只读包开启 `"readonly": true` 防反向删改），`upstream check | apply` 即按本地文件哈希自动单向增量同步。
  - **文件级覆盖 / 全文接管**：对附属脚本跑 `edit -> 修改/新增/删除 -> push`（写入 `Files` 表 `override | delete`）；仅当需整篇接管 `SKILL.md` 时修改主文置 `Custom Main = true`，不理想用 `reset-overlay` 秒退。
- **阶段 ③ 全向归属流转（入仓毕业 / 补丁回流 / 跨仓搬家 / 脱离回炉）**：
  - **一键入仓、回流与同源子目录迁移**：执行 `ntn-skills migrate <name-or-source/name...> --to-repo <repo-dir> [--subdir <dir>] --push`（或 `graduate`；注意同仓沉淀严禁传 `--from-repo`）。前置校验目标/旧子目录无未提交脏文件（`dirty_worktree`）且无父子嵌套兄弟 `SKILL.md`（`nested_skill_overlap`，违规退出 `2`）；未传 `--push` 时仅在目标目录写出预览文件，绝不删除旧目录；传 `--push` 时自动 `git pull --ff-only`、支持 APFS 仅大小写变更重命名与事务级暂存（若远端 `git push` 失败自动回滚提交并恢复旧目录），成功后原地更新 Notion `Origin`/`Source Path` 并清零已吸收的 Overlay、`Local Patch` 与描述锁。
  - **受保护分支与自建 Forgejo / Gitea / GHE 仓库 PR 模式（`--pr`）**：当目标仓禁止直推 `main`/`master`（如 `https://git.example.com/org/team-skills.git` 或受保护 GitHub 仓）时，执行 `ntn-skills migrate <name-or-source/name...> --to-repo <repo-dir> --pr [--branch <branch>] [--base <base>] [--title "..."]`。内核在 `<gitDir>/ntn-pr-worktree-*` 建立零污染临时隔离 worktree（完全不触碰 `--to-repo` 当前工作树；对内网 / Tailscale MagicDNS 域名自动绕过代理、自动注入 `GH_HOST` 并将返回 PR 链接归一化为 `https://`；若与 `origin/<base>` 无差异则自动跳过空推送与空 PR）。因 PR 尚未合入基线（且 `--rebase` 合入会改写 SHA），`--pr` 模式严格保持 `reboundInNotion=false` 且禁止同时传 `--from-repo`（合并前切勿执行 `reset-overlay` 或 `rm`，以保留 Notion 覆盖层兜底）：待 PR 合入后，同源已有技能直接跑 `ntn-skills sync --upstream [--all]`（或 `upstream apply "<source>"`）自动消解 overlay 并将 `Custom Main` 归零；尚未在 Notion 注册的新仓库先跑 `ntn-skills source add "<repoUrl>"` 再 `attach` / `sync --upstream`，新草稿或跨仓技能跑 `ntn-skills attach <name-or-source/name...> --source "<source>" --clear-patches [--rm-from-repo <old-repo> --push]` 原子收口。
  - **跨仓无损搬家与已入仓技能收编（`Repo A -> Repo B`，`--from-repo` 仅限 `Repo A != Repo B`）**：可直推时执行 `ntn-skills migrate <name-or-source/name...> --to-repo <repo-B> --source <source-B> --from-repo <repo-A> --push`；若目标代码已在 `Repo B` 合入，直接执行 `ntn-skills attach <name-or-source/name...> --source <source-B> --clear-patches --rm-from-repo <repo-A> --push`。两者均严格按「确认新仓落定并改绑 Notion `Origin` -> 清理老仓并提交」因果顺序执行，杜绝后台 `upstream apply` 误判删除退役。
  - **脱离回炉纯 Notion**：执行 `ntn-skills detach <name-or-source/name...> [--rm-from-repo <repo-dir> --push]`。

### 4.3 自有便携技能 4 类标准编写样板（零裸相对路径与零 `<skill_dir>` 占位符）
1. **纯文档 / 参考规范型（`SKILL.md` + `references/*.md`）**：主 `SKILL.md` 聚焦触发时机与核心流程，长表或协议细则拆入 `references/spec.md`；消费侧直接 `ntn-skills load <name> references/spec.md`（或 Pi 中 `$<name>/references/spec.md`）按需随载。
2. **单脚本 / PEP-723 自包含脚本型（`scripts/main.py` 或 `scripts/run.sh`）**：Python 脚本顶部使用 `#!/usr/bin/env -S uv run --script` 声明内联依赖；`SKILL.md` 代码块统一写 `ntn-skills run <name> -- <args...>`（单入口自动推断，内部读取同包资源统一用 `$SKILL_DIR/assets/...`，切勿写裸 `python3 scripts/foo.py` 或未绑定 `<skill_dir>`）。
3. **多文件 CLI 工具型（`package.json#bin` 或 `src/cli.ts`）**：多模块 TypeScript/Node 工具在 `package.json` `"bin"` 或 `src/cli.ts` 暴露唯一主入口，保持调用方当前 `cwd` 直跑 `ntn-skills run <name> -- <args...>`；若确有多个并列工具脚本，显式写 `ntn-skills run <name> scripts/<tool>.ts -- <args...>`。
4. **带配置模板与本地自测型（`.env.example` + `tests/`）**：仅入库 `.env.example` / `config.template.json` 示例模板（真凭据走宿主环境变量或外部 `0600` 配置文件，防 `sensitive_files` 拦截）；单测放入 `tests/`（不会干扰 `ntn-skills run` 的确定性单入口推断）。

---

## 5. 上游 Git 源、漂移保护与定时调度 / CI 运维

### 5.1 接入与更新上游 Git 源
```bash
# 注册新 Git 仓库源并自动扫描导入其中所有 SKILL.md（可用 --root 持久化单个或逗号分隔的多个子目录前缀，也可写 */skill 或 tasks/*/skill：技能名默认取父目录，只打包 skill/ 内文件；同一 Source 的两个 root 发现同名技能会以 duplicate_name 失败。默认过滤 test/tests/fixtures/e2e/.agents/.agent/.pi/.cursor/.codex/.automations/harness/dist/build 等目录并按正本路径择优消解同名镜像）
# 注：支持 --profiles <p1,p2> 指定初始 Profile（如 --profiles company）；含 disable-model-invocation: true 的子技能也会自动归入 manual
ntn-skills source add <repo-url> [--name <source-name>] [--ref main] [--policy track|pinned|manual] [--root skills] [--visibility manual|discoverable|always | --discoverable | --always | --manual] [--profiles company] [--scenes ops,coding]

# 调整已有上游源的策略、分支、Root Prefix（传 --root "" 可清空）或启停状态
ntn-skills source set <source> [--policy track|pinned|manual] [--ref <branch>] [--root <prefix,...>] [--enable | --disable]

# 扫描已有上游源补注册缺失的 SKILL.md、修复空/镜像遮蔽 Source Path，并可选 --prune 软退役失效/越界子技能（保护本地定制项；未显式传 --profiles / --visibility 时自动按既有活跃子技能继承，含 disable-model-invocation: true 的技能自动保持 manual；支持 --dry-run）
ntn-skills source sync <source> [--root <subdir>] [--prune] [--dry-run] [--update-pinned] [--include-retired] [--visibility manual|discoverable|always | --discoverable | --always | --manual] [--profiles <p1,p2>] [--json]

# 只读检查 track 源（传 --all / --include-manual 扫描全部非 pinned 启用源，或指定单源）是否有新 commit 或失效路径待对账
ntn-skills upstream check [<source>] [--all | --include-manual] [--concurrency 6] [--timeout-sec 120] [--report-file <path>] [--strict-drift] [--json]

# 应用上游新 commit（--all 一次推进全部 track + manual 非 pinned 源至最新 HEAD；遵守 Root Prefix 与测试/镜像目录过滤、跨源重名与同源退役墓碑自动记入 skippedExisting/skippedRetired 安全跳过、子树哈希剪枝未变更项 0 写入、保护 Custom Main/Local Patch/Custom Description/Files Override；传 --sync 确保即使 0 源推进也顺带完成本机落盘同步）
ntn-skills upstream apply [<source>] [--all | --include-manual] [--sync] [--full] [--concurrency 6] [--dry-run] [--max-sources <n>] [--timeout-sec 900] [--report-file <path>] [--strict-drift] [--json]
```

- **未勾 `Custom Main` 的网页预览漂移告警**：
  若某上游 Skill 保持 `Custom Main = false`，但有人直接在 Notion 网页修改了正文，`sync` 与 `upstream apply` 会保留网页内容不静默覆盖并发出漂移告警（消费侧仍使用 Git 正本）。
  - 若要**丢弃网页误改、恢复干净上游预览**：执行 `ntn-skills reset-overlay <name> SKILL.md`。
  - 若要**正式接管网页修改使其生效**：执行 `edit -> 修改 -> push`（自动勾选 `Custom Main = true`）。
- **标准退出码契约（供 Dagu / CI / 调度器消费）**：
  - `0`：全部成功（含已最新 0 写入）；
  - `2`：配置、参数、鉴权或子路径 404 等终态错误（不应盲目重试）；
  - `3`：开启 `--strict-drift` 时检测到未勾 `Custom Main` 的网页预览漂移告警；
  - `75`（`EX_TEMPFAIL`）：网络波动、Notion 429/5xx、Git 超时或达到 `--timeout-sec` 批次截止，属可重试瞬态错误。

### 5.2 本机后台定时同步与外部调度导出（`schedule`）
```bash
# 安装/幂等更新本机原生定时器（macOS launchd `io.ntn-skills.*` / Linux `systemd --user`）
# 自动将凭据以 0600 存入 ~/.config/ntn-skills/credentials.env，处理 macOS TCC 运行目录，并通过 env -i 沙箱预检
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] [--upstream-every <dur>] [--library <uuid>]

# 查看定时器运行状态、凭据就绪情况（不暴露明文）与最近同步/上游日志摘要
ntn-skills schedule status [--json]

# 手动单次执行受管作业（内置 2 MiB × 2 日志轮转；sync-full 会顺带清理 >7d 孤儿 workdir 并自动串联轻量 gc）
ntn-skills schedule run <sync | sync-full | upstream> [--all] [--max-sources <n>] [--timeout-sec <sec>] [--strict-drift]

# 停止并卸载本机受管定时器（单元文件移入系统废纸篓）
ntn-skills schedule uninstall

# 一键导出标准外部调度配置模板（Dagu YAML / GitHub Actions Workflow / POSIX Crontab）
ntn-skills schedule export <dagu | github-actions | crontab> [--track-only] [--every 2h] [--max-sources <n>] [--timeout-sec <sec>] [--library <uuid>]
```

## 多租户宿主共存与本地 App 治理速查

- **Slot Collision vs Name Shadowing**：物理占槽（`slotCollisions`）仅在 `same_origin_unpacked` 时允许 `push --overwrite --adopt`；外部占槽（`foreign_occupant`）与异名目录遮蔽（`shadowingDirs` / `[name_shadowing]`，如 `acme-swarm` 声明 `name: swarm`）**严禁** `push --overwrite --adopt`，应关闭外部注入、配置 `export_ignore`（或目标 `ignore`），或通过 `ntn-skills new "<dir>" --name "<distinct-slug>"` 改名导入。未带 `--to` 的 `push <dir> --overwrite` 若遇目录名与 `frontmatter.name` 不符或外部指纹，会以 `ambiguous_overwrite_target` 拦截。
- **旁路宿主只读雷达**：`auto_audit_host_dirs`（默认 `true`）与 `extra_audit_dirs` 会只读扫描未纳入 `exports` 的宿主全局目录，在 `status`（`Host Radar:` 独立统计，不与 `Exports:` 重复累加）与 `doctor` 暴露跨目录 `[name_shadowing]`。
- **只读本地 App 源与边缘收容**：`local_upstreams` 支持 `"readonly": true` 单向同步并在 `rm --rm-from-repo`、`migrate --to-repo/--from-repo`、`attach --rm-from-repo`、`detach --rm-from-repo` 全反向写仓入口（含跨本地克隆远端匹配）硬拦截；异机不可达 `file://` 源在 `sync`、`export`、`sync --upstream` 自动软跳过（`skipped_unreachable_local_source`）；无开关外部注入可配置 `foreign_tame`（`{ "match": "acme-*", "mode": "vendor", "require_external_fingerprint": true, "vendor_dir": "~/.local/share/ntn-skills/vendor" }`，`vendor_dir` 始终作为父容器落盘至 `<vendor_dir>/<slug>` 并写入 `.ntn-vendor-tamed.json` 哨兵、前置通过 `scanLocalSkillDirectory` 敏感扫描且旧文件 100% 走废纸篓回收）。
- **云端 VM 受限作用域围栏与只读锁（`scope` / `readonly`）**：多租户或临时云端 Worker 可在 `config.json` 声明 `"readonly": true` 与 `"scope": { "profiles": ["cursor"], "skills": [], "strict": true, "readonly": true }`：`sync` 将过滤条件下推至 Notion 服务端并仅按 `Requires` 传递闭包补齐依赖与关联 `Sources`/`Files`（越界元数据零落盘）；`find`/`info`/`load`/`pack`/`export`/`status`/`mcp` 遇越界目标或 `--all-profiles` 直接以 `scope_restricted`（退出码 `2`）硬拒；只读模式下所有写命令（含 `sync --upstream`）前置以 `readonly_mode`（退出码 `2`，支持 `NTN_SKILLS_READONLY=0|1` 临时覆盖）拦截；Linux 运行时自动按序发现 `0700` `/dev/shm/ntn-skills-$UID/credentials.env`（`0600`）内存凭据，避免持久化落盘。
