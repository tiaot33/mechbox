## Codebase

Go module。后端核心是 `internal/library` 中的 `library` 包 —— 完整的进程内技能库(Library,见 ADR 0008),供本项目的 Go 调用方使用。SQLite 数据库是唯一权威数据源,磁盘上各 Agent 目录里已安装的技能文件夹由它生成。

**先读 `internal/library/doc.go`**(包说明:按用户流程列出每一步的方法与所在文件,以及跨文件的实现机制),方法签名与各类型的说明用 `go doc -all ./internal/library` 查看。本节只写目录职责与约定,按文件的细节以 doc.go 和代码的 doc comment 为准。

### 目录

- `internal/library/` — `package library`:公开类型、公开方法与用户流程的编排。公开方法与其私有辅助函数按用户流程放在同一个文件里(`fetch.go`、`update.go`、`install.go` 等,对应关系见 doc.go);`library.go` 是实例生命周期与共享状态,`errors.go` 是公开错误类型与唯一的错误翻译点。
- `internal/library/internal/` — 实现子包,每个外部系统一个:
  - `store` — SQLite:建表与校验、旧数据库的备份与逐版升级、事务、同步用的快照与整库替换;`schema.sql` 是唯一的 DDL 来源,`migrations/` 是从 schema 版本 27(v0.0.2 起)往后每一版的升级。
  - `agentdir` — Agent 目录与已登记项目的全部路径与文件操作:用户主目录、由相对路径拼出作用域目录与技能文件夹、路径的规范化与比较、校验用户填的目录与项目路径，以及技能文件夹的暂存、移到位、撤销与读取。`library` 不直接用 `os` / `filepath` 处理这些路径。每个操作按路径选实现:路径在 `\\wsl.localhost\` 下的交给 `distro.go`(经 `wsl` 在那个发行版里执行命令),其余交给 `native.go`。
  - `source` — 来源的公共接口(`Kind`、`Snapshot`)、按类型分派与子包共用的错误;每种来源一个子包:`local`(本地目录)、`github`、`git`(GitLab 与其他 Git 服务)、`download`(直接下载)、`wellknown`(well-known 索引);`catalog` 把这几种来源登记在一起，按固定顺序认出用户输入是哪种来源，`library` 只经它和 `source` 的公共接口用来源;`gitcmd` 是 Git 类来源共用的 git 命令,`discovery` 是各来源共用的候选发现规则与读取上限。
  - `market` — skills.sh 的搜索与审计接口。
  - `ai` — 调用 AI 服务:OpenAI 兼容的接口用 OpenAI SDK,Anthropic 的接口用 Anthropic SDK;两个 SDK 都不读环境变量。
  - `s3` — 同步用的 S3 对象读写。
  - `proxy` — 网络代理:读取 macOS / Windows / Linux 的静态系统代理,管理代理模式(跟随系统、手动 HTTP / SOCKS5、不用代理)、HTTP 客户端与给 `git`、`gh` 子进程注入的代理环境变量。
  - `ghproxy` — GitHub 镜像加速(gh-proxy):判断哪些地址可以改写成 `https://gh-proxy.org/<原地址>`,给 GitHub 来源与直接下载用的 HTTP transport(只改写不带令牌、Cookie 与查询串的首个请求,镜像不可用或卡住时改直连)与镜像尝试的时限;经镜像的 `git` 命令由 `source/github` 先试一次镜像地址，由 `gitcmd.ThroughMirror` 去掉用户配置的凭据。
  - `wsl` — WSL 发行版：列出发行版、取发行版的主目录，在发行版里执行命令(每个发行版一个常驻的 `wsl.exe --exec /bin/sh`,命令只用 GNU 与 busybox 都支持的写法),以及给本地目录来源读发行版里目录的 `fs.FS`。发行版里的路径写成 `\\wsl.localhost\<发行版>\...`。
  - `skilllock` — 解析 `npx skills` 留下的来源记录，给未纳管技能认出来源(不是一种来源);记录文件由 `agentdir` 读出。
  - `skillfile` — 技能文件、文件集合比较与内容指纹,`library` 与各子包共用。
  - `agentsettings` — 解析技能对 Claude Code、Codex 声明的设置:`SKILL.md` frontmatter 里 Claude Code 才读的字段与 `agents/openai.yaml`,按各 Agent 自己的规则,解析不出来就当作没写。
  - `process` — 各子包启动外部命令(`git`、`gh`、`wsl.exe`)时共用的进程设置:在 Windows 上不弹出命令行窗口，取消时连同子进程一起结束;启动 `git`、`gh` 时用 Library 指定的环境变量(经 ctx 带下来,没指定时用进程的),并在其中的 `PATH` 里找命令。
- `internal/library/platformtest/` — 只给测试与桌面端非生产构建(`!production`)导入：在 macOS、Linux 上模拟 WSL 发行版、读不出可执行位的 Windows 目录与系统代理。生产构建的应用代码不导入它。
- `test/library/` — 技能库的集成测试。
- `cmd/desktop/` — 桌面端(Wails v3,与 Library 同进程,ADR 0008):绑定服务开放 Library 的全部方法,`frontend/` 是 React + TS 前端,`frontend/bindings/` 由 `wails3 generate bindings` 生成、不手改。开发、构建与约定见 `cmd/desktop/README.md`,测试见 `docs/testing.md`。

### 依赖方向

- 应用依赖 Library,Library 不依赖应用。新增应用时默认共用根 module,入口放 `cmd/<app>/`;桌面端的位置见 [ADR 0008](docs/adr/0008-desktop-is-wails-v3-in-process.md)。
- 子包放在 `internal/library/internal/` 下,只有 `library` 和 `platformtest` 能导入;子包里只给 `platformtest` 用的导出(`wsl.Emulate`、`wsl.EmulateDistros`、`agentdir.WithoutModes`、`proxy.Emulate`)应用代码不调用。用户流程的编排留在 `package library`。
- 每个外部系统(SQLite、Agent 目录、各来源、skills.sh、S3、AI 服务、gh-proxy)一个子包;子包用自己的记录类型(如 store 的记录),由 `library` 转换成公开类型。

### 错误

子包不知道公开错误码,只返回自己的哨兵错误(如 store 的 `ErrNotFound`、source 的 `ErrUnreachable`)或错误类型(如 source 的 `NotFoundError`),由 `errors.go` 的 `typedError` 统一翻译成公开的 `Error` / `ErrorCode`。新增错误时在子包里定义哨兵或类型,在 `typedError` 里加翻译。

### 新增一种来源

1. 在 `internal/library/internal/source/` 下加子包,导出 `Type`、识别输入的 `Matches` / `Locate`(要联网才认得出的给 `Probe`)和实现 `source.Kind` 的类型。
2. 在 `source/catalog` 的 `New` 里登记，并在 `classify`(要联网才认得出的在 `probe`)的识别顺序里放到合适的位置;`Locate` 和 `Refs` 都按它分派。
3. 在 `library` 包的 `skills.go` 里加 `SourceType` 常量，补上 `doc.go` 与 `PreviewFetch` 的 doc comment 里列来源种类的地方，重新生成前端绑定，并在前端给这种来源起显示的名字。
4. 在 `test/library/library_sources_test.go` 的 `sourceKinds` 里加一行，让它和其他来源走同一遍入库、检查更新、更新、新技能、删除。

`PreviewFetchRequest` 只有一个输入,不加字段。入库、更新、检查更新与错误翻译的流程都不用改。

### 改表结构

改 `schema.sql`(包括表内列上的注释)后，在仓库根目录运行 `go run ./internal/library/internal/store/migrationgen <这一步做了什么>` 生成 `migrations/` 里的下一版升级，看过后一起提交;命令停下来或提示删列、删表时，先读 [ADR 0003](docs/adr/0003-database-upgrades-step-by-step.md)。还没发布的升级要重做就删掉文件重新生成;已经发布的升级保持原样。要放弃旧版本、删掉旧的升级文件时按 ADR 0003 的「挪起点」做。

### 测试

写测试、跑检查、在 app 里验证界面之前，先读 [测试改动](docs/testing.md)：按改动选要跑的检查，测试放在哪里、怎样命名，以及用现成的开发数据(`wails3 task dev:seed`)在 app 里验证，不另造技能。

### 注释

**`library` 包的导出标识符(类型、函数、方法、常量)都写 doc comment;`schema.sql` 也写注释。其他非测试代码(未导出的实现、各子包)不写注释**(`//go:build`、`//go:embed` 等编译指令除外)。注释一律使用中文;标识符、技术术语保留英文。

## Agent skills

### Ecosystem background

涉及 Skill 格式、Agent 发现/调用、Agent 发现目录或同名行为时，先读 [Agent Skills 背景](docs/agents/agent-skills-background.md)；不熟悉生态时也从这里开始。本项目与生态的对应关系、尚未确认的差异见该文末节。

### Product

设计桌面端交互，或判断一个功能该不该做、该做成什么样时，先读 [产品定位](docs/product/positioning.md)。涉及检查更新、更新、回滚时，再读 [更新的产品逻辑](docs/product/update.md)。任何功能都要守住的承诺见 [ADR 0010](docs/adr/0010-product-promises.md)。

### Issue tracker

Issues live in this repo's GitHub Issues (via the `gh` CLI). See `docs/agents/issue-tracker.md`.

### Issue labels

Creating or labelling an issue: one type, one or more areas, one triage state (the five canonical roles, each label string equal to its role name). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
