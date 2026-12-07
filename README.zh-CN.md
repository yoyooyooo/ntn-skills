<h1 align="center">ntn-skills</h1>
<p align="center">基于 Notion 极简三表控制面与零延迟本地消费的 AI Agent 技能管理器。</p>
<p align="center">
  <a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#双视角工作流">双视角工作流</a> ·
  <a href="#生态位与方案对比">生态位与方案对比</a> ·
  <a href="#命令速查">命令速查</a> ·
  <a href="#安全与数据边界">安全与数据边界</a> ·
  <a href="./INSTALL.md">Agent 安装协议 (<code>INSTALL.md</code>)</a> ·
  <a href="./skills/ntn-skills/SKILL.md">内置手册 (<code>SKILL.md</code>)</a>
</p>

---

`ntn-skills` 将 **Notion 的 3 张数据表**（`Sources`、`Skills`、`Files`）作为可视化、跨机器同步的技能控制面；同时在消费侧彻底去耦合，通过只读不可变快照、标准软链（`~/.agents/skills`）、受管副本目录（如云沙盒 `:copy` 模式）与自动合成的本地目录路由技能（`skill-catalog`），在任何 Agent 宿主上实现 **0 毫秒纯本地读取消费**。

日常业务对话不挂 MCP、不发 Notion 网络请求、不塞爆默认上下文；而你随时可以在 Notion 网页或手机上改分组、调可见性、写草稿，或让 Agent 给任意上游技能打热补丁实测。

<p align="center">
  <img src="./docs/assets/01-skills-control-plane.png" alt="ntn-skills Notion Skills 主控台 Active 与 Retired 视图" width="100%" />
</p>
<p align="center">
  <sub><b>Skills 日常主控台</b> — <code>Active</code> 与 <code>Retired</code> 归档双视图，一屏统管三档可见性（<code>always</code> / <code>discoverable</code> / <code>manual</code>）、多机与公私 <code>Profiles</code>、领域 <code>Scenes</code>、描述锁与声明式 <code>Local Patch</code> 钩子。</sub>
</p>

---

## 快速开始

将下面这句话直接发给 **Claude Code、Cursor、Pi、Codex、Grok Bot、Antigravity** 或任何具备终端能力的 Agent：

```text
请阅读 https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/INSTALL.md 并帮我完成 ntn-skills 的安装与初始化。
```

你的 Agent 会自动检测本机环境、安装 CLI（自动挂载随包内置的 `ntn-skills` 管理技能）、引导你将 Notion Token 写入 `0600` 权限的本地文件（绝不经聊天记录泄露），并在你提供的空白 Notion 页面上一键创建纯净 3 表、开启后台增量同步，最后用 `ntn-skills doctor`（`6/6 pass`）完成验收。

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

---

## 运行前提与支持平台

- **操作系统**：macOS（原生 `launchd` 定时同步与系统废纸篓）与 Linux（`systemd --user` 定时同步与 XDG 回收站）；Windows 建议通过 WSL2 运行。
- **运行依赖**：`git`，以及 **Node.js `>= 20`**（支持 `npm install -g ntn-skills` 直接运行）或 **[Bun](https://bun.sh) `>= 1.2.0`**。
- **Notion 准备**：一个 [Notion 内部集成令牌](https://www.notion.so/profile/integrations)，并将该集成授权给你准备的一个空白 Notion 页面（或已有 `ntn-skills` 根页面）。
- **宿主兼容**：开箱兼容 Claude Code、Codex、Cursor、Pi、Antigravity、Grok Bot（`${HOME}/agent-data/workflows:copy`）及所有支持从本地目录读取 `SKILL.md` 的 Agent 环境。

---

## 双视角工作流

理解 `ntn-skills` 最简单的方式，是把 **“人的日常操作”** 与 **“Agent 的后台行为”** 分开看——你平时根本不需要背下面的 CLI 参数。

### 一、人的视角（你在 Notion 和对话里怎么用）

1. **在 Notion 网页 / 手机上随手改表格字段**
   - **做什么**：调整 `Visibility`（把高频技能设为 `always` 常驻顶层、把自用专项技能设为 `discoverable` 编入按需目录、把外部大仓长尾留在 `manual` 静默待命），修改触发描述 `Description`、领域分类 `Scenes`、多机分组 `Profiles`，或取消勾选 `Enabled` 停用技能。
   - **怎么生效**：改完直接关网页即可。每台机器后台每 12 分钟自动增量同步并刷新本地软链与 `skill-catalog`；想下一秒立刻生效，对 Agent 说一句 *“同步下技能”*（`ntn-skills sync`）。

2. **在 Notion 页面里直接改 `SKILL.md` 正文（注意一个关键区别）**
   - **纯 Notion 自有草稿技能（`Origin` 为空）**：Notion 页面正文就是它的唯一正本，你在网页里怎么改，同步到本地就是什么样（若 Notion 偶发未刷新外层时间戳，跑一次 `ntn-skills sync --full` 即可强制重拉正文）。
   - **来自 Git 仓库的上游技能（`Origin` 有值）**：默认 `Custom Main` 未勾选时，Notion 页面里的正文只是方便你阅读的**上游只读预览镜像**，本地实际消费仍以 Git 提交为准。如果你直接在 Notion 网页里改了上游技能正文并希望生效，**请同时勾选 `Custom Main`**（若忘记勾选，`sync` 会给出未生效漂移提醒，防止你误以为网页修改已上线）。

3. **想微调某个外部/内部上游技能去实测，又不想 Fork 仓库**
   - **怎么做**：直接在对话里对 Agent 说：*“给 `dagu` 技能加一段我们本机的路径约定和一个检查脚本，推回 Notion 让我实测几天。”*
   - **效果**：Agent 自动拉起隔离工作区改好推回 Notion（自动置 `Custom Main = true` 并在 `Files` 表记录 `override / delete` 差异层），你的所有机器立刻消费「Git 上游基线 + Notion 热补丁」的合成版本。
   - **两个收口方向**：
     - 实测不满意：对 Agent 说 *“撤掉 `dagu` 的本地覆盖恢复原版”*（`reset-overlay`），一秒还原干净跟随上游；
     - 实测成熟想正式入仓（或跨仓库搬家）：直接跑 `ntn-skills migrate dagu --to-repo ~/Documents/code/personal/my-skills --push`（别名 `graduate`），`--push` 写入前会自动对工作区干净的本地仓执行 `git pull --ff-only`（防多机落后冲突），再一键把补丁烘焙写入本地 Git 仓、提交推送并原地原子改绑/复位，Notion 里的临时覆盖行、`Local Patch` 与同值描述锁全部**自动清零**，且 `Skill ID` 与 `Requires` 依赖关系 100% 不断链。

4. **先在本机孵化试跑一个临时技能，确认好用后再存进 Notion**
   - **怎么做**：先让 Agent 在 `~/.agents/skills/<新技能名>/` 下直接写一个普通本地技能目录，不用碰 Notion，直接在本地反复改、反复试跑（后台定时同步绝不触碰非受管的本地目录，且 `sync` 会在 `Local Pending` 中清晰提示未入库的本地技能）。
   - **怎么转正**：试跑满意后，对 Agent 说一句 *“这个技能没问题了，存进 Notion 吧”*（`ntn-skills new ~/.agents/skills/<新技能名> [--always | --discoverable]`）。系统会在完整上传至 Notion 后，自动将原本地临时目录安全移入系统废纸篓，并原地无缝切换为受管只读软链（`always`）或编入 `skill-catalog`（`discoverable`）。

5. **导入几百个技能的外部大仓 + 定期看一眼治理面板**
   - 收藏第三方大仓时默认全进 `manual`（0 上下文负担）；接入你自己的主力技能仓时可设为 `discoverable` 一键编入目录。
   - 隔段时间看一眼 `ntn-skills status`：看近 30 天按需加载热度榜（`Hot Loads`）决定谁该升 `always`，看草稿池（`Draft Buffer`）和热补丁（`Overlays`）决定谁该毕业沉淀进 Git。

<p align="center">
  <img src="./docs/assets/03-skill-side-peek.png" alt="ntn-skills 单技能 Side Peek 抽屉展示 Upstream Files 子页与 SKILL.md 热补丁正文" width="100%" />
</p>
<p align="center">
  <sub><b>单技能 Side Peek 抽屉与热补丁预览</b> — 展开 <code>k8s-incident-triage</code> 查看 <code>Source Path</code>、<code>Requires</code>、<code>Revision</code>、正文第 1 行只读 <code>Upstream Files</code> 子页及 <code>SKILL.md</code> 定制正文。</sub>
</p>

### 二、Agent 的视角（99% 消费态 vs 1% 管理态严格隔离）

| 状态 | 触发时机 | Agent 看到与执行的内容 |
| :--- | :--- | :--- |
| **日常干活（消费态，99% 会话）** | 所有普通编码、调研、运维业务任务 | **完全不知道 Notion 的存在，0 网络请求**：<br>1. **`always` 技能**：已在 `~/.agents/skills/<name>`（或 `:copy` 目标目录）顶层就位，直接读取。<br>2. **`discoverable` 技能**：所有宿主顶层都会看到一个纯本地自动合成的只读目录技能 **`skill-catalog`** —— 遇到专项任务时，Agent 翻开 `skill-catalog/SKILL.md` -> 对应领域的 `references/<scene>.md` -> 直接读取本地已预物化的只读 `store/.../SKILL.md`（纯文件两跳直达，零插件依赖）。<br>3. **`manual` 技能**：平时完全隐身；在 Pi 中通过用户输入 `$skill` 或 `skill_find / skill_load` 工具按需唤醒，在其他宿主中通过 MCP 或 `ntn-skills load` 点名加载。<br>4. **只读红线**：`store/` 目录固定 `0444/0555` 只读权限，绝不允许原地修改。 |
| **技能维护（管理态，1% 会话）** | 仅当人类明确要求新建、修改、打补丁、导入源或排障技能库时 | 按需读取随 CLI 内置发布的 **`ntn-skills`** 技能（或运行 `ntn-skills skill` 获取与当前二进制版本严格对齐的手册），通过 `new / set / edit / diff --remote / push` 操作控制面，完活后自动将临时工作区移入系统废纸篓。 |

---

## 架构总览

```mermaid
flowchart LR
  subgraph Control["Notion 控制面（人类可视化工作台）"]
    SRC["Sources 表
（外部与私有 Git 源）"]
    SKL["Skills 表
（Visibility / Scenes / SKILL.md）"]
    FIL["Files 表
（草稿附属文件 & 热补丁差异层）"]
  end

  subgraph Local["本机只读运行时（$XDG_DATA_HOME/ntn-skills）"]
    CAT["catalog.json & manifest.json
（增量游标 + 静态机器可读清单）"]
    STO["只读不可变快照 store/
（0444/0555 · always + discoverable 预物化）"]
  end

  subgraph Hosts["跨宿主零延迟消费层"]
    EXP["~/.agents/skills/ 或 :copy 目标目录
（always 技能 + 自动合成 skill-catalog）"]
    ANY["任意宿主（Claude Code / Codex / Grok Bot / Cursor / Antigravity）
纯文件 Read 两跳直达"]
    PI["Pi 扩展
（$skill 内联注入 + skill_find / skill_load）"]
  end

  SRC --> SKL
  FIL --> SKL
  Control -- "每 12 分钟增量同步
（launchd / systemd）" --> CAT
  CAT --> STO
  STO -- "原子软链 / 受管副本" --> EXP
  EXP --> ANY
  CAT --> PI
  STO --> PI
```

---

## 极简三表结构

由 `ntn-skills init --root <空白页链接>` 自动创建并双向关联（同时自动通过 Notion Views API 将 `Skills` 默认主视图设为过滤 `Status != retired`，并创建独立的 `Retired` 归档视图）：

| 数据表 | 职责 | 核心字段 |
| :--- | :--- | :--- |
| **`Sources`** | 管理外部上游与自有私有 Git 仓库 | `Name`、`Repo URL`、`Ref`、`Pinned Commit`、`Policy` (`track \| pinned \| manual`)、`Enabled`、`Last Checked`、`Skills` |
| **`Skills`** | 技能总目录、三档可见性路由、本地无分叉定制与 `SKILL.md` 正文 | `Name`（规范小写 `a-b-c` slug）、`Description`、`Enabled`、`Visibility` (`always \| discoverable \| manual`)、`Profiles`、`Scenes`、`Requires`、`Origin`、`Source Path`、`Custom Main`、`Custom Description`、`Local Patch`、`Status` (`active \| draft \| retired`)、`Revision`、`Preview Hash`、`Supporting Files` |
| **`Files`** | 自有技能附属文件与上游技能差异补丁 | `Name`、`Skill`、`Path`、`Status` (`override \| delete`)、`Executable`、`SHA256`、`External URL`、`Attachment` |

> **子树哈希剪枝与零冗余**：未改动的上游技能在 `Files` 表中占 **0 行**（上游文件清单自动展示在技能页第 1 行的只读子页 `Upstream Files` 中）。当多技能上游仓库有新提交时，未改动的同仓其他技能触发 **0 次 Notion 写入**，本地 `effectiveRev` 保持稳定不重物化。

<p align="center">
  <img src="./docs/assets/02-sources-and-files.png" alt="ntn-skills Sources 与 Files 上下游联动及零冗余差异表" width="100%" />
</p>
<p align="center">
  <sub><b>Sources 与 Files 上下游联动</b> — 支持 <code>track</code> / <code>pinned</code> / <code>manual</code> 策略的 Git 仓库源，搭配零冗余的 <code>Files</code> 差异表（仅存草稿资产与 <code>override | delete</code> 补丁，未改动上游技能占 0 行）。</sub>
</p>

### 字段与本机 `config.json` 协同心智（怎么配不打架、不膨胀）

Notion 控制面只声明**「逻辑属性」**，每台机器的 `~/.config/ntn-skills/config.json` 只声明**「本机物理挂载」**，而 **Notion 顶部的各类数据库视图（View）纯粹是给人类巡检用的无副作用仪表盘**——`ntn-skills` 始终直连底层 Data Source 读取属性真值，你在网页端随意调整视图筛选、排序、分组或增删自定义视图，绝不会影响双机同步或本地挂载：

1. **`Visibility` × `Profiles` × `Scenes` 三维分工（切忌混用）**
   - **`Visibility`（何时占用上下文与推荐容量水位）**：
     - `always`（**建议严控在 `15～30` 个**高频底座与 `router` 路由技能）：直接挂入宿主默认目录，每轮会话常驻提示词；
     - `discoverable`（**建议 `50～250` 个**常备领域专长）：本地预物化到 `by-name/`，日常仅占 `skill-catalog` 或 `skill_find` 的 $O(1)$ 常数体积索引，库再大也不撑爆系统提示词；
     - `manual`（**无上限，`1,000+` 个**外部整仓长尾储备）：仅同步轻量元数据索引，显式通过 `$skill`、`skill_load`、`Requires` 或 `ntn-skills load` 点名时才按需拉取。
   - **`Profiles`（投递给哪台机器 / 哪个宿主 / 哪个组织边界）**：`Skills.Profiles` 多选标签（空值视为 `["default"]`）与本机 `config.json` 的顶层 `profiles` 及单个 `exports[i].profiles` 取交集。
     - *跟机器走*：例如桌面浏览器 `ego-browser` 仅安装在主力机 `pro`，将其 `Profiles` 设为 `["pro"]`，仅在 `pro` 的 `config.json` 声明 `"profiles": ["default", "pro"]`，纯 Worker 机器则完全看不见它。
     - *跟宿主走*：公共目录 `~/.agents/skills` 放 `["default"]` 公约数；特定 Coding Agent 独享技能（如 `claude`、`cursor`）通过对应私有导出目录（如 `~/.claude/skills`）的 `profiles` / `skills` / `exclude` 精准投递。
     - *公私隔离*：公司内部部署/监控技能设为 `["company"]`，与个人日常 `default` 平面天然隔离。
     ```jsonc
     // 主力桌面机 (~/.config/ntn-skills/config.json)：同时挂载公共 default 与桌面专属 pro 技能
     { "profiles": ["default", "pro"], "exports": [{ "dir": "~/.agents/skills", "profiles": ["default", "pro"], "default_only": true, "mode": "symlink" }] }
     // 轻量服务器 / 无头 Worker：共用同一个 Notion 库，自动过滤掉 pro 与 company 技能
     { "profiles": ["default"], "exports": [{ "dir": "~/.agents/skills", "profiles": ["default"], "default_only": true, "mode": "symlink" }] }
     ```
   - **`Scenes`（物理分片降噪、场景提权投影与 MCP 沙箱边界）**：
     - *决定 `skill-catalog` 物理分片*：引擎按 `Scenes` 将 `discoverable` 技能自动拆分为 `skill-catalog/references/<scene>.md`（未打标项兜底归入 `references/general.md`），保证 Agent 二跳读取时只加载当前领域的小清单。
     - *抓大放小的打标原则*：只需重点给 **`discoverable`** 技能划分 **5～8 个粗粒度主题**（如 `coding`、`ops`、`design`、`research`、`automation`）防止 `general.md` 臃肿即可；上千个 `manual` 长尾技能完全无需逐一打标。
     - *场景提权导出与 MCP 硬隔离*：导出目标一旦指定 `scenes`（如 `export --to <dir> --scene mobile` 或 `exports[i].scenes`），会自动将该场景下的 `always` **与 `discoverable`** 技能一并实体投递到目标目录；运行 `ntn-skills mcp --scenes ops,coding` 则会在服务端对 `skill_find` 和 `skill_load` 同时执行越界硬拦截。
2. **外部上游技能「无分叉定制」三阶梯（既持续跟进上游更新，又在同一平面守规矩）**
   - **阶梯 ① 锁选路边界（`Custom Description`）**：第三方上游常在 `description` 中写满 `MUST USE` 抢夺调用权。勾选 `Custom Description`（或运行 `ntn-skills set <name> --description "..."`）后，`upstream apply` 在自动拉取上游最新 `SKILL.md` 正文与脚本时**绝不覆盖你的本地 `Description`**。
   - **阶梯 ② 轻量物化钩子（`Local Patch`）**：无需勾选 `Custom Main` 硬分叉全文，直接在 Notion 的 `Local Patch` 文本列（或 `--patch`）填写声明式物化指令，每次本地合成 `SKILL.md` 时自动套用（纳入 `effectiveRev`）：
     - `@replace "Cursor" => "your coding agent"`：替换说明文本中的宿主绑定词（**默认自动跳过代码块与行内反引号命令**，防止误伤真实 CLI 命令名；需连同代码块替换时用 `@replace-all`）；
     - `@prepend` / `@append`：在正文顶部置入本机凭据/代理红线，或在底部追加联动说明（未写 `@` 指令的纯文本默认按 `@prepend` 置顶）。
     - **全链路防误改校验**：`ntn-skills set --patch` 在写入前强校验指令拼写与引号配对；若在 Notion 网页手改填错指令或上游改版导致 `@replace` 0 次命中，`sync`（自动跳过坏指令行，绝不污染 `SKILL.md`）、`doctor`（`local_patches` 检查项）与 `info` 会同步给出精准告警。
   - **阶梯 ③ 文件级覆盖与全文接管（`Files` Overlay / `Custom Main`）**：需替换/屏蔽附属脚本时走 `edit -> push` 写入 `Files` 表 `override | delete`；仅当需彻底重写整篇 `SKILL.md` 时才启用 `Custom Main = true`。
3. **桌面客户端自带本地目录源无感跟随（`local_upstreams`）**
   - 对于随本机桌面 App 安装包释放、无公开 Git 仓库的自带技能目录（如 `/Applications/SomeApp.app/.../skills/<name>`），首次运行 `ntn-skills new <dir> --no-adopt` 保源入库，再将该机器 `~/.config/ntn-skills/config.json` 配入 `"local_upstreams": [{ "dir": "...", "to": "<name>" }]`。
   - 本机跑 `upstream check | apply`（及后台定时任务）时自动比对目录文件哈希：App 未升级时 **0 次 Notion 读写**；升级变更后自动触发遵守 `Custom Description` 与 `Local Patch` 的覆盖同步（手动运行 `push <dir> --overwrite` 同样默认保护 `Custom Description`，仅传 `--force-description` 时才覆盖锁定描述）。
4. **停用与软归档（`Enabled` vs `Status = retired`）**
   - 临时调试停用仅取消勾选 `Enabled`；不再使用的技能运行 `ntn-skills rm <name>`（自动置 `Enabled = false`、`Visibility = manual`、`Status = retired` 并撤回全机软链），Notion 页面完整保留在独立的 `Retired` 视图中备查，日常活跃视图自动过滤 `Status != retired` 保持清爽。
   - **永久剔除外部上游仓库中的指定 Skill（保留墓碑，切勿直接删除 Notion 行）**：若某个上游 Git 源（如第三方技能集合仓）里有个别不需要的子技能，请使用 `ntn-skills rm <name>` 软退役并保留其 `Origin` 关联——该 `retired` 记录会充当永久墓碑，后续定时或手动运行 `ntn-skills upstream apply` 及 `ntn-skills source sync` 均会自动跳过，绝不会随上游新提交把它重新下载回来（若日后确需恢复，运行 `ntn-skills set <name> --enable` 或 `ntn-skills source sync <source> --include-retired` 即可原地复活，不产生重复 ID）。**切勿直接在 Notion 网页把该行删进废纸篓**，否则丢失墓碑后，一旦上游仓库发生 `force-push` 或执行补扫就会将其重新拉回。
   - **网页端「一键退役 / 恢复上线」按钮（可选自配技巧）**：由于 Notion 官方 REST API 将 `Button`（按钮）列限定为只读（不支持通过 API 创建或写入动作），`init` 不会越权改动按钮列；你可以在 Notion 的 `Skills` 表自配两个按钮列并按视图分流显隐——在活跃视图显示 **`一键退役`**（`Enabled` 设为**未勾选**、`Visibility` 设为 **`manual`**、`Status` 设为 **`retired`**），在 `Retired` 归档视图显示 **`恢复上线`**（`Enabled` 设为**已勾选**、`Status` 设为 **`active`**），即可在网页端零误触切换生命周期而不动废纸篓。

---

## 命令速查

### 初始化、内置手册、体检与消费检索
```bash
# 若 XDG 配置中已有 default_library，重跑 init 可省略 --root
ntn-skills init [--root <notion-page-url>] [--export ~/.agents/skills] [--export '${HOME}/agent-data/workflows:copy'] [--profile default] [--prefetch discoverable]
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall]
ntn-skills doctor [--json]
ntn-skills status [--days 30] [--json]
ntn-skills sync [--full] [--dry-run] [--coalesce] [--json]
ntn-skills find [关键词] [--scene <场景>] [--visibility always|discoverable|manual] [--json]
ntn-skills info <name> [--json]
ntn-skills load <name> [--refresh] [--path-only]
```

### 精确白名单与声明式投影导出
```bash
# 对账同步配置中的全部导出目标（包含 config.json 的 `include_exports`）
ntn-skills export [--dry-run] [--json]

# 按精确技能白名单投影（支持正本名或 slug，可选中 manual 技能并自动按需物化，默认展开 Requires 闭包且不生成 skill-catalog）
ntn-skills export --to <dir> --skills skill-a,skill-b [--exclude noisy-dep] [--with-requires | --no-requires] [--no-router] [--mode symlink|copy] [--dry-run] [--json]

# 按独立 JSON 声明文件批量投影（支持 `{ bundles?, exports }`、`ExportTarget[]` 或单个 `ExportTarget`）
# spec 文件中的相对 `dir` 相对该 spec 文件所在目录解析；`copy` 模式仅接管含 `.ntn-managed-copy.json` 的目录，与原有非受管目录安全共存
ntn-skills export --spec ./exports.spec.json [--dry-run] [--json]
```

在 `~/.config/ntn-skills/config.json` 中还可声明顶层复用的 `bundles`（`Record<string, string[]>`）以及外部清单文件 `include_exports`（`string[]`，支持 `~` 与 `${HOME}` 展开）。每个导出目标均可配置 `skills`、`bundles`、`exclude` 与 `include_requires`，与既有 `profiles`、`scenes`、`router`、`mode` 完全兼容。

### 草稿创建、批量元数据、Overlay 调优与入仓毕业
```bash
# 隔离工作区编辑闭环（严禁直接修改只读 store/）
WORKDIR=$(ntn-skills edit "<name>")
ntn-skills diff "$WORKDIR" --remote
ntn-skills push "$WORKDIR" [--dry-run]
ntn-skills push [<workdir...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--json]
ntn-skills push <plain-dir> --overwrite [--to <skill-name>] [--force-description] [--dry-run] [--json]   # 普通本地目录直推覆盖（保留源目录并默认遵守 Custom Description）
ntn-skills abort "$WORKDIR"

# 单个或批量新建/原地收编纯 Notion 技能（--pending 须显式指定可见性；--dry-run 零写入预览冲突与敏感文件拦截）
ntn-skills new [<dir...>] [--pending] [--exclude <name,...>] [--include-symlinks] [--name <name>] [--visibility always|discoverable|manual | --always | --discoverable | --manual] [--profiles default] [--scenes ops] [--adopt | --no-adopt] [--dry-run] [--json]
ntn-skills set [<name...>] [--source <source-name>] \
  [--visibility always|discoverable|manual | --always | --discoverable | --manual] \
  [--enable|--disable] [--add-profile <p>] [--rm-profile <p>] [--add-scene <s>] [--rm-scene <s>] [--require <dep>] \
  [--description <text> | --reset-description] [--patch <rules> | --clear-patch]

# 全向归属流转（Notion 草稿毕业入仓 / 热补丁定稿回流 / Repo A -> Repo B 跨仓搬家 / 脱离回炉 Notion）
ntn-skills migrate <name...> --to-repo <local-git-repo> [--source <source-name>] [--subdir skills] [--from-repo <old-git-repo>] [--push] [--dry-run]
ntn-skills graduate <name...> --to-repo <local-git-repo> [--push] [--dry-run]   # migrate 的语义别名
ntn-skills pull <name> <git-repo-skill-dir> --clean [--bake-patch]
ntn-skills attach [<name...>] --source <source-name> [--path <repo-relative-dir>] [--all-matching] [--clear-patches]
ntn-skills detach <name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]
ntn-skills reset-overlay <name> [<file-path>]
ntn-skills rm <name>   # 软标记 retired 并撤回本地软链，绝不物理硬删
```

### 上游源维护与后台定时调度
```bash
# 导入新 Git 源（外部大仓默认 manual；个人主力仓可加 --discoverable 与 --scenes）
ntn-skills source add <repo-url> [--name <name>] [--ref main] [--root skills] [--policy track|pinned|manual] [--discoverable] [--scenes ops,coding]
ntn-skills source list
ntn-skills source sync <name> [--update-pinned] [--include-retired]
ntn-skills upstream check [<source>]
ntn-skills upstream apply [<source>] [--dry-run] [--max-sources 10] [--timeout-sec 180]

# 原生系统定时任务（macOS launchd / Linux systemd）与外部调度器模板导出
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] [--upstream-every 6h]
ntn-skills schedule status
ntn-skills schedule uninstall
ntn-skills schedule export --target dagu|github-actions|crontab
```

---

## 内置只读 MCP Server（`ntn-skills mcp`）

任意支持标准 `stdio` JSON-RPC 2.0 MCP 的 Agent 宿主（如 Antigravity `agy`、Claude Code、Cursor、Windsurf 等）均可直接按需检索与加载本地技能库：

```bash
ntn-skills mcp [--library <uuid>] [--scenes ops,coding] [--instructions "<text>"]
```

仅暴露 2 个只读工具（`readOnlyHint: true`）：
- **`skill_find`**：空调用返回各场景 `discoverable` 数量概览防止刷屏；关键词/场景查询返回按相关性打分且截断的紧凑列表。
- **`skill_load`**：按技能正本名或连字符 slug 按需物化并返回完整 `SKILL.md` 正文、本地目录及 `Requires` 依赖路径。

通用 `mcp_config.json` 配置示例（`agy` 等支持即时加载的宿主可加 `"eager": true`）：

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

如需限定某宿主仅可见特定场景，可将 `args` 设为 `["mcp", "--scenes", "ops,coding"]`。

---

## Pi 扩展

安装时追加 `--with-pi`（或将 `packages/pi-extension` 软链至 `~/.pi/agent/extensions/ntn-skills`），即可在 Pi 中获得：
- **`$skill-name` 内联自动物化**：即使技能处于 `discoverable` 或 `manual` 档位，在提示词中直接写 `$技能名` 即可从本地只读存储按需注入本轮上下文；
- **`skill_find` 与 `skill_load` 原生工具**：支持按关键词、`scene`、`visibility` 零网络检索本地全量目录并按需加载长尾技能，自动计入 `Hot Loads` 热度榜。

---

## 生态位与方案对比

不同规模的技能库与不同层级的 Agent 基础设施，适合不同的管理范式。`ntn-skills` 并不试图取代本地软链或多 Agent 控制面，而是专注解决**大规模 Skill 资产的可视化治理、上游演进与分层物化**。

常见的三类方案各有清晰定位：

1. **纯本地 / Git 软链**（dotfiles、`skills.sh`、手工软链）：启动最快、零外部依赖，所有变更完全透明地留在本地文件与 Git 历史中。
2. **多 Agent 控制面 / 网关**（如 [Magpie](https://usemagpie.ai)）：一体化管理多 Agent 模型路由与回退、本地 Gateway 与配额预算、共享 MCP 服务器（含 MCP Router）、全局指令以及本地 Skill 分发与路由（`magpie-skills`）；离线优先、零外部知识库服务依赖、开箱即用，并支持可选的端到端加密 WebDAV / S3 / GitHub 跨机同步。
3. **`ntn-skills`**：以 Notion 3 表（`Sources`、`Skills`、`Files`）作为可视化知识中台，结合上游 Git 追踪与非破坏性 Overlay 热补丁、三层可见性（`always` / `discoverable` / `manual`）与零哈希 `by-name/` 稳定目录、精确白名单与 `Requires` 依赖自动闭合的多目录切片导出，以及 Pi 扩展与内置 `ntn-skills mcp` 按需物化。

| 对比维度 | 纯本地 / Git 软链 | 多 Agent 控制面（如 [Magpie](https://usemagpie.ai)） | `ntn-skills` |
| :--- | :--- | :--- | :--- |
| **真相源与编辑体验** | 本地目录与 Git 提交；完全受控于编辑器与 PR，但跨机同步需自行维护 | 本地 Library 目录与配置（`library.json`），支持桌面 / TUI / Web 与 CLI 管理，以及可选的加密 WebDAV / S3 / GitHub 同步 | Notion 3 表数据库 + Git 上游源；支持网页与手机端随时编辑元数据与草稿，单向同步至本机不可变快照（`0444/0555`） |
| **规模与多视图治理** | 扁平清单直观透明；规模扩大后缺少结构化筛选、使用热度与生命周期视图 | 支持按 Agent 勾选、单机禁用（`off-here`）、按项目挂载与单一 Skill 路由（`routed` / `direct`）；偏文件系统清单视角，无关系型多视图 | 面向 50–1,000+ 技能；可在 Notion 按 `Scenes`、`Profiles`、`Visibility`、`Origin`、`Status` 多维筛选分组，配合本机 30 天 `Hot Loads`、`Overlays` 与 `Draft Buffer` 治理报表 |
| **上游追踪与热补丁** | 依赖 Git submodule、Fork 或重跑安装脚本；微调上游技能通常需要维护 Fork | 内置从 GitHub / Git 更新技能与可选 `auto-update`；检测到本地改动时会保留本地版本并跳过更新（除非显式 `--replace-edits` 覆盖），不提供结构化补丁层 | 支持 `track` / `pinned` / `manual` 策略与子树哈希剪枝；可在不 Fork 的前提下用 Notion Overlay（`Custom Main` + `Files` 差异层）叠加上游实测，一键 `reset-overlay` 或干净导出回仓 |
| **上下文与多目录切片** | 链接的技能默认全部落在顶层；按目录切片与依赖闭合需手工维护 | 支持按 Agent / 项目以软链或副本分发，并可用 `magpie-skills` 路由（`routed` / `direct`）收口提示词开销 | 三层可见性、零哈希 `by-name/` 软链与极简 `skill-catalog`、声明式多目录切片（`--skills`、`bundles`、`--spec`、`symlink` / `copy`）且自动展开 `Requires` 闭包，外加 `ntn-skills mcp` 与 Pi `$skill` 按需加载 |
| **外部依赖与适用场景** | 仅依赖本地文件系统与 Git；适合 `< 20` 个稳定技能或单仓小团队 | 离线优先、零外部 SaaS 依赖、开箱即用；适合希望用一个工具同时管模型、路由、MCP、全局指令与中小规模技能库 | **代价**：需要 Notion 账号/令牌与后台同步；技能 `< 20` 个时纯本地或 Magpie 更轻量。适合跨多上游源、多机器与多宿主沉淀 50–1,000+ 技能且追求日常消费零网络请求 |

### 坦诚的边界与取舍

- **引入 Notion 与同步链路**：`ntn-skills` 需要 Notion 账号和 Integration Token 作为控制面，网页端修改需等待后台定时同步（或手动执行 `ntn-skills sync`）才在本机生效，并非纯离线零外部账户方案。
- **小规模场景不必过重**：如果你的活跃技能不到 20 个且很少跨多个上游大仓做二次定制，纯本地 / Git 软链或 Magpie 内置的 Library 往往更轻便、维护面更小。
- **刻意保持单一职责**：`ntn-skills` 不负责模型路由、API Gateway、全局共享指令或通用 MCP 代理，这些能力交给专业控制面更合适。

### 推荐互补组合

`ntn-skills` 与 [Magpie](https://usemagpie.ai) 这类多 Agent 控制面天然处于不同层级，搭配使用可以各取所长：

- **Magpie 负责运行底座与统一分发**：集中管理模型订阅与 API 密钥、路由组与回退策略、本地 Gateway 与预算、全局共享指令，以及向本机各 Agent 统一分发 MCP 服务器。
- **`ntn-skills` 负责百级至千级 Skill 知识中台**：在 Notion 中可视化整理、演进与追踪多上游技能并打可回退热补丁，再按三层可见性与精确白名单 / `Requires` 闭包物化到 `~/.agents/skills`、`:copy` 沙盒或项目专属目录。
- **推荐衔接方式**：用 Magpie 以 `local` 模式将 `ntn-skills mcp` 注册并分发给本机各 Agent（仅留在本机，不随跨机同步覆盖其他机器路径）；若已开启 Magpie 的 MCP Router，将其设为 `direct` 模式保持各 Agent 直连本地 stdio；同时让 `ntn-skills export` 单独接管本地 Skill 目录，避免两端重复管理同一目录：

```bash
# 通过 Magpie 向本机指定 Agent 分发 `ntn-skills mcp`（`--local` 使其仅留在本机，不参与跨机同步）
magpie library mcp add ntn-skills ntn-skills mcp agents=claude,codex --local

# 若已开启 Magpie MCP Router，将 `ntn-skills` 设为直连模式，由各 Agent 直接拉起本地 stdio
magpie library mcp router ntn-skills direct
```

---

## 安全与数据边界

- **日常消费零网络请求**：日常会话仅读取 `$XDG_DATA_HOME/ntn-skills/store/`（默认 `~/.local/share/ntn-skills/store/`）下的只读不可变快照（`0444/0555`）；仅在显式运行同步/维护 CLI 或系统定时任务时访问 `api.notion.com` 与用户配置的 Git 远端。
- **本地凭据保护、上传前置敏感文件拦截与零第三方遥测**：`credentials.env` 存放在 `$XDG_CONFIG_HOME/ntn-skills/`（默认 `~/.config/ntn-skills/credentials.env`），`doctor` 强制校验 `0600` 权限；`new` 与 `push` 上传前执行 Fail-Closed 安全扫描，自动阻断越界符号链接及高危敏感文件（`.env`/`.env.*`（豁免 `.env.example`/`.sample`/`.template`/`.dist`）、私钥证书、`*credentials*.json`/`*secret*.json`/`token.json`/`secrets.yaml`/`.netrc` 及含 `_authToken` 的 `.npmrc`）且绝不打印文件内容；调用统计（`telemetry/usage.jsonl`）与同步日志（`2 MiB` 上限轮转）100% 留在本机，绝不外发。
- **非受管目录保护与零永久删除**：`export` 绝不覆盖宿主目录中已有的非受管文件或软链；工作区和过期缓存回收统一移入系统废纸篓；Notion 技能下线走软标记 `Status = retired`。
- **形式化验证**：核心并发锁、重叠窗口增量同步与原子快照切换不变量配有 TLA+ 规约（见 [`verification/`](./verification)）。

---

## 适用范围与非目标

- **聚焦 Agent Skills 生命周期**：`ntn-skills` 专注管理基于 `SKILL.md` 与附属脚本/参考文档的技能资产；不承担 MCP Server 托管代理、通用密钥管理或宿主系统初始化编排。
- **刻意保持单向三通道边界**：`ntn-skills sync` 仅从 Notion/Git 向本机单向拉取（支持 `--dry-run` 零磁盘写入预演）并在 `Local Pending` 提示本地未入库增量，绝不静默将本地临时试验推上云端；新建与批量收编走 `new`（含 `--pending` 与 `--dry-run`），修改已有技能走 `edit -> diff --remote -> push`（含批量 `push --pending`）或显式单目录 `push <dir> --overwrite | --to <name>`。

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
bun run check   # 依次执行 biome lint、tsc 类型检查与全套不变量单元测试
```

- [贡献指南 (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [安全策略 (`SECURITY.md`)](./SECURITY.md)
- [变更日志 (`CHANGELOG.md`)](./CHANGELOG.md)
- [MIT 许可证 (`LICENSE`)](./LICENSE)
