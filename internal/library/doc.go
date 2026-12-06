// Package library 用 SQLite 数据库统一管理 Agent Skills:先对来源做入库预览再入库,然后把 skill 安装到
// 各已添加的 Agent(应用收录的与用户手填添加的)在各作用域读取的 skills 目录。数据库是唯一权威数据源:
// Agent 目录里的技能文件夹都在安装时从库写出;在那里做的修改只有用户用它更新([Library.PlanUpdateFromScope])时才进库,巡检拿它们与库里的版本比对。
//
// 单说"技能"(Skill)指的都是库里的技能;市场搜到的是 SearchSkill,入库预览里的是 Candidate,
// 装出去的是 SkillScope。集合(Collection)与组(Group)只给出技能 ID,技能信息统一从 [Library.ListSkills] 取。
//
// 用 [Open] 打开库,得到 [*Library];用完调用 [Library.Close]。方法可在多个 goroutine 里同时调用。
// 这个 Library 发出的 HTTP 请求、用户主目录与启动 git、gh 用的环境变量默认用这台机器的,
// 要换(测试里接假远端、用临时主目录、给 git 和 gh 换配置)时给 [Open] 传 [Option];WSL 发行版里的命令不受环境变量这一项影响。
// 方法返回的错误用 [ErrorOf] 取出 [*Error],或用 [IsCode] 按错误码判断。
//
// # 用户流程
//
// 下面按用户操作的顺序列出每一步用到的方法和所在文件。
//
// 设置(library.go、sync.go、ai.go、proxy.go):设置都存在数据库的 config 表里,只认这里,不读环境变量。改完下一次请求就用新值。
//   - [Library.GitHubToken]、[Library.SetGitHubToken] 读取与设置访问 GitHub 用的个人访问令牌;随推送、拉回走。没设置时匿名访问。
//   - [Library.SyncSettings]、[Library.SetSyncSettings] 读取与设置同步用的 S3 设置:连接、放备份的文件夹、保留份数与自动推送的间隔。
//     [Library.SyncStatus] 给出这台机器在 S3 上的设备目录与上次推送的时间。
//   - [Library.AISettings]、[Library.SetAISettings] 读取与设置调用 AI 用的接口类型(OpenAI 兼容或 Anthropic)、服务地址、API Key、模型,
//     以及每个请求额外带的请求头与合并进请求体的 JSON(设置思考深度这类参数);随推送、拉回走。
//     [Library.TestAISettings] 用设置页上的一组设置发一条很短的消息,看能不能用。
//   - [Library.ProxySettings]、[Library.SetProxySettings]、[Library.SystemProxy] 读取与设置联网用的网络代理(跟随系统代理、手动填写 HTTP / SOCKS5 地址、
//     不用代理),以及读取这台机器当前启用的静态系统代理供展示;覆盖全部 HTTP 请求与启动的 git、gh 命令,[ProxyFunc] 供应用自己的请求(如检查新版本)共用。
//   - [Library.GitHubMirror]、[Library.SetGitHubMirror] 读取与设置 GitHub 镜像加速:打开后 GitHub 来源与直接下载的 GitHub 链接里
//     不带令牌的请求和 HTTPS 地址的 git 命令先经 gh-proxy,不可用时改直连;[GitHubMirrorTransport] 供应用自己的请求共用这个开关。
//   - [Library.ListWSLDistros]、[Library.WSLDistro]、[Library.SetWSLDistro]:Windows 上把各 Agent 的全局目录换到某个 WSL 发行版的主目录下,
//     或换回 Windows 本机;换了以后只认新目录。[Open] 不自动换过去,调用方启动时取出存着的选择再设置。
//   - [Library.AppSettings]、[Library.SetAppSettings] 读写应用自己的设置(如桌面端的自动检查、界面语言),库只存取、不解释;随推送、拉回走。
//     同步设置、同步状态、网络代理、GitHub 镜像加速与 WSL 发行版只属于这台机器:推送出去的库里不带,拉回时保留本机的。
//
// 搜索与入库(fetch.go):
//   - [Library.SearchSkills] 搜索 skills.sh,结果里带可直接用于入库预览的请求(GitHub 仓库与 well-known 站点的技能)。
//   - [Library.PreviewFetch] 对用户粘贴的一个输入做入库预览:由技能库识别是本地目录、GitHub 仓库、其他 Git 仓库(GitLab、
//     GitHub Enterprise 等)、直接下载的 SKILL.md 或压缩包,还是带 well-known 索引的站点,结果里给出识别出的来源类型、展示名称与分支,
//     列出候选;对库里已有的集合再预览一次,看作者又发布了哪些技能。识别只在这里做一次,之后检查更新、更新都按入库时识别出的类型读取。
//     没写协议、以域名开头的输入(github.com/owner/repo)先补上 https:// 再识别。
//   - [Library.ListSourceRefs] 在入库预览之前列出 Git 类来源的全部分支和 tag、默认分支,以及输入本身带的分支:界面先给出分支下拉,
//     用户选好再把分支作为 PreviewFetchRequest.Ref 做入库预览,不必先按默认分支扫描一遍。只连一次来源,不克隆、不读技能文件。
//   - [Library.GetCandidateAudit] 查看候选在 skills.sh 上的审计,可选。
//   - [Library.Fetch] 把选中的候选入库。
//
// 查看库里的技能(skills.go、collections.go、versions.go、translate.go):
//   - [Library.ListSkills] 列出技能;[Library.ListCollections] 列出集合:每个来源一个,带集合里的技能 ID。
//     [Library.ReorderCollections] 调整集合的先后,ListCollections 按它列出;先后存在数据库里,随推送、拉回走。
//   - [Library.GetSkill] 读取一个技能;[Library.GetSkillAudit] 查看它在 skills.sh 上的审计,可选。
//   - [Library.SetSkillNote] 给技能写备注,只供展示,不写进技能文件。
//   - [Library.TranslateDescription] 用 AI 设置把描述翻译成界面语言(每次都重新翻译),[Library.TranslateDescriptions] 自动翻译
//     还没有译文的;译文存进数据库,按语言放在 [Skill].DescriptionTranslations 上,技能更新后描述变了就不再给出旧译文。
//     [Library.TranslateVersionFile] 把某个版本里的一个 Markdown 或纯文本文件翻译成界面语言(每次都重新翻译,代码文件不翻译);译文按文件内容存,
//     [Library.GetVersionFile] 读出的 File.Translations 按语言给出,技能更新后没改的文件、内容相同的文件都直接用它。
//   - [Library.ListVersions]、[Library.GetVersion] 列出和读取版本;[Library.ListVersionFiles]、[Library.GetVersionFile] 按版本 ID
//     列出和读取文件(当前版本传 Skill.VersionID,历史版本传 SkillVersion.ID);[Library.DiffVersions] 比较两个版本。
//   - [Library.RemoveSkill] 从库中移除技能,默认连同各作用域里已安装的文件夹;[Library.RemoveSkills] 一次移除勾选的几个。
//     只撤掉一个作用域用 [Library.Uninstall]。
//   - 技能对 Claude Code、Codex 声明的设置(agent_settings.go):[Skill]、未纳管技能([UnmanagedSkill])与入库预览的候选([Candidate])
//     都带 [AgentSettings],从 SKILL.md 的 frontmatter 与 agents/openai.yaml 现读现解析,不存进数据库,只给界面看,不改变任何行为。
//     更新计划的风险里另有它们放宽了的几种(新增不用确认就能用的工具、hooks、要接入的工具)。
//
// 关系图(mentions.go):[Library.ListMentions] 给出一个集合或组里的技能提到了库里哪些技能,每条带提到对方的那几行原文。
// 现场读当前版本的 Markdown 文件按规则判断,不联网,技能更新、入库、移除后再调用就跟着变。
// 单个词的技能名(如 review)没用点名写法时规则分不清,算作要交给 AI 判断的一处(一个技能里的一个名字),
// 结果里给出还没判断的几处;[Library.JudgeMentions] 用 AI 设置判断这组技能里还没判断的,每个技能一个请求,
// 结论按技能版本存进数据库,之后 ListMentions 直接用:同一个版本只判断一次,技能出了新版本只重判它自己。
//
// 技能之间的提到关系(mentions_skill.go):规则同关系图,范围是整个库,被提到的一方也包括各作用域里的未纳管技能(按文件夹名)。
//   - [Library.GetSkillMentions] 给技能详情:这个技能提到了谁、库里谁提到了它;[Library.JudgeSkillMentions] 判断其中单个词的名字,
//     结论和关系图共用。
//   - [Library.ListMissingMentions] 列出装在各作用域的技能提到了、Agent 在那里却找不到的技能(看磁盘上的技能文件夹,
//     项目作用域连同这个 Agent 的全局目录):作用域页的提醒、装好后的提示用它。
//   - [Library.ListLostMentions] 在卸载、从库里删除之前给出:要删的那几处不在了以后,哪些装着的技能会因此找不到它们提到的技能。
//   - 入库预览的候选上带着 [Candidate].Mentions:它的 SKILL.md 提到了同一份预览里的哪些候选,勾选时提示一起勾上。
//
// 更新(check.go、plan.go、update.go、history.go):
//   - [Library.CheckUpdates] 按集合检查更新,结论写在集合里每个技能的 Skill.LastUpdateCheck 上,技能详情页的「有新版本」读它;
//     只读,可以自动发起。没有按技能、按组检查的入口。侧边栏的更新计数与 Dock 角标都按结论上的 Pending 算;
//     检查同时记下来源里的新技能,列在 [Collection].NewSkills 上。
//   - [Library.PlanUpdate] 对一个集合生成更新计划(只读):每个技能有变化、没变化还是来源里已删除,风险、提交说明与文件差异,
//     以及有变化的技能装出去的各处现在的状态;[Library.GetUpdatePlanFile] 读来源里的新内容。
//   - [Library.SkipUpdate] 在更新计划里跳过几个技能的这次改动,或跳过整个来源版本;[Library.KeepDeletedSkill] 对来源里已删除的技能
//     选继续保留。两者之后都不计入角标。[Library.MarkNotInterested] 对新技能点「不感兴趣」,集合上不再提。
//   - 来源里改名的技能:检查更新与更新计划给出推测的新名字(UpdateCheck.RenamedTo、PlannedSkill.RenamedTo),计入角标;
//     勾上更新即确认,[Library.RejectRename] 回答「不是」。确认后装出去而没跟着重新安装的地方保留旧文件夹名,巡检、重新安装、
//     卸载、回滚都按它找到文件夹([SkillScope].Folder)。
//   - [Library.Update] 按更新计划带上勾选的技能和勾选的地方,一次确认:先换库(全成或全不成),再逐处重新安装;从集合发起勾计划里
//     有变化的全部技能,从技能详情页发起只勾这一个。本地目录来源的「重新读取」也是它。没换上的地方用 [Library.RetryUpdateInstalls] 单独重试。
//   - [Library.PlanUpdateFromScope] 对巡检为用户改过的那一处生成更新计划:用那里的内容更新库里的这个技能,成为新版本;
//     同样交给 [Library.Update] 执行,一次确认把勾选的其他地方一起换成这份修改,同样留记录、能回滚。
//     技能来自本地目录来源时,计划一并给出来源文件夹状态与冲突差异([UpdatePlan].SourceFolder),支持勾选同时写回本地来源文件夹
//     ([UpdateRequest].WriteBackSource),写回失败可用 [Library.RetrySourceWriteBack] 单独重试,回滚时若来源文件夹未被再改也一并退回旧版。
//     之后检查更新与更新计划只看来源从这份修改所基于的来源版本之后有没有改过;改过时更新计划标出 PlannedSkill.Edited,
//     勾上更新会换掉这份修改(能回滚回来),不想要就跳过。
//   - [Library.ListUpdateHistory] 按集合或技能列出历史:每次更新、跳过、回滚各一条;[Library.Rollback] 回滚一次更新,库与那次装过的地方
//     一起换回旧版,回滚掉的改动自动算作跳过。
//
// 分组(groups.go):
//   - [Library.CreateGroup]、[Library.RenameGroup]、[Library.DeleteGroup] 管理分组。
//   - [Library.ListGroups] 列出全部组及成员的技能 ID;[Library.ReorderGroups] 调整组的先后,ListGroups 按它列出。
//   - [Library.AddSkillToGroup]、[Library.RemoveSkillFromGroup] 增删成员,并同步到该组已安装到的 Scope;
//     [Library.RemoveSkillsFromGroup] 一次移出勾选的几个。
//
// 设置 Agent(agents.go):所有 Agent 存在数据库的一张表里,地位相同:应用收录的(按 skills CLI 的目录表)和用户手填添加的,
// 名称、技能目录、检测目录都能改,都能移回候选池。应用打开数据库、拉回别的库时只插入它收录的、表里还没有的 Agent,从不改写已有的行。
//   - [Library.ListAgents] 列出已添加的 Agent,带是否在这台机器上检测到,以及它读取技能的目录;[Library.ListAgentPool] 列出候选池。
//   - [Library.AddAgentsFromPool] 一次添加几个候选池里的 Agent;[Library.AddAgent] 手填添加一个;[Library.ApplyDetectedAgents]
//     第一次打开时按这台机器上检测到的设定已添加的 Agent(新数据库先添加 Claude Code 和 Codex,不经桌面端时库照样能用)。
//   - [Library.EditAgent] 改名称、技能目录列表与检测目录;实际目录不在新列表里的安装选择是否迁移到新的第 1 个目录。
//     [Library.DeleteAgent] 把 Agent 移回候选池,选择是否一并删除文件夹,组安装转给目录列表完全相同的另一个已添加 Agent。
//     改目录或移除都不动其他已添加 Agent 还在读的文件夹:迁移时复制过去,移除时即使选了一并删除也保留,安装记录转给还在读的 Agent。
//   - 恢复默认(agents_reset.go):[Library.ListAgentDefaults] 列出这一版应用内置的收录 Agent 默认设置(编辑时给目录输入列候选);
//     [Library.PlanResetAgents] 再 [Library.ResetAgents]:先看会改什么,再移除用户手填添加的 Agent(当一批一次提交)、
//     把收录的 Agent 换回内置值,去掉的目录里的安装迁移到内置的第 1 个目录。
//   - 一个层级可以有几个技能目录:新装的技能装进第 1 个,其余目录里已有的技能原地入库,记下它在哪个目录([SkillScope].Directory)。
//     一处安装是「全局或哪个项目 + 技能目录 + 文件夹」,已添加的 Agent 里目录列表有这个目录的都读得到它;一个 Agent 在一个作用域里
//     对一个技能只认一处(见 [SkillScope])。认同一处的几个 Agent 共用这个文件夹:装到其中一个,其余也算已装([SkillScope].SharedOnly);
//     从其中一个卸载,没有组安装留着时文件夹随之删除,它们都不再算已装。列表与巡检里每个共用的 Agent 各列一处,
//     [SkillScope].SharedWith 给出共用的 Agent,卸载前界面据此提示。
//
// 选择安装位置(projects.go):
//   - [Library.ListAgents]、[Library.ListRegisteredProjects] 列出可选的 Agent 与项目;界面上的
//     「Claude Code · 全局」「Codex · 某项目」由这两张表拼出,任何地方出现的 Scope 都按代码和项目 ID 从中查名字。
//   - [Library.RegisterProject]、[Library.RelocateProject]、[Library.UnregisterProject] 登记项目、改项目位置与注销项目。
//   - [Library.ScopeDirectory] 查某个作用域的目录。
//
// 安装(install.go):
//   - [Library.PlanInstall] 再 [Library.Install]:先看会装到哪个文件夹、那里现在是什么情况,再直接安装;
//     目标处有不是从库里装的同名文件夹时,用户同意后才覆盖。[Library.Uninstall] 撤销,[Library.UninstallSkills] 一次撤销勾选的几处。
//   - [Library.PlanGroupInstall] 再 [Library.InstallGroup]:组安装;[Library.UninstallGroup] 撤销,界面上合成一处的几个 Agent
//     各有这个组的组安装时用 [Library.UninstallGroupFrom] 一次撤销(全成或全不成)。
//   - [Library.ListSkillScopes]、[Library.ListGroupInstalls] 列出安装记录。看一个技能装在哪些地方,用
//     [Library.ListSkillScopes] 或 [Library.InspectSkillScopes] 按技能筛选。
//   - 会删技能文件夹的操作(卸载、组卸载、移除技能、移出组或删除组时一并卸载、注销项目、移除 Agent、恢复默认时移除手填的 Agent)的确认框,
//     按界面上已有的巡检结果说明哪几处用户改过、修改会丢掉,不必先现查磁盘;这几处放进选项的 DiscardEdits。
//     库在动磁盘之前只读这次要删的文件夹:确认之后才被改过的,整次返回 Conflict(Details.Paths),一个都不删,
//     界面再问一次用户,同意后把它们加进 DiscardEdits 重新调用。随文件夹一并删掉的旧链接同样按确认框列出的(DeleteLinks)核对:
//     确认之后才出现的旧链接返回 Conflict(Details.Links),同意后加进 DeleteLinks 重新调用。
//
// 安装与安装计划方法都只接受 Scope 身份:新装的技能装进 [Library.ScopeDirectory] 给出的第 1 个技能目录,记录按身份落库;
// 已经装着的按记录的实际目录找文件夹。未知 Agent、候选池里的 Agent 或未登记项目返回 NotFound。
// Agent 的目录列表改了之后只认新列表,去掉的目录里的文件夹不管(编辑时可以选择迁移)。
//
// 看作用域里的未纳管技能与入库(unmanaged.go、fetch_unmanaged.go):
//   - [Library.ListUnmanagedSkills] 列出各作用域的全部技能目录里不是库装的技能文件夹(命令行工具装的、手动拷的、自己写的、
//     提交在项目仓库里的),带上所在的技能目录([UnmanagedSkill].Directory),和 [Library.ListSkillScopes] 放在一起,
//     就是 Agent 在这个作用域能看到的技能。只列出,不改、不删。同一个作用域里经符号链接指到另一个目录里同一个文件夹的只算一处;
//     这个作用域已经在一个目录里认得某个技能时,另一个目录里和它的当前版本一致的那一份不列出。
//     npx skills 的来源记录里记了来源的,带出认出的来源([UnmanagedSkill].SourceInput),入库确认里预填。
//     同时按内容认出它是库里哪个技能的哪一版([UnmanagedSkill].SkillID),或是库里哪个技能在来源里现在的那一版
//     ([UnmanagedSkill].SourceLatestOf,在库外更新过,用更新换上);同一个技能就是一个技能,不因为放在别处、用别的链接找到而多出一个。
//     认出是库里某一版的,列出时就自动纳入:记为这个技能装在这里,磁盘上什么都不改,不用入库;提交在项目仓库里、记在 skills-lock.json 里、
//     指向 Agent 目录以外的符号链接不自动纳入,照旧列在库里那个技能下面等用户入库。
//     所以它不是只读的,和 [Library.PlanFetchUnmanaged] 一样取独占;应用要先调用它,再读安装记录与巡检。
//     认来源的优先级:库里内容完全一样的技能,其次来源记录,最后 skills.sh 比对上的来源。
//   - [Library.FindUnmanagedSources] 给来源记录认不出来源、也不是库里技能的去 skills.sh 按名字搜,内容大部分相同的当作认出的来源,
//     几个都比对上时库里已经在跟的来源优先;和来源记录认出的一样预填、整批确认按它分组。它要联网,列出与整批计划都不等它:
//     界面列出之后在后台调用,结果到了再补上。
//   - [Library.FetchUnmanaged] 把其中一个入库:磁盘上什么都不改,读出的内容成为库里的版本,记为装在这个作用域;
//     和库里某个版本完全一致时不论带不带来源都只给那个技能补记安装;不带来源、又对不上时是没有来源的技能,不在集合里、不检查更新,
//     之后用 [Library.PlanUpdateFromScope] 拿目录里的修改更新。别的作用域里和它是同一个文件夹的(经符号链接)一并记为安装。带来源时进这个来源的集合,照常检查更新、更新、回滚:
//     和来源里的一样就是来源里的那一版;不一样时版本就是磁盘上的内容、来源版本未知,第一次检查更新就报有新版本,
//     能用来源记录里的哈希确认是当初装的原样时是作者的旧版;来源记录里的哈希对不上磁盘、却等于来源现在的那份时,
//     装的就是来源现在这一版,入库成基于它的修改(和用目录里的修改更新之后一样,作者再改才报有新版本);
//     其余标为 [SkillVersion].MaybeEdited,更新计划提示会换掉修改。
//   - [Library.PlanFetchUnmanaged] 是第一次打开 app(各 Agent 的全局)、登记一个项目之后(这个项目)一次确认全部入库前的确认:
//     先同样自动纳入,和库里某一版一致的不在计划里;内容一致的几处合成一条,同名不同内容的标为冲突、默认只勾最近修改的那份,在项目仓库里、记在 skills-lock.json 里
//     或是指向 Agent 目录以外的符号链接([UnmanagedSkill].LinkOutside)、或是库里技能在来源里的新版([UnmanagedSkill].SourceLatestOf)的默认不勾。
//     不记哪些作用域看过,每次都是现查。
//   - [Library.FetchUnmanagedSkills] 按确认的勾选整批入库,每个技能的规则和 FetchUnmanaged 相同;同一个来源只读一次,
//     一个技能失败不影响其余的,结果逐条返回。
//   - 给没有来源的技能查找并接上来源(attach_source.go):[Library.FindSkillSources] 在 skills.sh 上为没有来源的技能搜索候选来源并比对内容相似度,
//     返回全部同名候选(不静默吞错,供随时重搜与兜底)。不论来自这里的候选、来源记录([SkillScopeInspection].SourceInput / [UnmanagedSkill].SourceInput),
//     还是用户手填的地址,[Library.AttachSource] 都能把这个来源接上:技能进这个来源的集合,
//     之后照常检查更新、更新、回滚,版本历史、各处安装与组都不变,不改磁盘。当前版本和来源里的一样就是来源里的那一版;
//     不一样时,能用来源记录的哈希确认是原样的是作者的旧版,用目录里的修改更新进来的照旧算修改,其余标为 [SkillVersion].MaybeEdited。
//   - [Library.ListSameNameSkills] 列出同名的不同技能文件夹,不论是不是库装的,两处都要标出来:同一个 Agent 的全局和某个已登记项目里同名的,
//     后果按 [Agent].SameName(Claude Code 里全局的那个生效,Codex 里两份都会出现,没有已知规则的 Agent 只标出同名);
//     同一个作用域两个技能目录里同名的,只标出同名。两处认作同一个技能(同一技能的安装记录,或未纳管文件夹与库里这个技能当前版本内容完全一致)的不算同名冲突。
//
// 巡检与重新安装(reinstall.go):
//   - [Library.InspectSkillScopes] 看每一处安装现在的状态:是当前版本、落后、用户改过、文件夹不在了,还是项目不在这台机器上。
//     改过的那一处和来源里现在的那一版一样时([SkillScopeInspection].SourceLatest),是在库外更新到了作者的新版,用更新换上。
//   - [Library.Reinstall] 把用户选中的几处换成技能的当前版本;改过的那一处要单独同意覆盖,文件夹不在了的那一处
//     (可能是用户有意删掉的)要单独同意装回去;不想要了就用 [Library.Uninstall] 卸载。
//     想留下改过的那一处的修改,用 [Library.PlanUpdateFromScope] 再 [Library.Update]。
//   - 技能文件夹是符号链接的那一处(如 npx skills 的布局),入库、巡检、列出都不动它,读它指向的内容;库第一次写这一处时
//     (更新、重新安装、回滚、Agent 改目录迁移)写成独立的文件夹,不写进链接指向的地方。库要覆盖或删除一处,
//     而别的安装处的链接(包括经过几级链接)指着它、这次又没一起写或一起删时(没勾的地方、卸载、移除技能、组卸载、
//     Agent 改目录或移除),先给那几处换上独立的一份,保持它们读到的内容。巡检里的
//     [SkillScopeInspection].LinkTarget、LinkedBy 给出这两种情况,确认前界面据此说明。
//
// 同步(sync.go):S3 上每台机器一个设备目录,每次推送在里面新建一份备份:<文件夹>/<设备目录>/library-<推送时间>.db。
//   - [Library.SyncPush] 推送:不覆盖已有的备份,库没变时不新建,推完删掉这台机器超出保留份数的最旧备份。
//     手动推送与应用按 [SyncSettings].AutoPush 的间隔自动推送都调它;库只存间隔,定时由应用做。
//   - [Library.ListSyncBackups] 列出所有设备的备份,再 [Library.PlanSyncPull] 看选中的那份里有什么、能不能拉回,
//     [Library.SyncPull] 用它替换本机的库。拉回从不自动进行。
//     拉回不动 Agent 目录;之后用 [Library.RelocateProject] 把不在这台机器上的项目指到本机位置,
//     用 [Library.InspectSkillScopes] 与 [Library.Reinstall] 把各处安装对上。
//
// # 实现
//
// 一个 Agent 在一个作用域里认哪一处安装的规则在 store.Recognize:自己有记录的认记录,没有的按目录顺序认第一个有记录的目录;
// 记录的 directory 为空时是它这一层级的第 1 个目录。用到这条规则的有两处:store 的 PlaceSkillScopes 按它查单个 Agent 的那一处,
// place.go 的 installedAt 据此给出这一处的实际目录与文件夹;install.go 的 listSkillScopes 对全库算出每个已添加 Agent 认的那一处。按 Agent 找文件夹的流程
// (卸载、重新安装、更新、回滚、巡检、移除技能、改目录)都经这两处,不用作用域的第 1 个目录拼路径。删掉一处文件夹时连同 place.go 的
// staleLinksOf 找出的旧链接(认这一处的 Agent 在别的技能目录里指向它、又没有记录的同名符号链接)。这些候选由 place.go 的
// foldersElsewhere 列出;巡检用同一批候选,在读各处文件夹的那一次批量读取里一起读,给出旧链接,
// 以及和库里这个技能某一版一致的拷贝([SkillScopeInspection].Copies):删掉这一处后 Agent 照样读得到它们。
//
// 改动数据库又改动 Agent 目录的操作(安装、卸载、更新、回滚、重新安装等)都经 place.go 的 applyChange 一次提交:
// 先把要写的文件夹暂存好,再开事务写记录,把文件夹移到位,提交事务,最后清理备份;任何一步失败都倒序撤销,
// 数据库与磁盘不会只改一边。
//
// 方法之间用一把读写锁排开(library.go 的 sharedOperation / exclusiveOperation)。三种操作取独占:改 Agent 目录的;
// 先读数据库或磁盘、再按读到的情况写,而读不在写的那个事务里的(安装前查占用、生成设备目录名);换 Library 自己内存里的状态的
// (主目录、GitHub 令牌、拉回时整库替换)。其余取共享:只读的,以及读和写全在一个事务里的写入(建组、调整先后、存设置、记检查更新的结论),
// 事务之间由 SQLite 排开,不必挡住别的读。要联网的操作联网期间不持锁:读库、联网、写回各取一次,写回时在事务里核对库没被拉回替换、
// 技能没换版本。同一次调用里已经取了锁再取时不重复加锁;已经取了共享再要独占是代码写错了,直接 panic,不会悄悄只拿着共享继续。
//
// 入库预览按固定顺序识别输入(source/catalog 的 Locate):本地路径 → 托管平台的 raw / archive / release 链接 →
// GitHub → GitLab、SSH 与 .git 地址 → 其他 http(s) 链接;其他链接依次试直接下载、well-known 索引与 git ls-remote,
// 按内容判断。识别结果是来源类型与定位信息,定位信息对 Library 不透明,由各来源自己生成和解释。
//
// 入库预览、入库、检查更新与更新都只经各来源打开的 Snapshot 读取,它钉住一份来源内容。
// 来源检查更新只能便宜地证明「没变」(它看的如 Git 的 tree 比库里的文件粗,.DS_Store、__pycache__ 这类不进库的文件变了也算),
// 证明不了「变了」:证明不了时 Library 取文件比较,文件相同就算没变。各来源自己的读取状态随版本存进数据库,Library 只存取不解析。
//
// WSL 发行版里的目录写成 \\wsl.localhost\<发行版>\...,Agent 目录、已登记项目与本地目录来源都可以在那里。
// 这些路径不经 Windows 的文件系统读写(在那里读不出符号链接、设不了可执行权限),而是在那个发行版里执行命令:
// 每个发行版一个常驻的 sh,读技能文件夹时用 tar 一次读完内容、权限与符号链接。Agent 目录按路径选用本机或发行版的实现,
// Library 不区分。巡检、列出未纳管技能、整批入库前的确认这类一次读很多技能文件夹的流程,把要读的文件夹一起交给
// agentdir.ReadFolders / StatFolders,发行版里的按批执行(一批的内容有上限,超过的下一批再读),不逐个文件夹执行命令。
// 几个 Agent 共用目录时,一次调用里同一个技能目录只列一次(先经 agentdir.CanonicalAll 一次规范化一批目录,规范化后相同的算同一个),
// 列目录也一次交给 agentdir.ListAll,发行版里的一条命令列完,不随已添加的 Agent 与项目数逐个往返;不存在的目录列出来是空的,
// 同一个技能文件夹只读一次,结果分给共用它的各个作用域,路径仍按各作用域自己的写法;检测各 Agent 是否装了也一次查完全部检测目录。
// 发行版里规范化目录只用 sh 的内建命令(cd -P),不为每条路径启动进程。判断符号链接是否指向 Agent 目录外面(UnmanagedSkill.LinkOutside)
// 要用全部收录 Agent 在全局与每个已登记项目里的目录,项目多时有几千个:只在有是符号链接的技能文件夹时才判断,一次交给 agentdir.Within。
// 这些按路径分组、批量处理再按原顺序放回的读盘都经 agentdir 的 bySystem,取消时不再往下读。
// 发行版没有响应时,取主目录最多等 30 秒、其他命令最多等 2 分钟,之后按发行版打不开处理。
//
// 判断两份技能内容是不是一样(巡检、回滚、检查更新、认出未纳管技能、整批入库时合并几处)都只比文件路径与内容,不比可执行位,
// 各平台一样:skillfile 的 Sum、SameContentFiles、SameContent 与 reinstall.go 的 diskFiles.same 都不看可执行位。
// 可执行位照样记进库、装出去,更新计划的差异与风险里照样列出可执行位的变化;确认更新时要和计划里看过的文件连可执行位一致
// (plannedState.reviewed),计划之后才改的可执行位不会不经审阅写进库。
// 一个作用域已经在一个技能目录里认得某个技能时,另一个技能目录里和它的当前版本一致的那一份不算:列出未纳管技能与同名技能
// 都经 unmanaged.go 的 currentCopies 判断,作用域页靠两者对得上。哪些已添加的 Agent 读一个目录(改 Agent 目录、安装时提示会读到两份、
// 找别的目录里的旧链接)只看 resolvedScope.readers。
// 两个 Agent 的目录(数据库里存的相对路径)是不是同一个目录都按那一处的根判断(projects.go 的 sameDirectoryIn):全局看主目录,
// 项目看项目根;根所在的卷不区分大小写时只差大小写的算同一个,WSL 发行版里的总是区分。store 里认一处安装、找一处的全部记录时用调用方给的
// store.SameDirectory;改 Agent 目录时哪些安装的目录还在(keptDirectory)也按每一处的根判断,项目层级的组安装要全部已登记项目的根都不区分大小写才算还在。
// 技能身份识别、同内容无来源技能收编与入库守门统一收口在 identity.go(resolveSkillIdentity、matchAdoptableSkill、
// ingestSkill、verifyScopeBind、sameSkillIdentity):未纳管列出、同名检查、来源入库预览、入库与显式归入共用同一套判定。
// Windows 本机的目录(不经 WSL 的那些)读不出可执行位:agentdir 读出的文件夹带 NoModes,里面的文件都按普通文件给出。
// 要把这样的磁盘内容记进库(用目录里的修改更新、连同来源入库)时,可执行位取库里那一版或来源里的(diskFiles.as)。
//
// 启动 git、gh 用的环境变量([WithEnvironment] 与网络代理设置)与 git 的 -c http.proxy 覆盖经 ctx 带到 process.Command:
// 它在真正启动命令或读环境变量时按步骤惰性求值一次,并在其中的 PATH 里找命令;不传 [WithEnvironment] 时在进程环境上叠加代理设置。
// source/catalog 在 Locate、Open、Refs 和它返回的 Snapshot 的每个方法上经 Library 的 withProcess 带上;
// 不经 catalog 启动本地 git 的地方(unmanaged.go 查项目里已提交的文件夹)自己用 process.WithEnv 带上。
// 新加会启动 git、gh 的调用要走这两条路之一,否则会悄悄用进程的环境变量。WSL 发行版里的命令与 wsl.exe 不经这条路。
//
// 数据库、Agent 目录、各来源、skills.sh、S3、AI 服务各是 internal/ 下的一个子包,只返回自己的哨兵错误或错误类型,
// 由 errors.go 的 typedError 统一翻译成公开的 [ErrorCode]。
package library
