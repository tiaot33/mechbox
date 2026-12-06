# 测试改动

本指南说明改完代码以后怎样验证：先按改动的位置选要跑的检查，再按对应小节运行检查、补测试或在 app 里看界面。所有测试数据都在仓库里。除了名字以 `[网络]` 开头的 e2e 步骤，测试都不访问网络。

- [按改动选要跑的检查](#按改动选要跑的检查)
- [运行 Go 测试](#运行-go-测试)
- [写 Go 测试](#写-go-测试)
- [运行前端检查](#运行前端检查)
- [运行端到端验证](#运行端到端验证)
- [写端到端验证的步骤](#写端到端验证的步骤)
- [改端到端验证的测试数据](#改端到端验证的测试数据)
- [在 app 里验证界面](#在-app-里验证界面)
- [更换开发数据的技能快照](#更换开发数据的技能快照)

## 按改动选要跑的检查

先找到改动所在的行，跑「必跑」一列；改动会改变界面上看到的行为时，再做「另外」一列。

| 改动的位置 | 必跑 | 另外 |
| --- | --- | --- |
| `internal/library/` 及其子包 | Go 测试、`go vet` | 行为会出现在界面上时，跑 e2e |
| `cmd/desktop/` 下的 Go 代码 | Go 测试、`go vet` | 同上 |
| `cmd/desktop/frontend/src/` | 前端类型检查、前端单元测试 | 在 app 里看界面；改了操作流程时跑 e2e |
| `cmd/desktop/e2e/`、`cmd/desktop/testdata/e2e/` | e2e | — |
| `cmd/desktop/devseed/`、`cmd/desktop/testdata/dev/` | `wails3 task dev:seed`，再在 app 里核对 | — |

各项检查覆盖的范围：

- **Go 测试**：技能库的全部公开方法（`test/library/`），各子包的内部实现，以及桌面端的 Go 代码（绑定服务、设置、自动检查更新、自动推送、菜单、卸载，和 `cmd/desktop/internal/` 下的回收站、新版本、系统平台代码）。
- **前端单元测试**：不碰界面、不调技能库的纯函数：`frontend/src/lib/` 里的，以及 `frontend/src/features/` 下各写操作流程里抽出来的判断（`*-rules.ts`）。
- **e2e**：把桌面端编译成 server 模式，用 Chrome 按界面操作走一遍技能库的全部功能，并核对磁盘上的技能文件夹。
- **在 app 里看界面**：e2e 覆盖不到的视觉细节，以及只有原生窗口才有的行为（见[在 app 里验证界面](#在-app-里验证界面)）。

### 按阶段拉开检查梯度

写代码或处理局部修改时，不用每改几行都跑一遍全量集成测试、全量 e2e 和原生窗口：

| 阶段 | 跑什么 |
| --- | --- |
| 写代码、改局部问题时（秒级反馈） | Go 只跑改动所在的包或匹配的用例（如 `go test ./internal/library/internal/agentdir`、`go test ./test/library -run TestInstall`）；前端跑 `pnpm exec tsc && pnpm test`；e2e 只跑对应的场景组（`pnpm test --group settings` 或按步骤名过滤） |
| 提交或合并之前（全量守门） | 跑一次全量 `go test ./...`、`go vet ./...`；改了界面操作流程时跑一次完整的离线 e2e |
| 在 app 里验证界面（`dev:seeded`） | 只用来验证 e2e 覆盖不到的原生窗口行为与视觉细节（毛玻璃、关闭窗口后留在菜单栏、单实例重开、Dock 角标、原生系统菜单、系统目录选择框等）；普通的列表、表单、确认框交互已经由 e2e 覆盖时，不用再开原生窗口点一遍 |

## 运行 Go 测试

### 前置条件

- Go，版本不低于 `go.mod` 里写的 1.26
- `git`：集成测试用真实的 Git 仓库

### 步骤

1. 在仓库根目录运行全部 Go 测试，包括 `cmd/desktop` 的测试：

   ```sh
   go test ./...
   ```

   全部通过时，每个包输出一行 `ok`。全量运行约 1 min，大部分花在 `test/library` 上。代码没变的包，`go test` 直接用缓存的结果，输出里带 `(cached)`。

2. 运行静态检查：

   ```sh
   go vet ./...
   ```

   没有问题时没有输出。

3. 可选：只跑技能库的集成测试，或只跑名字匹配的测试：

   ```sh
   go test ./test/library
   go test ./test/library -run TEST_NAME
   ```

   把 `TEST_NAME` 替换为测试函数名或它的正则，如 `TestInstall`。

4. 可选：统计技能库的覆盖率：

   ```sh
   go test ./test/library -coverpkg=./internal/library/...
   ```

   输出末尾的 `coverage:` 一行是技能库所有包合起来的语句覆盖率。

### 有些测试会跳过

下面几种测试在条件不满足时跳过，`go test -v` 的输出里写着原因：

| 条件 | 跳过的测试 |
| --- | --- |
| 以 root 运行 | 注入目录权限故障的测试，root 不受目录权限限制 |
| 文件系统区分大小写 | 只在大小写不敏感的文件系统上才会出现的情况，如 `.AGENTS` 和 `.agents` 是同一个目录 |
| Windows | 检查数据库文件权限的测试，Windows 上权限由 ACL 决定 |
| 没有 `git` 或 POSIX shell | `agentdir`、`wsl` 子包的部分单元测试 |

WSL 相关的测试不需要 Windows。测试调用 `internal/library/platformtest` 的 `EmulateWSL`，让本机的 `sh` 充当 WSL 发行版，所以在 macOS 和 Linux 上照常运行。

Windows 本机的目录读不出可执行位，相关的测试也不需要 Windows。测试调用 `platformtest.WithoutFileModes`，本机的目录就像在 Windows 上一样，读出的文件一律是普通文件（见 `test/library/library_modes_test.go`）。

`platformtest` 只给测试与桌面端非生产构建（`!production`）导入，生产构建的应用代码不导入它；它改的是整个进程的设置，结束时还原。

## 写 Go 测试

### 放在哪里

按测试经过的接口选位置：

| 测试经过 | 放在 | 包名 |
| --- | --- | --- |
| 技能库的公开方法 | `test/library/` | `library_test` |
| 某个文件内部的实现 | 被测文件旁边 | 被测文件的包 |
| 桌面端的 Go 代码 | `cmd/desktop/` 或 `cmd/desktop/internal/<子包>/` 下被测文件旁边 | `main` 或子包名 |

只经公开 API 的集成测试放在顶层 `test/` 下，按被测对象分目录。新的被测对象另建目录，如 `test/<对象>/`。

### `test/library/` 的文件怎样命名

测试文件按被测方法所在的源文件命名：

- 文件名前缀就是那个源文件，后面可以加方面。例如 `PreviewFetch` 在 `fetch.go`，它的测试在 `fetch_preview_test.go`。
- 某种来源特有的行为放 `source_<来源>_test.go`，如 `source_github_test.go`。
- 技能库整体的性质放 `library_<方面>_test.go`。方面包括并发、多进程、建表、错误、JSON 契约。
- 一个测试用到几个方法时，按它主要验证的那个方法归属。

找某个方法的测试，可以按方法名搜索（如 `lib.Install(`），或用 `go test -run`。

### 测试数据由每个测试自己造

集成测试不用 `testdata/` 里的共享数据，每个测试只造它要的最少数据。数据和断言写在同一处，读测试就能看出它测什么。共享数据集里加一个用例，会让断言「库里正好有这几个技能」的其他测试失败；各造各的数据就没有这个问题。

造数据用 `test_helpers_test.go` 里的辅助函数，一个技能一行：

| 要造的数据 | 辅助函数 |
| --- | --- |
| 入库一个本地技能，正文是 `# <名字>` | `fetchNamedSkill` |
| 入库一个本地技能，指定正文 | `fetchSkillWithBody` |
| 入库一个本地技能，之后要改来源再更新 | `fetchLocalSkill`，返回技能文件夹；来源是它的上一级目录 |
| 入库一个带可执行脚本的技能 | `fetchExampleSkill` |
| 从直接下载的 zip 入库 | `zipArchive` 打包，`serveArchive` 用 `httptest` 提供下载并返回入库预览请求 |
| 在 Git 仓库里提交 | `runGit`、`commitGit` |
| 打开一个临时数据库 | `openTestLibrary` |

辅助函数用真实的 SQLite 文件、Git 仓库和 `httptest` 服务，不用 mock。要隔离本机的 `gh` 登录时用 `stubGitHubCLI`，它把假的 `gh` 放进这个测试的 `PATH`。

### 假远端、主目录、环境变量与并行

每个顶层测试有自己的假远端、用户主目录和 `git`、`gh` 的环境变量，不改全局的 `http.DefaultClient`、`HOME` 和进程的环境变量：

- **打开技能库**用 `openTestLibrary` 或 `openTestLibraryAt`。直接调用 `library.Open` 时带上 `testOptions(t)...`，否则这个技能库会访问真的网络、用进程的主目录和环境变量。
- **假远端**用 `stubHTTP(t, ...)` 设置，或用建在它上面的 `serveArchive`、`serveSite`、`stubHTTPResponse`。要把自己不管的请求转给原来的假远端时，先用 `testTransport(t)` 取出它。
- **主目录**用 `setTestHome(t, dir)` 指定；没指定时是一个临时目录。整个测试进程的 `HOME` 在 `TestMain` 里换成了空目录，`git`、`gh` 读不到本机的配置。
- **`git`、`gh` 的环境变量**用 `setTestEnv(t, key, value)` 设置，用 `testEnv(t, key)` 读取：git 配置文件、改写仓库地址、SSH 命令、超时，假的 `gh` 或 `git` 放进 `PATH`，清掉 `gh` 的令牌，都用它。它只改这个测试里技能库启动的命令和构造测试仓库的 `runGit`，不改进程的环境变量；已经打开的技能库下一次读来源或查已提交的文件夹时就用上。
- **并行**：测试第一行写 `t.Parallel()`。下面几种不能并行：
  - 改整个测试进程的：调用 `t.Setenv`（核对技能库不读进程的环境变量、换进程的 `HOME` 或 `TMPDIR`）、`t.Chdir`（相对路径），以及用 `platformtest` 模拟 WSL 或读不出可执行位的。这几种与 `t.Parallel()` 写在一起时 Go 会直接 panic（`platformtest` 的两个函数开头也调用了 `t.Setenv`）。
  - 依赖计时的：如 `library_multiprocess_test.go` 里核对等够数据库忙等时间的测试，和别的测试一起跑时计时不准。

### 新增来源或绑定方法时要改的测试

- 新增一种来源：在 `test/library/library_sources_test.go` 的 `sourceKinds` 里加一行，让它和其他来源走同一遍入库、检查更新、更新、新技能、删除。其余步骤见 `AGENTS.md` 的「新增一种来源」。
- 技能库新增方法：`cmd/desktop` 的 `TestLibraryServiceExposesEveryLibraryMethod` 检查每个方法都开放给了前端。绑定服务没跟上时，这个测试失败。

## 运行前端检查

### 前置条件

- Node.js 和 pnpm
- 在 `cmd/desktop/` 下运行过一次 `pnpm install`。`frontend/` 与 `e2e/` 是同一个 pnpm workspace，一次装好两边的依赖。

### 步骤

1. 在 `cmd/desktop/frontend/` 下运行类型检查：

   ```sh
   pnpm exec tsc
   ```

   没有类型错误时没有输出。

2. 运行前端单元测试（vitest）：

   ```sh
   pnpm test
   ```

   输出末尾是通过的测试数，如 `Tests  20 passed (20)`，用时约 1 s。

### 写前端单元测试

前端单元测试只测不碰界面、不调技能库的纯函数，测试文件放在被测文件旁边，如 `lib/consent.test.ts`。断言只经被测函数的参数和返回值，不测内部细节。

被测的纯函数放在这几处：

- 默认勾哪些、写之前说明什么，这类守住[产品承诺](adr/0010-product-promises.md)的规则都放在 `lib/consent.ts`。改这些规则时，必须同时改 `lib/consent.test.ts`。弹窗里每一处勾没勾(更新计划、用目录里的修改更新的 `InstallChoices`，重新安装确认框的 `ReinstallChoices`)也经这个文件的函数读、改，弹窗不自己拼键。
- 写操作流程里其余的判断放在流程旁边，用流程命名的 `<流程>-rules.ts`，测试是同一目录的 `<流程>-rules.test.ts`，如 `features/install/install-rules.ts`。这些判断从快照、计划、巡检结果或调用结果算出要问什么、要做什么、结果怎么归并。

  `-rules.ts` 不导入 `lib/ui`、`LibraryService`、`AppService` 和 `components/`，也不调 `currentSnapshot()`；`lib/library` 只导入类型。用到的数据都经参数传进来：调用失败的错误由流程先经 `toLibraryError` 转好，逐项执行的结果按下标对应着传进来。流程函数只做这几件事：读数据、调这些纯函数、弹窗、调技能库、提示结果。

  改了流程里的判断，同时改对应的 `-rules.test.ts`。只是原样转发、没有判断的流程不另拆。界面组件不导入 `-rules.ts`：几个界面或几个流程都要用的判断放进 `lib/` 对应主题的文件。
- 从快照算出界面内容的函数按主题放在 `lib/` 下各自的文件里（`scope.ts`、`places.ts`、`installs.ts`、`unmanaged.ts`、`same-name.ts`、`source.ts`、`source-state.ts`、`pages.ts`、`result-rows.ts`），测试是旁边的同名 `.test.ts`。新函数放进对应主题的文件，不另开一个什么都放的文件；只有一个流程用的，放进那个流程的 `-rules.ts`。有三条规则各只有一个入口，改界面时用它们，不在调用处另写一遍：
  - 写出几处的名字、数几处、逐处列出，用 `lib/places.ts` 的 `placeNames`、`placeCount`、`eachPlace`；不分技能、只问涉及几个地方用 `scopeCount`。同一层级目录列表相同的几个 Agent 在里面合成一处，一个技能按实际的文件夹分开。
  - 一个技能在来源那边的情况（有新版本、可能改名、来源里已删除、目录里改过，是否计入角标），读 `lib/source-state.ts` 的 `sourceState`；一组技能里各有几个，读 `sourceChanges`。技能库的检查结论（`last_update_check`）只在这个文件里读。
  - 列表一行的状态写哪几条，在 `lib/row-state.ts` 里改，它给出的几条已按画出来的先后排好，行组件只接上点击和菜单。

## 运行端到端验证

端到端验证（e2e）由 `cmd/desktop/e2e/run.sh` 完成。它按构建输入的指纹构建或复用 Wails 的 server 模式二进制：同一套前端与绑定，以 HTTP 服务运行，不开窗口。然后它在临时 `HOME` 里放好测试数据，用本机的 Google Chrome 按界面操作走一遍，并核对磁盘上已安装的技能文件夹。完整的步骤列表见 `cmd/desktop/e2e/e2e.mjs` 里的各个 `step(...)`。

### 前置条件

- [运行前端检查](#运行前端检查)的前置条件
- Go
- Google Chrome
- `python3`、`zip`、`lsof`、`git`：`run.sh` 用它们起本地 HTTP 服务、打 zip、确认服务是自己起的、建 Git 仓库

### 步骤

1. 在 `cmd/desktop/e2e/` 下运行全部离线步骤：

   ```sh
   pnpm test
   ```

   首次运行时，脚本构建前端和 server 模式二进制。后续运行会核对 Go、前端、绑定、依赖文件与工具链的指纹；输入相同时复用 `cmd/desktop/.dev/e2e-build/` 里的二进制。每次运行都重新准备测试数据和数据库。

   每步输出 `PASS`、`FAIL` 或 `SKIP`，并记录耗时。最后输出通过、失败和跳过数，以及诊断目录。退出码为 0 且没有失败时，验证通过。

   不同工作区里的几个终端或 agent 可以同时运行 `pnpm test`，不用设环境变量。同一个工作区里一次只跑一个，因为两次构建会同时写 `frontend/dist`。

   日志里「页面错误 / 失败请求」下列出的 422 请求，多数来自故意触发错误的步骤。只有某一步 `FAIL` 时才需要看。

2. 如果有步骤失败，查看最后一行列出的诊断目录。

   `results.json` 包含步骤耗时、完整错误和页面错误。失败时还会保存截图、`trace.zip`，以及 server、zip 和 hosts 服务的日志。可以用 Playwright Trace Viewer 打开 `trace.zip`，检查浏览器操作和请求。

3. 可选：查看当前模式下可运行的场景组和步骤：

   ```sh
   pnpm test --list
   ```

   列表命令不构建、不启动服务。要单独验证设置，可以按组运行：

   ```sh
   pnpm test --group settings
   ```

   要验证某个步骤，可以按步骤名过滤：

   ```sh
   pnpm test '版本历史：两个版本'
   ```

   两种方式都会自动运行所需的前置步骤。没有匹配项时，在构建前报错退出。前置步骤失败时，依赖它的步骤标为 `SKIP`；其他场景组继续运行。

4. 可选：连同要联网的步骤（技能市场、GitHub 入库）一起跑：

   ```sh
   E2E_NETWORK=1 pnpm test
   ```

   要用 GitHub 令牌时再设 `E2E_GITHUB_TOKEN`。测试脚本在设置页里把它填进去；应用本身不读环境变量。

构建结果需要重新生成时，可以强制构建：

```sh
E2E_REBUILD=1 pnpm test
```

默认每步最多 120 s，浏览器测试阶段最多 10 min。超过任一上限时，停止测试并保存诊断文件。可以用 `E2E_STEP_TIMEOUT_MS` 和 `E2E_TIMEOUT_MS` 调整毫秒数。

只改运行器时，在 `cmd/desktop/e2e/` 下检查参数解析、前置依赖与超时：

```sh
pnpm test:runner
```

### e2e 怎样隔离环境

- **界面语言**：步骤按中文界面写，`run.sh` 给 server 设 `LC_ALL=zh_CN.UTF-8`，界面不随运行机器的系统语言变化。
- **设置**：脚本显式设置临时 `MECHBOX_LIBRARY`，覆盖终端中同名的变量，并把 XDG 目录指到临时 `HOME`。操作前核对 app 展示的数据库路径和数据库的真实路径。设置直接读该库的 `config` 表核对。
- **初始状态**：过滤掉「第一次打开」步骤时，运行器跳过入库并清理该步骤专用的素材。后续场景从空库开始，避免预置的未纳管技能影响计数。
- **端口**：`run.sh` 每次向系统要三个空闲端口，分别给 server、zip 服务和 hosts 服务，都只绑 `127.0.0.1`。要固定端口时设 `E2E_PORT`，`run.sh` 用它和后面两个端口；其中有端口被占用时，`run.sh` 报错退出。某个服务没起来时，`run.sh` 打出它的日志并退出，不会去测别人的服务。
- **诊断文件**：每次放进一个新目录，名字是 `/tmp/mechbox-e2e-shots.` 加 6 位随机字符，跑完不删。要固定目录时设 `E2E_SHOTS`。临时数据库和技能文件夹在退出时删除。
- **网络**：离线运行时，`run.sh` 用 `E2E_HOSTS` 把 skills.sh 和假的 well-known 站点 `skills.e2e.test` 的请求转到本地 HTTP 服务，不访问真实的 skills.sh。名字以 `[离线]` 开头的步骤只在离线时运行。
- **server 模式的差异**：「在 Finder 中显示」什么都不做，e2e 只核对前端传过去的路径。卸载 Mechbox 时不清 `~/Library`、不动可执行文件，文件夹直接删除。

### e2e 覆盖不到的部分

server 模式没有原生窗口，下面这些只能[在 app 里验证](#在-app-里验证界面)：

- 系统目录选择框
- 窗口毛玻璃
- 单实例
- Dock 角标
- 关闭窗口后留在菜单栏

## 写端到端验证的步骤

e2e 的每一步是 `cmd/desktop/e2e/e2e.mjs` 里的一次 `await step("步骤名", async () => { ... })`。步骤通过 `group("组名", ["前置组"])` 声明所属场景组和前置组。同组步骤按文件顺序执行，后一步依赖前一步；跨组依赖必须显式声明。每次命令使用全新的临时 `HOME`，本次选中的步骤共用一个浏览器页面和数据库。新增步骤必须放在它依赖的状态之后。

- **步骤名**：按中文界面写，写出这一步验证的行为。以 `[网络]` 开头的步骤只在 `E2E_NETWORK=1` 时运行；以 `[离线]` 开头的只在离线时运行。
- **找界面元素**：通用控件用 `data-slot` 或角色，应用自己的结构用类名，规则见 `cmd/desktop/README.md` 的「界面样式」一节。`modal()`、`card(name)`、`drawer()`、`toast(...)` 已经封装了最常用的几种。
- **核对结果**：除了界面，还要核对磁盘上的技能文件夹（读临时 `HOME` 里的文件），设置则直接读数据库的 `config` 表。
- **等待结果**：等具体的行、状态或内容出现。通用的 `settle()` 等绑定调用与界面更新完成，再展开折叠项；竞态场景用 `holdCall()` 拦住并主动释放响应。固定延时只保留在防抖、指针轨迹和刻意延迟保存的测试中。
- **失败时**：运行器记录完整错误、截图并重新载入主界面，跳过依赖步骤。重新载入不会恢复数据库和文件；跨组用到的状态必须列入前置依赖。步骤超时后整次运行停止。

## 改端到端验证的测试数据

e2e 的测试数据在 `cmd/desktop/testdata/e2e/`，`run.sh` 每次把它复制到临时目录：

| 目录 | 内容 |
| --- | --- |
| `home/` | 复制成临时 `HOME`：`code/my-skills/` 下三个本地技能（alpha 带可执行脚本），以及第一次打开时各 Agent 全局目录里早就有的、不是库装的技能 |
| `zips/` | 打成 zip 供 URL 入库（delta、pair、trio），`site/` 是 well-known 站点 |
| `git/` | 每个子目录是一次提交新增的文件：`v1.0`（打 tag）、`main`、`release-v2`（release/v2 分支） |
| `hosts/` | 离线时代替 skills.sh 的搜索结果和 well-known 索引 |

Git 不保存的部分由 `run.sh` 现场补上：空目录、zip 文件、Git 仓库、指向临时目录的 `.gitconfig`、文件修改时间。

`e2e.mjs` 的断言依赖这些技能的名字和内容。改 `testdata/e2e/` 时，必须同时改 `e2e.mjs` 里用到它们的步骤，再跑一遍完整的 e2e。

## 在 app 里验证界面

开发数据是一套现成的技能库和临时 `HOME`，用来在 `wails3 dev` 里看界面、验证改动，不用每次自己造技能、入库、装出去。生成开发数据不联网，约 5 s。

### 前置条件

- [运行前端检查](#运行前端检查)的前置条件
- `wails3`，版本和安装方法见 `cmd/desktop/README.md` 的「准备」一节
- macOS 或 Linux。Windows 上技能库按 `USERPROFILE` 取主目录，换 `HOME` 隔离不了，`dev:seed` 和 `dev:seeded` 都拒绝运行。

### 步骤

1. 在 `cmd/desktop/` 下生成开发数据：

   ```sh
   wails3 task dev:seed
   ```

   命令只清空并重建 `.dev/seed/`，不动 `dev:test-db` 用的 `.dev/library.db`。生成中途失败时，命令删掉 `.dev/seed/` 并报错，不会留下只生成了一半的数据。

2. 用开发数据以开发模式启动 app：

   ```sh
   wails3 task dev:seeded
   ```

   窗口打开后，左栏「技能库」有 25 个技能，「更新」有 4 个要处理的更新。

   Vite 的端口每次启动时自动选一个空闲的，别的工作区开着 `wails3 dev` 也不冲突。要固定端口时设 `WAILS_VITE_PORT`，如 `WAILS_VITE_PORT=9345 wails3 task dev:seeded`。

3. 核对窗口用的是开发数据：左栏底部的数据库位置必须是 `…/.dev/seed/library.db`；在右栏选中 **Claude Code**，列表顶部写着 5 个已安装、3 个不在技能库里。

   **核对不通过时，先退出这个窗口，不要安装或卸载任何技能。** 这个窗口读写的可能是你真实的 Agent 目录或数据库。常见的原因有三个：

   - 启动的不是 `dev:seeded`，如 `wails3 dev` 或 `dev:test-db`。它们打开真实技能库或 `.dev/library.db`，`HOME` 也是真实的。
   - 你看的是另一个窗口。装好的 Mechbox 和别的工作区的开发版窗口在 Dock 里也都叫 Mechbox。
   - 数据库位置对，数字对不上：开发数据是旧版 `devseed` 生成的。`dev:seeded` 只看数据库在不在，不看它是哪一版生成的。

   退出后，在本工作区的 `cmd/desktop/` 下重新运行第 2 步；是开发数据旧了的，先运行第 1 步再运行第 2 步。

   同一个工作区里已经开着 `dev:seeded` 时，再运行一次只会把已有的窗口带到前台，新的 `dev:seeded` 随之结束。

4. 在 app 里操作，验证你的改动。

5. 可选：要把数据恢复到初始状态时，先退出 app，再运行第 1 步。第 1 步会删掉 app 正开着的数据库。

`dev:seeded` 把 `HOME` 换成 `.dev/seed/home`，所以安装不会写进真实的 Agent 目录。代价是 `gh` 的登录和 `~/.ssh` 在这里用不了。要调试真实的 GitHub 来源，改用 `cmd/desktop/README.md` 里的 `dev:test-db`。

### 在 macOS 或 Linux 上模拟 WSL 发行版

桌面端非生产构建（`!production`，含 `wails3 dev` 与 `dev:seeded`）支持在 macOS 和 Linux 上用 `MECHBOX_WSL` 注入模拟的 WSL 发行版，不改代码即可走通真实的后端与前端 WSL 流程；生产构建（`-tags production`）与 Windows 上不读取这个变量。

取值是以逗号分隔的发行版项：

| 写法 | 含义 |
| --- | --- |
| `<发行版>` | 可用发行版（本机 `sh` 充当发行版），独立主目录落在数据库同级目录下的 `wsl/<发行版>`（`dev:seeded` 下即 `.dev/seed/wsl/<发行版>`，`wails3 task dev:seed` 重建时一并清空，不碰真实 `HOME` 与 `.dev/seed/home`） |
| `<发行版>=<目录>` | 可用发行版，指定它的主目录（相对路径按当前目录展开） |
| `<发行版>=-` | 发行版出现在 `ListWSLDistros` 列表里，但打开时返回不可用（`FailedPrecondition`） |

常用示例（在 `cmd/desktop/` 下运行）：

1. 同时验证发行版下拉列表、切换全局目录确认框、在发行版里读写技能目录，以及切到不可用发行版时的报错提示：

   ```sh
   MECHBOX_WSL=Ubuntu,Debian=- wails3 task dev:seeded
   ```

2. 验证启动时已选的 WSL 发行版打不开、回退到本机全局目录的启动弹窗与设置页提示：先用上面的命令在「设置 → 通用 → 全局目录」切到 `WSL · Ubuntu` 并退出，再把 `Ubuntu` 标成不可用重新启动：

   ```sh
   MECHBOX_WSL=Ubuntu=- wails3 task dev:seeded
   ```

### 几个工作区同时开窗口

几个 git 工作区（或几个 agent）可以同时各开一个开发版窗口，前提是每个工作区都按上面的步骤，用自己的开发数据启动：

1. 在每个工作区的 `cmd/desktop/` 下各运行一次 `wails3 task dev:seed`。开发数据生成在这个工作区自己的 `.dev/seed/` 下。
2. 在每个工作区各运行 `wails3 task dev:seeded`。

这样启动的窗口互不干扰：

- **单实例按数据库区分**：打开不同数据库的进程各开各的窗口；打开同一个数据库的第二个进程把已有窗口带到前台后退出，路径经过符号链接换了写法、在不区分大小写的卷上换了大小写，以及数据库所在的目录还没建出来时也一样。`dev:seeded` 打开的是本工作区的 `.dev/seed/library.db`，所以各工作区的窗口能同时开着，也不会被装好的 Mechbox 带到前台。
- **端口**：每次启动时自动选空闲的 Vite 端口。
- **数据**：`HOME` 是本工作区的 `.dev/seed/home`，安装、卸载只改本工作区的开发数据。

几个窗口在 Dock 里都叫 Mechbox。分辨某个窗口属于哪个工作区，看左栏底部的数据库位置。

下面两种启动方式不能在几个工作区同时用：

| 启动方式 | 同时开时会怎样 |
| --- | --- |
| `wails3 dev`、`wails3 task dev` | 都打开真实技能库，和装好的 Mechbox 共用一个实例：后启动的进程把已有窗口带到前台后退出，你看到的是别的工作区的窗口 |
| `wails3 task dev:test-db` | 每个工作区有自己的 `.dev/library.db`，窗口能同时开着；但 Agent 目录都按真实 `HOME` 算，几个窗口往同一批真实的 Agent 目录里安装、卸载，互相覆盖 |

不同工作区的 e2e 可以直接同时跑，不用换端口和截图目录，见[运行端到端验证](#运行端到端验证)。

### 开发数据里有什么

技能来自 skills.sh 上的 anthropics/skills、openai/skills 和 obra/superpowers，是提交在 `cmd/desktop/testdata/dev/git/` 里的快照。`devseed` 把同一个仓库的几个快照依次提交成本地 Git 仓库。临时 `HOME` 的 `.gitconfig` 让 `https://git.dev.test/<owner>/skills.git` 指向这些仓库。`devseed` 先按旧快照入库，再提交新快照、检查更新，用两段真实的提交历史造出下面的状态（superpowers 另在快照之上补了一次只改 brainstorming 的提交）：

| 方面 | 内容 |
| --- | --- |
| 集合 `git.dev.test/anthropics/skills` | frontend-design 有新版本，新版本里多了 Claude Code 不用确认就能用的工具，更新计划的风险里有这一条；claude-academy-guide 可能改名为 academy-guide；来源里的新技能 discernment-nudge |
| 集合 `git.dev.test/openai/skills` | 更新过一次，有历史可以回滚；openai-docs 有新版本并改动脚本，它在 `agents/openai.yaml` 里声明了 Codex 要接入的 MCP 工具；sora 来源里已删除；doc 来源里已删除，用户选了继续保留，只留淡色标记、不计入更新；新技能 define-goal |
| 集合 `git.dev.test/obra/superpowers` | 全部 15 个技能，技能之间互相提到，用来看关系图：节标题上的「关系图」画出 33 条提到，其中 using-superpowers 提到了 anthropics 集合的 frontend-design(空心虚线圆);diagnosing-superpowers 和 receiving-code-review 没有连线，收在图下方;另有 4 处单个词的技能名(如 doc、brainstorming)要交给 AI 判断，没配 AI 时图上方提示去设置；来源里 brainstorming 又改了一次，这次改动已跳过，集合的历史里有一条跳过记录 |
| 集合 `~/code/my-skills` | 本地目录来源，两个技能；gh-fix-ci 关掉了 Claude Code 的自动调用、写了不用确认就能用的工具（`allowed-tools`），装在 web-app 的 Claude Code 里，作用域页这一行写「只能手动调用」，技能详情里「在 Agent 里怎样用」逐项写出；入库后目录里的 gh-fix-ci 又改过，技能详情里「重新读取」能读出新版本；目录里另有一个 SKILL.md 没有 frontmatter 的文件夹 notes-without-name，入库预览时列在诊断里 |
| 没有来源的技能 | internal-comms，从 Claude Code 全局的未纳管技能入库，之后在 Claude Code 全局里又改过；全局的 npx skills 来源记录里记着它来自 `git.dev.test/anthropics/skills`，技能详情的「来源记录」可以接上这个来源 |
| 备注 | frontend-design 有一条备注 |
| 手填添加的 Agent | Cursor：全局目录 `~/.cursor/skills`，项目里 `.cursor/skills` |
| 组 | 「前端」组安装到 Codex 全局；「文档」没有组安装；「写计划」是 superpowers 的 brainstorming、writing-plans、executing-plans，关系图里提到的组外技能画成空心虚线圆，组安装到 Cursor 全局和 web-app 的 Codex；这两处的 executing-plans、writing-plans 提到的技能在那里找不到，作用域页这两行有提示级的「提到的 N 个找不到」，详情里的「提到关系」写出在哪找不到 |
| 项目 | web-app 是 Git 仓库，里面提交了 `.claude/skills/playwright`，和 Claude Code 全局的 playwright 同名；`.claude/skills/screenshot` 没提交，内容和库里的 screenshot 一样但不是 app 装的；old-project 不在这台机器上 |
| 安装状态 | 当前版本；被手动改过（Claude Code 全局的 playwright、internal-comms）；文件夹不在了（Claude Code 全局的 sora）；项目不在这台机器上 |
| 未纳管技能 | webapp-testing 是 npx skills 的布局：真实文件夹在 Codex 全局，Claude Code 全局里是符号链接；来源记录认出来源 `git.dev.test/anthropics/skills`；Claude Code 全局的 pr-summary 是指向 `~/code/skill-drafts` 的符号链接（指向 Agent 目录以外）；release-notes 在 Claude Code 全局和 Codex 全局各有一份，同名但内容不同，Claude Code 的那份关掉了自动调用 |

开发数据已经标记为打开过 app，启动时不弹第一次打开的确认。三个 `git.dev.test` 集合在界面上显示为「Git 仓库」，不是 GitHub。按 GitHub 来源入库只能跟踪真实的默认分支，造不出要处理的更新。

改了 `devseed/` 或快照以后，以重新生成的结果为准，同时改这张表。

## 更换开发数据的技能快照

只有要换开发数据的素材时才做这一节；平时生成开发数据不联网，也不需要这一步。

### 前置条件

- 能访问 github.com
- `git`

### 步骤

1. 编辑 `cmd/desktop/testdata/dev/pull.sh`，改要导出的仓库、完整提交号和技能目录。
2. 在仓库根目录导出快照：

   ```sh
   cmd/desktop/testdata/dev/pull.sh
   ```

   脚本对每个提交只浅拉取这一个提交，稀疏检出要的几个目录，写到 `testdata/dev/git/<仓库>/<提交号前 7 位>/`。三个仓库共 6 个提交，约 20 s。

3. 如果换了提交或技能，改 `cmd/desktop/devseed/main.go` 里对应的快照名和技能名。
4. 生成开发数据，在 app 里核对：

   ```sh
   wails3 task dev:seed
   ```

5. 改[开发数据里有什么](#开发数据里有什么)这张表。

快照必须带上许可证文件：每个技能自己的，技能没有自己的就带仓库根目录的。anthropics/skills 和 openai/skills 是 Apache 2.0，obra/superpowers 是 MIT，都可以再分发。
