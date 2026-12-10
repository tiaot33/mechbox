// 桌面端端到端验证：server 模式 + 本机 Chrome,按界面操作走遍技能库的全部功能，并核对磁盘。
// 由 run.sh 准备环境后调用;单独运行时需给出下面几个环境变量。
import assert from "node:assert";
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { plan, until, deadline } from "./runner.mjs";

const HOME = process.env.E2E_HOME;
const URL = process.env.E2E_URL;
const ZIP_URL = process.env.E2E_ZIP_URL;
const ZIP_DIR = process.env.E2E_ZIP_DIR;
const SHOTS = process.env.E2E_SHOTS;
// shownPath 是界面写出的解析后的真实路径：在主目录下的写成 ~/...。临时 HOME 在 /tmp 下:macOS 上 /tmp 是 /private/tmp 的符号链接，
// 解析后不在 HOME 下，界面写完整路径;Linux 上解析后仍在 HOME 下，写成 ~/...。
const shownPath = (p) => {
  const real = fs.realpathSync(p);
  return real.startsWith(`${HOME}/`) ? `~${real.slice(HOME.length)}` : real;
};
const NETWORK = process.env.E2E_NETWORK === "1";
// GITHUB_TOKEN 是联网步骤开始时填进设置页的 GitHub 令牌;应用只认设置页填的，不读环境变量。
const GITHUB_TOKEN = process.env.E2E_GITHUB_TOKEN ?? "";
const LIBRARY = process.env.E2E_LIBRARY;
const SK = `${HOME}/code/my-skills`;
let browser;
let page;
const problems = [];
const pendingCalls = new Set();
const steps = [];
let currentGroup = "first-open";
let needs = [];
function group(name, prerequisites = []) {
  currentGroup = name;
  needs = prerequisites;
}
function step(name, fn) {
  steps.push({ index: steps.length, name, fn, group: currentGroup, needs });
}
// previewCalls / refsCalls 数前端发出的 PreviewFetch / ListSourceRefs 调用(Wails 按绑定里的 methodID 发 POST)。
const bindings = fs.readFileSync(
  new globalThis.URL("../frontend/bindings/github.com/tiaot33/mechbox/cmd/desktop/libraryservice.ts", import.meta.url),
  "utf8",
);
const methodID = (name) => bindings.match(new RegExp(`function ${name}\\([^]*?ByID\\((\\d+)`))[1];
const previewMethodID = methodID("PreviewFetch");
const refsMethodID = methodID("ListSourceRefs");
const planMethodID = methodID("PlanUpdate");
const appBindings = fs.readFileSync(
  new globalThis.URL("../frontend/bindings/github.com/tiaot33/mechbox/cmd/desktop/appservice.ts", import.meta.url),
  "utf8",
);
const appMethodID = (name) => appBindings.match(new RegExp(`function ${name}\\([^]*?ByID\\((\\d+)`))[1];
let previewCalls = 0;
let refsCalls = 0;
// previewRequests 记下每次 PreviewFetch 的请求参数;refsCallIDs 是 ListSourceRefs 调用的 call-id,cancelled 是前端取消过的 call-id。
const previewRequests = [];
const refsCallIDs = [];
const cancelled = new Set();
const isCall = (r, id) => r.method() === "POST" && r.url().includes("/wails/runtime") && (r.postData() ?? "").includes(`"methodID":${id}`);
const modal = () => page.locator('[data-slot="dialog-content"]').last();
// card 是库里一个技能的那一行(技能库页、更新页、作用域页都一样);settle 会展开每节里折起来的没装的。
const card = (name) => page.locator(".skill-row", { has: page.locator(".skill-name", { hasText: new RegExp(`^${name}$`) }) });
const drawer = () => page.locator('[data-slot="sheet-content"]');
async function toast(text, tone) {
  await page.waitForFunction(
    ([t, tone]) => {
      const el = document.querySelector('[data-slot="toast"][data-state="open"]');
      return el && el.textContent.includes(t) && (!tone || el.dataset.tone === tone);
    },
    [text, tone],
    { timeout: 15000 },
  ).catch(async () => {
    const cur = await page.locator('[data-slot="toast"]').textContent();
    throw new Error(`toast "${text}" 未出现，当前:"${cur}"`);
  });
}
// config 读出数据库 config 表里的设置，按设置项名;设置都存在数据库里。
function config() {
  const db = new DatabaseSync(LIBRARY, { readOnly: true });
  try {
    return Object.fromEntries(db.prepare("SELECT key, value FROM config").all().map((r) => [r.key, r.value]));
  } finally {
    db.close();
  }
}
// appConfig 是 config 里应用自己的设置(app. 开头的项),去掉前缀。
const appConfig = () => Object.fromEntries(Object.entries(config()).flatMap(([k, v]) => (k.startsWith("app.") ? [[k.slice(4), v]] : [])));
// refocus 模拟窗口切回前台:app 这时重读技能库并对照磁盘巡检已安装的技能。
async function refocus() {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}
async function settle() {
  await idle();
  await unfold();
}
async function idle() {
  const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  // 读快照分两批发出(先列未纳管技能，再读其余几项),两批之间有一刻没有调用：隔一帧再看一次，还是空的才算完成。
  do {
    await frame();
    await until(() => pendingCalls.size === 0, "绑定调用完成");
    await frame();
  } while (pendingCalls.size > 0);
  await page.waitForFunction(() => !document.querySelector('.tb-crumb [data-slot="spinner"]'));
  await frame();
}
async function holdCall(id) {
  const reached = Promise.withResolvers();
  reached.promise.catch(() => {});
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let held = false;
  const handler = async (route) => {
    if (held || !isCall(route.request(), id)) return route.continue();
    held = true;
    try {
      const response = await route.fetch();
      reached.resolve(route.request());
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    } catch (e) {
      reached.reject(e);
    } finally {
      finished.resolve();
    }
  };
  await page.route("**/wails/runtime*", handler);
  return {
    requested: () => deadline(() => reached.promise, 15000, "等待被拦截的绑定调用超时"),
    release: async () => {
      release.resolve();
      await deadline(() => finished.promise, 15000, "释放绑定响应超时");
      await idle();
    },
    close: async () => {
      release.resolve();
      await page.unroute("**/wails/runtime*", handler);
    },
  };
}
// unfold 展开技能库页每节里折起来的"没装的"与收起的节(作用域页"来自全局"默认收起)，好按名字找到每一行。
async function unfold() {
  const folded = page.locator('.a-list .not-installed-fold[aria-expanded="false"]:visible, .a-list .sec-toggle[aria-expanded="false"]:visible');
  while (await folded.count()) {
    await folded.first().click();
    await idle();
  }
}
const btn = (scope, name) => scope.getByRole("button", { name, exact: true });
// addAgentByHand 在设置页的 Agent 分区点「添加 Agent」,从候选池切到手填表单。
async function addAgentByHand(agents) {
  await btn(agents, "添加 Agent").click();
  await btn(modal(), "手填添加…").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "手填添加 Agent" }).waitFor();
}
// placeAction 点技能详情安装表里一处的「⋯」,再点菜单里的那一项(重新安装、用这里的修改更新、更新)。
async function placeAction(row, name) {
  await row.locator(".place-actions").click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}
// sectionMenu 点节标题右边的「⋯」,选菜单里的一项(关系图、看来源里的其他技能、更新历史、组的重命名与删除收在这里)。
async function sectionMenu(head, item) {
  await head.locator("button.section-more").click();
  await page.locator('[data-slot="dropdown-menu-item"]', { hasText: item }).click();
}
// unmanagedHead 是作用域页「不在技能库里」那一节的标题，上面有「全部入库…」。
const unmanagedHead = () => page.locator('.a-list .list-section[data-section="scope-unmanaged"] .section-head');
// section 是设置页里标题为 name 的分区。
const section = (name) => page.locator('.settings [data-slot="card"]', { has: page.locator('[data-slot="card-title"]', { hasText: new RegExp(`^${name}$`) }) });
// fakeWSL 让设置页以为这台机器装了这几个 WSL 发行版(e2e 在 macOS、Linux 上跑，没有 WSL,设置里不出现「全局目录」):
// 列出发行版时回 distros;保存设置时换全局目录的每一次都记进 saves,换到发行版的那次 Go 端打不开发行版，不交给它，照原样回成功;
// 列候选池时把第一个标成检测到，换过去以后补弹的「添加 Agent」一定出现。
// 给了 fallback 时模拟启动时打不开设置里选的这个发行版、技能库退回了 Windows 本机：设置里记着它，并给出打不开的原因。
// hold 拦住下一次换到发行版的保存，返回放行的函数。stop 撤掉拦截。
async function fakeWSL({ distros = ["Ubuntu"], fallback = "" } = {}) {
  const list = Number(methodID("ListWSLDistros"));
  const save = Number(appMethodID("SaveSettings"));
  const settings = Number(appMethodID("Settings"));
  const distroError = Number(appMethodID("WSLDistroError"));
  const pool = Number(methodID("ListAgentPool"));
  const saves = [];
  let gate = null;
  const handler = async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}");
    const json = (value) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(value) });
    switch (body.args?.methodID) {
      case list:
        return json(distros);
      case settings:
        if (!fallback) break;
        return json({ ...(await (await route.fetch()).json()), wsl_distro: fallback });
      case distroError:
        if (!fallback) break;
        return json(`wsl distribution unavailable: ${fallback}`);
      case save:
        saves.push(body.args.args[0]);
        if (!body.args.args[0].wsl_distro) break;
        if (gate) {
          const held = gate;
          gate = null;
          await held.promise;
        }
        return json(body.args.args[0]);
      case pool: {
        const agents = await (await route.fetch()).json();
        return json(agents.map((a, i) => (i === 0 ? { ...a, detected: true } : a)));
      }
    }
    return route.continue();
  };
  await page.route("**/wails/runtime*", handler);
  return {
    saves,
    hold: () => {
      gate = Promise.withResolvers();
      return gate.resolve;
    },
    stop: () => page.unroute("**/wails/runtime*", handler),
  };
}
// openGlobalDir 打开设置页，等「全局目录」那一行出现，返回它的下拉框。
async function openGlobalDir() {
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  const select = section("通用").locator(".set-row", { hasText: "全局目录" }).locator("select");
  await select.waitFor();
  return select;
}
// leaveGlobalDir 撤掉拦截、重新载入：设置页按 Go 端的设置重读，全局目录回到 Windows 本机，「全局目录」那一行不再出现。
async function leaveGlobalDir(wsl) {
  await wsl.stop();
  await page.reload();
  await page.waitForSelector(".a-list");
  await settle();
}
async function openFetch() {
  await page.locator(".titlebar .tb-fetch").click();
}
// previewLocal 对本地目录做入库预览，等到候选列表出现。
async function previewLocal(dir) {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(dir);
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
}
async function fetchLocal(dir) {
  await previewLocal(dir);
  await btn(modal(), "入库所选").click();
}
async function openDrawer(name) {
  // 抽屉没有遮罩，开着时点卡片会切换;先关掉，免得点到正打开的那张反而关上。
  await closeDrawer();
  await card(name).click();
  await drawer().waitFor();
  await idle();
  await drawer().locator(".versions li").first().waitFor();
}
// pickAgents 在"安装到…"里只勾上 agents(Agent 代码或选项上的名字),其余能选的取消，再收起列表。
async function pickAgents(root, agents) {
  await root.locator(".agent-pick").click();
  const menu = page.locator(".agent-menu");
  await menu.waitFor();
  for (const opt of await menu.locator(".agent-option").all()) {
    const box = opt.locator("input");
    if (await box.isDisabled()) continue;
    const name = (await opt.locator("span").first().textContent()).trim();
    const want = agents.includes(await opt.getAttribute("data-agent")) || agents.includes(name);
    if ((await box.isChecked()) !== want) await box.click();
  }
  await root.locator(".agent-pick").click();
  await menu.waitFor({ state: "detached" });
}
// agentOptions 是"安装到…"里列出的 Agent 选项名字;没有能选的 Agent 时不摆列表，是空的。
async function agentOptions(root) {
  if (!(await root.locator(".agent-pick").count())) return [];
  await root.locator(".agent-pick").click();
  const menu = page.locator(".agent-menu");
  await menu.waitFor();
  const names = (await menu.locator(".agent-option > span:first-of-type").allTextContents()).map((x) => x.trim());
  await root.locator(".agent-pick").click();
  await menu.waitFor({ state: "detached" });
  return names;
}
// closeDrawer 关上技能详情，等退场动画播完、抽屉从页面上移除;已在退场的不再点关闭。
async function closeDrawer() {
  const open = page.locator('[data-slot="sheet-content"][data-state="open"]');
  if (await open.count()) await open.locator('[data-slot="sheet-close"]').click();
  await drawer().waitFor({ state: "detached" });
}
// scopeRow 是右栏里某个地方的某个 Agent 那一行;项目先展开，折在"其他 N 个 Agent"里的也展开。
async function scopeRow(agentName, place = "全局") {
  const rail = page.locator(".a-right");
  let list = rail.locator(":scope > ul").first();
  if (place !== "全局") {
    const proj = rail.locator(".nav-item.proj", { hasText: place });
    if ((await proj.getAttribute("aria-expanded")) !== "true") await proj.locator(".proj-toggle").click();
    list = rail.locator("li", { has: page.locator(".nav-item.proj", { hasText: place }) }).locator("ul");
  }
  const named = new RegExp(`^${agentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  const row = list.locator(".nav-item.sub").filter({ has: page.locator("span.grow", { hasText: named }) });
  if (!(await row.count()) && (await list.locator(".nav-item.more").count())) await list.locator(".nav-item.more").click();
  return row;
}
// selectScope 在右栏点开这个作用域的页面;已经开着时不再点(再点会回到技能库)。
async function selectScope(agentName, place = "全局") {
  const row = await scopeRow(agentName, place);
  if ((await row.getAttribute("data-active")) !== "true") await row.click();
  await page.locator('.a-list[data-page="scope"]').waitFor();
  await settle();
  await showNotHere();
}
// showNotHere 展开作用域页下面那块(库里没装在这里的技能，默认折成一行)，好按名字找到每一行、打开开关。展开状态按作用域记着。
async function showNotHere() {
  const fold = page.locator('.a-list .not-here-fold[aria-expanded="false"]');
  if (await fold.count()) {
    await fold.click();
    await idle();
  }
}
// clearScope 回到技能库页，按集合分节(左栏点了组、拖组行时会换成按组)。
async function clearScope() {
  await page.locator(".a-left .nav-item", { hasText: "技能库" }).click();
  const byCollection = page.locator(".arrange-seg button", { hasText: "按集合" });
  if ((await byCollection.count()) && (await byCollection.getAttribute("aria-pressed")) !== "true") await byCollection.click();
  await unfold();
}
const candidateNames = async () => (await modal().locator('[data-slot="list-row"] b').allTextContents()).sort();
const scopeDir = async () => {
  const t = (await page.locator(".a-scope-sum .a-sum-row .font-mono").first().textContent()).trim();
  return t.replace(/^~/, HOME);
};
// folderOf 是开着的详情里，安装表上 where(如"Claude Code · 全局")那一行的技能文件夹路径。
const folderOf = async (where) =>
  (await drawer().locator(".scope-table tbody tr", { hasText: where }).locator(".font-mono").textContent()).replace(/^~/, HOME);
// recordReveals 记下之后前端调 RevealInFileManager 传过去的路径(server 模式里它什么都不做);stop 停止记录。
const recordReveals = () => {
  const paths = [];
  const id = Number(appMethodID("RevealInFileManager"));
  const onRequest = (r) => {
    if (r.method() !== "POST" || !r.url().includes("/wails/runtime")) return;
    const body = JSON.parse(r.postData() ?? "{}");
    if (body.args?.methodID === id) paths.push(body.args.args[0]);
  };
  page.on("request", onRequest);
  return { paths, stop: () => page.off("request", onRequest) };
};

// ============ 第一次打开 ============
const FIRST_OPEN = "第一次打开：各 Agent 全局里不是库装的技能一次确认入库，磁盘不动;同名不一样的只入库较新的一份;读不成来源的清空后入库";
const FIRST_NAMES = ["first-notes", "first-pdf", "first-dup"];
function clearFirstFolders() {
  for (const agent of [".claude", ".agents"]) {
    for (const name of FIRST_NAMES) fs.rmSync(path.join(HOME, agent, "skills", name), { recursive: true, force: true });
  }
}
await step(FIRST_OPEN, async () => {
  const claude = path.join(HOME, ".claude", "skills");
  const agents = path.join(HOME, ".agents", "skills");
  const link = path.join(claude, "first-pdf");
  const disk = () => [
    fs.readlinkSync(link),
    ...["first-notes", "first-dup"].map((n) => fs.readFileSync(path.join(claude, n, "SKILL.md"), "utf8")),
    ...["first-pdf", "first-dup"].map((n) => fs.readFileSync(path.join(agents, n, "SKILL.md"), "utf8")),
  ];
  const before = disk();
  const names = FIRST_NAMES;
  try {
    await modal().locator('[data-slot="dialog-title"]', { hasText: "把你在用的技能交给 app 管" }).waitFor({ timeout: 15000 });
    const lead = await modal().locator(".fetch-unmanaged-lead").textContent();
    assert(lead.includes("在各 Agent 的全局目录里发现 4 个不是库装的技能") && lead.includes("磁盘上什么都不改，Agent 用的和现在一样"), `开头应先说磁盘不动:${lead}`);
    const text = await modal().textContent();
    assert(text.includes("更新到作者的新版时 app 会认出来") && text.includes("改成别的内容，会报为被手动改过"), `确认前写清代价:${text}`);
    assert(text.includes("项目里的技能，登记项目时再接；先不入库的，之后可以在顶栏「入库技能」里再一次入库"), "第一次打开时说明项目里的之后再接，先不入库的去哪里再入库");
    assert((await modal().locator(".fetch-unmanaged-team").count()) === 0, "全局里没有项目仓库的提醒");
    // 符号链接和它指向的真实文件夹内容一样，合成一条，两个 Agent 都列出。
    const group = modal().locator(".fetch-unmanaged-group", { hasText: "没有来源" });
    assert.deepStrictEqual((await group.locator(".fetch-unmanaged-name").allTextContents()).sort(), ["first-notes", "first-pdf"], "没有来源的一组");
    assert((await group.locator('[data-slot="list-row"]', { hasText: "first-pdf" }).textContent()).includes("Claude Code、Codex"), "内容一样的几处合成一条");
    // 同名但内容不一样的单列出来，默认选最近修改的那份。
    const conflict = modal().locator(".fetch-unmanaged-conflict", { hasText: "first-dup" });
    assert.equal(await conflict.locator('input[type="radio"]').count(), 3, "两份加上都先不入库");
    const chosen = conflict.locator('[data-slot="list-row"]', { has: page.locator('input[type="radio"]:checked') });
    assert((await chosen.textContent()).startsWith("Codex"), `默认选较新的 Codex 那份:${await chosen.textContent()}`);
    await page.screenshot({ path: path.join(SHOTS, "first-open.png") });
    // 确认前可以给认不出来源的补一个来源链接;读不成时只有它没入库，清空后不带来源入库。
    const notes = group.locator('[data-slot="list-row"]', { hasText: "first-notes" });
    await notes.locator(".fetch-unmanaged-edit").click();
    const missing = path.join(HOME, "sources", "nowhere");
    await modal().locator(".fetch-unmanaged-source").fill(missing);
    assert.equal(await notes.locator(".fetch-unmanaged-changed").textContent(), `改为跟着 ${missing}`, "改过的来源写在这一条上");
    await btn(modal(), "入库 3 个").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "还有几个没入库" }).waitFor({ timeout: 15000 });
    assert((await modal().textContent()).includes("已入库 2 个技能"), "其余的照常入库");
    const failed = modal().locator(".fetch-unmanaged-failed [data-slot='list-row']");
    assert.equal(await failed.count(), 1, "只有 first-notes 没入库");
    assert((await failed.locator(".fetch-unmanaged-error").textContent()).includes("清空来源链接"), "告诉用户能清空来源");
    assert.equal(await failed.locator(".fetch-unmanaged-link").inputValue(), missing, "来源链接是改过的那个");
    await failed.locator(".fetch-unmanaged-link").fill("");
    await btn(failed, "不带来源入库").click();
    await failed.first().waitFor({ state: "detached" });
    assert((await modal().textContent()).includes("已入库 3 个技能"), "重试成功后数上它");
    await btn(modal(), "完成").click();
    await settle();
    for (const n of names) await card(n).waitFor();
    assert.deepStrictEqual(disk(), before, "入库时磁盘上什么都没动");
    assert(fs.lstatSync(link).isSymbolicLink(), "符号链接还是符号链接");

    // 在符号链接指向的真实文件夹里改一行：从 Claude Code 用这里的修改更新时，Codex 那一处是同一个文件夹，不算另一处被改过。
    fs.appendFileSync(path.join(agents, "first-pdf", "SKILL.md"), "\none more line\n");
    await refocus();
    await settle();
    await openDrawer("first-pdf");
    await placeAction(drawer().locator(".scope-table tbody tr", { hasText: "Claude Code · 全局" }), "用这里的修改更新");
    await modal().locator(".scope-update-same", { hasText: "Codex · 全局 和这里是同一个文件夹，已经是这份修改" }).waitFor({ timeout: 15000 });
    assert.equal(await modal().locator(".update-place").count(), 0, "同一个文件夹不列为另一处");
    assert(!(await modal().textContent()).includes("没有装在别的地方"), "不说没有装在别的地方");
    await page.screenshot({ path: path.join(SHOTS, "update-from-linked-folder.png") });
    await btn(modal(), "取消").click();
    await closeDrawer();

    // 没选的那份仍是未纳管技能：作用域里「不在技能库里」那一节的标题上可以再全部入库，摘要里不另放一行提示。
    await selectScope("Claude Code");
    assert.equal(await page.locator(".unmanaged-hint").count(), 0, "摘要里不另放一行提示");
    await btn(unmanagedHead(), "全部入库…").click();
    await modal().locator(".fetch-unmanaged-lead", { hasText: "在 Claude Code · 全局 里发现 1 个不是库装的技能" }).waitFor();
    await btn(modal(), "先不入库").click();
  } finally {
    // 后面的步骤不认这几个技能：连同文件夹移除。
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
    await clearScope();
    await settle();
    for (const n of names) {
      if ((await card(n).count()) === 0) continue;
      await openDrawer(n);
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    clearFirstFolders();
    await refocus();
    await settle();
  }
});

// ============ 换全局目录 ============
group("global-dir", []);
await step("设置页换全局目录：库里没有全局安装时直接换，不弹确认框;换到发行版后补弹添加那里的 Agent", async () => {
  const wsl = await fakeWSL();
  try {
    const select = await openGlobalDir();
    assert.equal(await select.inputValue(), "", "全局目录一开始在 Windows 本机");
    await select.selectOption("Ubuntu");
    await modal().locator('[data-slot="dialog-title"]', { hasText: "添加 WSL · Ubuntu 里的 Agent" }).waitFor({ timeout: 15000 });
    assert.equal(wsl.saves.length, 1, "没有全局安装时选了就保存");
    assert.equal(wsl.saves[0].wsl_distro, "Ubuntu", "保存的是选的发行版");
    await page.keyboard.press("Escape");
    await modal().waitFor({ state: "detached" });
    assert.equal(await select.inputValue(), "Ubuntu", "下拉框换成了选的发行版");
  } finally {
    await leaveGlobalDir(wsl);
  }
});

// ============ 入库 ============
group("fetch", []);
await step("入库对话框只有一个输入框，没有来源标签", async () => {
  await openFetch();
  for (const tab of ["本地目录", "GitHub", "URL 压缩包"]) {
    assert((await btn(modal(), tab).count()) === 0, `不应有「${tab}」标签`);
  }
  assert((await modal().locator('[data-slot="segmented"], [role="radiogroup"]').count()) === 0, "不应有来源切换");
  assert((await btn(modal(), "选择…").count()) === 1, "应保留「选择…」按钮");
  assert((await modal().getByText("仓库内目录").count()) === 0, "不应有仓库内目录输入框");
  // 分支下拉一直占着位置(取回列表时下面的按钮不挪),不是 Git 仓库时点不了。
  assert((await modal().locator('.fetch-refs[data-state="none"] .refs-trigger[disabled]').count()) === 1, "没有输入时分支下拉点不了");
  await modal().getByRole("button", { name: "取消" }).click();
});

await step("本地目录入库 alpha/beta/gamma(入库预览 → 候选 → 入库)", async () => {
  await previewLocal(SK);
  assert((await modal().locator(".fetch-source", { hasText: "本地目录" }).count()) === 1, "应识别为本地目录");
  assert((await modal().locator(".fetch-source", { hasText: SK }).count()) === 1, "展示名称应为目录路径");
  assert((await modal().getByText("匿名访问 GitHub API").count()) === 0, "本地目录不应提醒 GitHub 限流");
  assert((await modal().getByRole("button", { name: "查看审计" }).count()) === 0, "本地目录不应有审计");
  for (const n of ["alpha", "beta", "gamma"]) {
    assert((await modal().locator('[data-slot="list-row"]', { hasText: n }).count()) === 1, `候选里应有 ${n}`);
  }
  await btn(modal(), "入库所选").click();
  // 入库只是放进技能库：提示里说清还没装到任何 Agent，给下一步「装到…」。
  await toast("已入库 3 个技能：alpha、beta、gamma；还没装到任何 Agent");
  assert.equal(await page.locator('[data-slot="toast"][data-state="open"] button', { hasText: "装到…" }).count(), 1, "提示里给装到…");
  await settle();
  assert((await page.locator(".skill-row").count()) === 3, "应有 3 个技能");
  assert.equal(await page.locator(".a-left .nav-item", { hasText: "技能库" }).count(), 1, "左栏那一页叫技能库");
  assert((await page.locator(".a-left .nav-item", { hasText: "code/my-skills" }).count()) === 1, "同一目录下的技能应归入一个集合");
});

await step("再次预览同一目录：候选标已入库、不能再选", async () => {
  await previewLocal(SK);
  assert((await modal().locator('[data-slot="list-row"] [data-slot="badge"]', { hasText: "已入库" }).count()) === 3, "三个候选都应标已入库");
  assert(await btn(modal(), "入库所选").isDisabled(), "没有可入库的候选时不能提交");
  await page.keyboard.press("Escape");
});

await step("预览不存在的目录：在对话框里显示原因", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(`${SK}/nope`);
  await btn(modal(), "入库预览").click();
  await modal().locator(".fetch-failure").waitFor({ timeout: 20000 });
  const reason = await modal().locator(".fetch-failure").textContent();
  assert(reason.startsWith("读不到这个目录"), `本地目录读不到时说读不到这个目录，不说稍后重试：${reason}`);
  assert(reason.includes("no such file or directory"), `应写出技能库给出的原因，实际：${reason}`);
  assert((await page.locator('[data-slot="toast"][data-state="open"][data-tone="error"]').count()) === 0, "原因不应只弹 toast");
  await modal().locator('[data-slot="input"]').first().fill(`${SK}/nope2`);
  assert((await modal().locator(".fetch-failure").count()) === 0, "改了输入应清掉原因");
  await modal().getByRole("button", { name: "取消" }).click();
});

await step("无效链接：在对话框里显示技能库给出的原因", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(ZIP_URL.replace(/delta\.zip$/, "nothing-here"));
  await btn(modal(), "入库预览").click();
  await modal().locator(".fetch-failure").waitFor({ timeout: 30000 });
  const reason = await modal().locator(".fetch-failure").textContent();
  assert(reason.includes("输入无效"), `应按错误码写出主文案，实际：${reason}`);
  assert(reason.includes("neither a skill file or archive, nor a site with a well-known skills index, nor a Git repository"), `应写出技能库给出的原因，实际：${reason}`);
  assert((await modal().locator('[data-slot="dialog-title"]', { hasText: "入库技能" }).count()) === 1, "应留在入库对话框");
  await modal().getByRole("button", { name: "取消" }).click();
});

// ============ 分支下拉 ============
const GIT_REPO = "https://git.e2e.test/org/repo.git";
const refsTrigger = () => modal().locator(".refs-trigger");
const refsMenu = () => page.locator(".refs-menu");
// refItems 列出下拉里某一组(分支 / Tag)的选项名。
const refItems = (group) =>
  refsMenu()
    .locator('[data-slot="command-group"]', { has: page.locator("[cmdk-group-heading]", { hasText: new RegExp(`^${group}$`) }) })
    .locator('[data-slot="command-item"] .font-mono')
    .allTextContents();
const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
// waitRefs 等下拉读完，触发按钮显示选中的分支或 tag。
async function waitRefs(selected) {
  await refsTrigger().filter({ hasText: exactly(selected) }).waitFor({ timeout: 20000 });
}
// chooseRef 在下拉里点选一个分支或 tag,等触发按钮显示它。
async function chooseRef(name) {
  await refsTrigger().click();
  await refsMenu().locator('[data-slot="command-item"]', { has: page.locator(".font-mono", { hasText: exactly(name) }) }).click();
  await waitRefs(name);
}
// previewRefs 点入库预览，等到结果页出现。
async function previewRefs() {
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 30000 });
}
const GIT_TREE = "https://git.e2e.test/org/repo/-/tree";
// denyGit 起一个对一切请求回 403 的 HTTP 服务，像一个读不了的私有 Git 仓库。
async function denyGit() {
  const server = http.createServer((_, res) => res.writeHead(403).end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: (name) => `http://127.0.0.1:${server.address().port}/org/${name}.git`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

group("refs", []);
await step("本地路径与 zip 链接不显示分支下拉，不取列表", async () => {
  await openFetch();
  const input = modal().locator('[data-slot="input"]').first();
  const before = refsCalls;
  await input.fill(SK);
  await page.waitForTimeout(1000);
  assert.equal(await modal().locator('.fetch-refs:not([data-state="none"])').count(), 0, "本地路径的分支下拉点不了");
  assert.equal(refsCalls - before, 0, "本地路径不应取分支列表");
  await input.fill(ZIP_URL);
  await page.waitForTimeout(1200);
  assert.equal(await modal().locator('.fetch-refs:not([data-state="none"])').count(), 0, "zip 链接的分支下拉点不了");
  await modal().getByRole("button", { name: "取消" }).click();
});

await step("Git 仓库：下拉分组列出分支和 tag,默认分支已选中，可筛选", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(GIT_REPO);
  await waitRefs("main");
  await refsTrigger().click();
  assert.deepEqual(await refItems("分支"), ["main", "release/v2"], "分支组应列出全部分支");
  assert.deepEqual(await refItems("Tag"), ["v1.0"], "Tag 组应列出全部 tag");
  assert.equal(await refsMenu().locator('[data-slot="command-item"]', { hasText: "默认分支" }).count(), 1, "默认分支应有标记");
  await refsMenu().locator('[data-slot="command-input"]').fill("rel");
  assert.deepEqual(await refItems("分支"), ["release/v2"], "筛选后只剩匹配的分支");
  assert.equal(await refsMenu().locator("[cmdk-group-heading]:visible", { hasText: "Tag" }).count(), 0, "没有匹配的 tag 时不显示 Tag 组");
  await page.keyboard.press("Escape");
  assert.equal(await modal().locator('[data-slot="dialog-title"]', { hasText: "入库技能" }).count(), 1, "Esc 只关下拉，不关对话框");
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 30000 });
  assert.equal(await modal().locator(".fetch-source").getByText("分支 main").count(), 1, "按默认分支扫描");
  assert.equal(previewRequests.at(-1).ref, undefined, "选的是默认分支时不另外传 ref");
  assert.deepEqual(await candidateNames(), ["git-main", "git-other", "git-tagged"], "应列出整个仓库的候选");
  await page.keyboard.press("Escape");
});

await step("选一个 tag 后入库预览：结果页的分支是这个 tag(键盘筛选、回车选中)", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(GIT_REPO);
  await waitRefs("main");
  assert.equal(await refsTrigger().getAttribute("disabled"), null, "输入里没带分支时下拉可选");
  await refsTrigger().click();
  const filter = refsMenu().getByRole("combobox", { name: "筛选分支和 tag" });
  assert.equal(await filter.count(), 1, "筛选框应有可访问名称");
  await filter.fill("v1");
  await page.keyboard.press("Enter");
  await waitRefs("v1.0");
  await refsMenu().waitFor({ state: "detached", timeout: 2000 });
  assert(await refsTrigger().evaluate((el) => el === document.activeElement), "选中后焦点应回到下拉按钮");
  assert.equal(await modal().getByRole("button", { name: "分支 / tag v1.0" }).count(), 1, "下拉按钮的可访问名称应带字段名和选中的值");
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 30000 });
  assert.equal(await modal().locator(".fetch-source").getByText("分支 v1.0").count(), 1, "结果页应显示 tag v1.0");
  assert.equal(previewRequests.at(-1).ref, "v1.0", "应把选中的 tag 传给技能库");
  assert.deepEqual(await candidateNames(), ["git-tagged"], "应按 tag 的内容列候选");
  await page.keyboard.press("Escape");
});

await step("tree 链接：列表没取回就入库预览，按链接里带斜杠的分支扫描;改选 main 后按 main 扫描链接里的目录", async () => {
  await openFetch();
  const input = modal().locator('[data-slot="input"]').first();
  const link = `${GIT_TREE}/release/v2/skills`;
  await input.fill(link);
  await previewRefs();
  assert.equal(await modal().locator(".fetch-source").getByText("分支 release/v2").count(), 1, "结果页应显示分支 release/v2");
  assert.deepEqual(await candidateNames(), ["git-main", "git-tagged", "git-v2"], "只应列 skills 目录下的技能");
  assert.deepEqual(previewRequests.at(-1), { input: link, ref: "release/v2" }, "应把列表里认出的分支显式传给技能库，输入照原样发");
  await btn(modal(), "返回").click();
  await waitRefs("release/v2");
  assert.equal(await refsTrigger().getAttribute("disabled"), null, "输入里带了分支时下拉也可选");
  assert.equal(await modal().locator(".refs-locked").count(), 0, "能换分支时不应说明分支由输入决定");
  await chooseRef("main");
  await previewRefs();
  assert.equal(await modal().locator(".fetch-source").getByText("分支 main").count(), 1, "结果页应显示分支 main");
  assert.deepEqual(await candidateNames(), ["git-main", "git-tagged"], "应按 main 扫描 skills 目录");
  assert.deepEqual(previewRequests.at(-1), { input: `${GIT_TREE}/main/skills`, ref: "main" }, "带斜杠的分支应整段换成 main");
  await btn(modal(), "返回").click();
  await waitRefs("main");
  assert.equal(await input.inputValue(), link, "输入框里的文字不应改变");
  await chooseRef("release/v2");
  await previewRefs();
  assert.deepEqual(previewRequests.at(-1), { input: link, ref: "release/v2" }, "选回输入里的分支时输入照原样发");
  await page.keyboard.press("Escape");
});

await step("GitLab tree 链接：初始选中链接里的分支，改选后只在请求里换掉分支，只列链接里目录下的技能", async () => {
  await openFetch();
  const input = modal().locator('[data-slot="input"]').first();
  const link = `${GIT_TREE}/main/skills`;
  await input.fill(link);
  await waitRefs("main");
  assert.equal(await refsTrigger().getAttribute("disabled"), null, "输入里带了分支时下拉也可选");
  await chooseRef("release/v2");
  assert.equal(await input.inputValue(), link, "改选后输入框里的文字不应改变");
  await previewRefs();
  assert.equal(await modal().locator(".fetch-source").getByText("分支 release/v2").count(), 1, "结果页应显示分支 release/v2");
  assert.deepEqual(await candidateNames(), ["git-main", "git-tagged", "git-v2"], "只应列 skills 目录下的技能");
  assert.deepEqual(previewRequests.at(-1), { input: `${GIT_TREE}/release/v2/skills`, ref: "release/v2" }, "应把 /-/tree/main/ 换成 /-/tree/release/v2/");
  await btn(modal(), "返回").click();
  await waitRefs("release/v2");
  assert.equal(await input.inputValue(), link, "返回后输入框里仍是原来的链接");
  await page.keyboard.press("Escape");
});

await step("tree 链接在分支处结束：改选 tag 后按 tag 扫描整个仓库", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(`${GIT_TREE}/main`);
  await waitRefs("main");
  await chooseRef("v1.0");
  await previewRefs();
  assert.equal(await modal().locator(".fetch-source").getByText("分支 v1.0").count(), 1, "结果页应显示 tag v1.0");
  assert.deepEqual(await candidateNames(), ["git-tagged"], "应按 tag 的内容列候选");
  assert.deepEqual(previewRequests.at(-1), { input: `${GIT_TREE}/v1.0`, ref: "v1.0" }, "应把 /-/tree/main 换成 /-/tree/v1.0");
  await page.keyboard.press("Escape");
});

await step("tree 链接改选的分支里没有这个目录：显示技能库给出的错误", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(`${GIT_TREE}/main/.claude/skills`);
  await waitRefs("main");
  await chooseRef("v1.0");
  await btn(modal(), "入库预览").click();
  await modal().locator(".fetch-failure").waitFor({ timeout: 30000 });
  assert.deepEqual(previewRequests.at(-1), { input: `${GIT_TREE}/v1.0/.claude/skills`, ref: "v1.0" }, "应按改选的 tag 发请求");
  const reason = await modal().locator(".fetch-failure").textContent();
  assert(reason.includes("目标不存在") && reason.includes("source subpath not found"), `应写出技能库给出的错误，实际：${reason}`);
  assert((await modal().locator('[data-slot="dialog-title"]', { hasText: "入库技能" }).count()) === 1, "应留在入库对话框");
  await modal().getByRole("button", { name: "取消" }).click();
});

await step("#ref 输入：下拉选中输入里的 tag;改选默认分支后按默认分支扫描", async () => {
  await openFetch();
  const input = modal().locator('[data-slot="input"]').first();
  await input.fill(`${GIT_REPO}#v1.0`);
  await waitRefs("v1.0");
  assert.equal(await refsTrigger().getAttribute("disabled"), null, "输入里带了分支时下拉也可选");
  await previewRefs();
  assert.equal(await modal().locator(".fetch-source").getByText("分支 v1.0").count(), 1, "结果页应显示 tag v1.0");
  assert.deepEqual(await candidateNames(), ["git-tagged"], "应按 tag 的内容列候选");
  assert.deepEqual(previewRequests.at(-1), { input: `${GIT_REPO}#v1.0`, ref: "v1.0" }, "没改选时输入照原样发");
  await btn(modal(), "返回").click();
  await chooseRef("main");
  await previewRefs();
  assert.equal(await modal().locator(".fetch-source").getByText("分支 main").count(), 1, "结果页应显示默认分支 main");
  assert.deepEqual(await candidateNames(), ["git-main", "git-other", "git-tagged"], "应按默认分支扫描整个仓库");
  assert.deepEqual(previewRequests.at(-1), { input: GIT_REPO, ref: "main" }, "应去掉 #v1.0 并带上默认分支");
  await btn(modal(), "返回").click();
  await waitRefs("main");
  assert.equal(await input.inputValue(), `${GIT_REPO}#v1.0`, "输入框里的文字不应改变");
  await page.keyboard.press("Escape");
});

await step("预览还没返回时改选分支：旧分支的结果不采用", async () => {
  const hold = await holdCall(previewMethodID);
  try {
    await openFetch();
    await modal().locator('[data-slot="input"]').first().fill(GIT_REPO);
    await waitRefs("main");
    await refsTrigger().click();
    await refsMenu().locator('[data-slot="command-item"]', { hasText: "v1.0" }).click();
    await btn(modal(), "入库预览").click();
    const busy = modal().locator('[data-slot="button"][aria-busy="true"]');
    await busy.waitFor({ timeout: 2000 });
    await hold.requested();
    await refsTrigger().click();
    await refsMenu().locator('[data-slot="command-item"]', { hasText: "main" }).click();
    await waitRefs("main");
    assert.equal(await busy.count(), 0, "改选后按钮不应再忙");
    await hold.release();
    assert.equal(await modal().locator('[data-slot="dialog-title"]', { hasText: "入库技能" }).count(), 1, "旧分支的预览结果不应采用");
  } finally {
    await hold.close();
  }
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 30000 });
  assert.equal(await modal().locator(".fetch-source").getByText("分支 main").count(), 1, "结果页应是改选后的分支");
  assert.equal(previewRequests.at(-1).ref, undefined, "改选回默认分支时不另外传 ref");
  await page.keyboard.press("Escape");
});

await step("列表请求刚发出就关掉对话框：请求被取消，晚到的错误不报成未处理", async () => {
  const hold = await holdCall(refsMethodID);
  const errors = problems.filter((p) => p.startsWith("pageerror")).length;
  try {
    await openFetch();
    await modal().locator('[data-slot="input"]').first().fill(ZIP_URL);
    await hold.requested();
    await modal().getByRole("button", { name: "取消" }).click();
    await until(() => cancelled.has(refsCallIDs.at(-1)), "关闭弹窗后取消调用");
    await hold.release();
    assert(cancelled.has(refsCallIDs.at(-1)), "关掉对话框应取消还没返回的列表请求");
    assert.equal(problems.filter((p) => p.startsWith("pageerror")).length, errors, "取消后晚到的错误不应报成未处理");
  } finally {
    await hold.close();
  }
});

await step("快速改输入：分支下拉只显示最后一次输入的列表", async () => {
  const slow = await denyGit();
  let hold;
  try {
    await openFetch();
    const input = modal().locator('[data-slot="input"]').first();
    // 停下输入前不取列表：连着改几次只按最后一次取
    let before = refsCalls;
    await input.fill(slow.url("a"));
    await input.fill(slow.url("b"));
    await input.fill(GIT_REPO);
    await waitRefs("main");
    assert.equal(refsCalls - before, 1, "连着改输入只应取一次列表");
    // 旧请求还没返回时改输入：读取中照常可以入库预览，旧请求的结果不采用
    before = refsCalls;
    hold = await holdCall(refsMethodID);
    await input.fill(slow.url("slow"));
    await refsTrigger().filter({ hasText: "正在读取" }).waitFor({ timeout: 2000 });
    await hold.requested();
    assert.equal(refsCalls - before, 1, "停下输入后应取列表");
    assert.equal(await refsTrigger().filter({ hasText: "正在读取" }).count(), 1, "列表还没取回时应显示正在读取");
    assert(!(await btn(modal(), "入库预览").isDisabled()), "读取中入库预览应照常可点");
    await input.fill(GIT_REPO);
    await waitRefs("main");
    await hold.release();
    assert.equal(await modal().locator(".refs-failure").count(), 0, "旧请求的失败原因不应显示在新输入下面");
    await waitRefs("main");
    await refsTrigger().click();
    assert.deepEqual(await refItems("分支"), ["main", "release/v2"], "下拉应是最后一次输入的列表");
    await page.keyboard.press("Escape");
    await modal().getByRole("button", { name: "取消" }).click();
  } finally {
    await hold?.close();
    slow.close();
  }
});

await step("取不到分支列表时显示原因，仍能入库预览", async () => {
  const denied = await denyGit();
  try {
    await openFetch();
    await modal().locator('[data-slot="input"]').first().fill(denied.url("private"));
    const failure = modal().locator(".refs-failure");
    await failure.waitFor({ timeout: 20000 });
    const reason = await failure.textContent();
    assert(reason.includes("权限不足"), `应写出取不到的原因，实际：${reason}`);
    assert.equal(await refsTrigger().count(), 0, "取不到列表时不显示下拉");
    await btn(modal(), "入库预览").click();
    await modal().locator(".fetch-failure").waitFor({ timeout: 30000 });
    assert((await modal().locator(".fetch-failure").textContent()).includes("权限不足"), "入库预览应报出实际的错误");
    await modal().getByRole("button", { name: "取消" }).click();
  } finally {
    denied.close();
  }
});

await step("预览还没返回时改了输入：旧请求的结果和原因都不采用", async () => {
  const hold = await holdCall(previewMethodID);
  try {
    await openFetch();
    const input = modal().locator('[data-slot="input"]').first();
    await input.fill(ZIP_URL.replace(/delta\.zip$/, "missing"));
    await btn(modal(), "入库预览").click();
    // 忙碌时按钮文字不可见，按钮不再以「入库预览」为名，按 aria-busy 找。
    const busy = modal().locator('[data-slot="button"][aria-busy="true"]');
    await busy.waitFor({ timeout: 2000 });
    await hold.requested();
    await input.fill(SK);
    assert.equal(await busy.count(), 0, "改了输入后按钮不应再忙");
    assert(!(await btn(modal(), "入库预览").isDisabled()), "改了输入后应能马上再预览");
    await hold.release();
    assert((await modal().locator(".fetch-failure").count()) === 0, "旧请求的失败原因不应显示在新输入下面");
    assert((await modal().locator('[data-slot="dialog-title"]', { hasText: "入库技能" }).count()) === 1, "应留在入库对话框");
    await btn(modal(), "入库预览").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
    assert((await modal().locator(".fetch-source", { hasText: SK }).count()) === 1, "结果页应是新输入的入库预览");
    await page.keyboard.press("Escape");
  } finally {
    await hold.close();
  }
});

await step("空白输入回车不发请求，连按两次只发一次，返回后改输入再预览", async () => {
  await openFetch();
  const input = modal().locator('[data-slot="input"]').first();
  const before = previewCalls;
  await input.fill("   ");
  await input.press("Enter");
  await page.waitForTimeout(500);
  assert.equal(previewCalls, before, "空白输入不应发请求");
  assert(await btn(modal(), "入库预览").isDisabled(), "空白输入时不能提交");
  assert((await modal().locator(".fetch-failure, [data-slot=\"field-error\"]").count()) === 0, "空白输入不提示错误");

  await input.fill(ZIP_URL);
  // 两次回车在同一轮事件里连着到达(界面还没来得及重新渲染),只应发一次请求。
  await input.evaluate((el) => {
    for (let i = 0; i < 2; i++) el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  assert.equal(previewCalls, before + 1, "连按两次回车只应发一次请求");
  assert((await modal().locator(".fetch-source", { hasText: "直接下载" }).count()) === 1, "应识别为直接下载");

  await btn(modal(), "返回").click();
  assert.equal(await modal().locator('[data-slot="input"]').first().inputValue(), ZIP_URL, "返回后输入应保留");
  await modal().locator('[data-slot="input"]').first().fill(SK);
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  assert.equal(previewCalls, before + 2, "返回后再预览应发新请求");
  assert((await modal().locator(".fetch-source", { hasText: "本地目录" }).count()) === 1, "结果页应是新输入的识别结果");
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "delta" }).count()) === 0, "不应留着上一次的候选");
  await page.keyboard.press("Escape");
});

group("fetch", []);
await step("well-known 站点链接：识别为 well-known 索引，只列链接路径下的技能", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(ZIP_URL.replace(/delta\.zip$/, "site/"));
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  assert((await modal().locator(".fetch-source", { hasText: "well-known 索引" }).count()) === 1, "应识别为 well-known 索引");
  assert((await modal().locator(".fetch-source", { hasText: "/site" }).count()) === 1, "展示名称应带站点路径");
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "omega" }).count()) === 1, "候选里应有 omega");
  assert((await modal().getByText("匿名访问 GitHub API").count()) === 0, "well-known 不应提醒 GitHub 限流");
  assert((await modal().getByRole("button", { name: "查看审计" }).count()) === 0, "well-known 不应有审计");
  await page.keyboard.press("Escape");
});

await step("本地路径：./ 相对路径被拦下，~ 展开为主目录", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill("./code/my-skills");
  assert((await modal().locator('[data-slot="field-error"]').count()) === 1, "相对路径应提示");
  assert(await btn(modal(), "入库预览").isDisabled(), "相对路径时不能提交");
  await modal().locator('[data-slot="input"]').first().fill("~/code/my-skills");
  assert((await modal().locator('[data-slot="field-error"]').count()) === 0, "~ 路径不应提示");
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  // 候选都已入库：说明 ~ 被展开成了同一个目录
  assert((await modal().locator('[data-slot="list-row"] [data-slot="badge"]', { hasText: "已入库" }).count()) === 3, "~ 应展开为同一目录");
  await page.keyboard.press("Escape");
});

await step("SKILL.md 链接识别为直接下载(只预览，不入库)", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(ZIP_URL.replace(/delta\.zip$/, "delta/SKILL.md"));
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  assert((await modal().locator(".fetch-source", { hasText: "直接下载" }).count()) === 1, "应识别为直接下载");
  assert((await modal().locator(".fetch-source", { hasText: "delta/SKILL.md" }).count()) === 1, "展示名称应为文件地址");
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "delta" }).count()) === 1, "候选里应有 delta");
  assert((await modal().getByRole("button", { name: "查看审计" }).count()) === 0, "直接下载不应有审计");
  await page.keyboard.press("Escape");
});

await step("zip 链接入库(入库预览 → 候选 → 入库)", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(ZIP_URL);
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  assert((await modal().locator(".fetch-source", { hasText: "直接下载" }).count()) === 1, "应识别为直接下载");
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "delta" }).count()) === 1, "候选里应有 delta");
  await btn(modal(), "入库所选").click();
  await toast("已入库 1 个技能");
  await settle();
  assert((await card("delta").count()) === 1, "应出现 delta 卡片");
});

// ============ 详情抽屉：文件与元数据 ============
group("details", ["fetch"]);
await step("详情：文件列表、可执行位、SKILL.md 渲染与源码", async () => {
  await openDrawer("alpha");
  const d = drawer();
  await d.locator(".md h3", { hasText: "alpha" }).waitFor();
  assert((await d.locator(".file-row", { hasText: "run.sh" }).locator('[data-slot="badge"]', { hasText: "可执行" }).count()) === 1, "run.sh 应标可执行");
  await d.locator(".file-row", { hasText: "run.sh" }).click();
  await d.locator('[data-slot="code"]', { hasText: "echo hi" }).waitFor();
  await d.locator(".file-row", { hasText: "SKILL.md" }).click();
  await btn(d, "查看源码").click();
  await d.locator('[data-slot="code"]', { hasText: "name: alpha" }).waitFor();
  assert((await d.locator(".meta dt", { hasText: "检查更新" }).count()) === 0, "本地目录来源不检查更新");
  assert((await btn(d, "重新读取").count()) === 1, "本地目录来源只有重新读取");
  assert((await d.locator(".skill-audit").count()) === 0, "本地目录来源不查 skills.sh 审计");
  assert((await d.locator(".versions li").count()) === 1, "应有 1 个版本");
});

await step("关系图：集合的节标题打开关系图页，没有连线的技能收在下面、点了打开详情;返回技能库时详情一并关上", async () => {
  await closeDrawer();
  const section = page.locator(".list-section", { has: page.locator(".section-head", { hasText: "my-skills" }) }).first();
  await sectionMenu(section.locator(".section-head"), "关系图");
  await page.locator(".graph-page").waitFor();
  // 左栏开着时关系图的名字就在左栏选中的那一行上，顶栏不再写一遍。
  await page.locator('.a-left .nav-item[data-active="true"]', { hasText: "my-skills" }).waitFor();
  assert.equal(await page.locator(".tb-crumb b").count(), 0, "顶栏不重复写关系图的名字");
  await page.locator(".graph-empty", { hasText: "这些技能之间没有互相提到" }).waitFor();
  const loose = page.locator(".graph-loose-skill");
  assert(JSON.stringify(await loose.allTextContents()) === JSON.stringify(["alpha", "beta", "gamma"]), "没有连线的三个技能收在图下方");
  await loose.filter({ hasText: "alpha" }).click();
  await drawer().locator(".md h3", { hasText: "alpha" }).waitFor();
  await page.locator("button.graph-back", { hasText: "返回技能库" }).click();
  await page.locator('.a-list[data-page="all"]').waitFor();
  assert((await page.locator(".graph-page").count()) === 0, "返回后不再是关系图页");
  await drawer().waitFor({ state: "detached" });
});

await step("详情：点另一个技能切换，点勾选框和节标题不关，点列表空白处关上、勾选保留", async () => {
  await openDrawer("alpha");
  await card("beta").click();
  await drawer().locator('[data-slot="sheet-title"]', { hasText: /^beta$/ }).waitFor();
  assert((await drawer().locator('[data-slot="sheet-description"]').count()) === 1, "换技能后只有新技能的描述");
  await card("gamma").locator(".pick-box").click();
  await page.locator(".section-head", { hasText: "my-skills" }).locator("text=my-skills").first().click();
  assert((await drawer().getAttribute("data-state")) === "open", "点勾选框和节标题不关详情");
  await page.locator('.a-list[data-page="all"]').click({ position: { x: 4, y: 4 } });
  await drawer().waitFor({ state: "detached" });
  assert((await card("gamma").getAttribute("data-picked")) !== null, "点空白处不清掉勾选");
  await card("gamma").locator(".pick-box").click();
});

await step("详情：换技能时收起上一个技能的版本文件;写备注、开着下拉框时点空白处不关;作用域页的摘要条不算空白", async () => {
  await openDrawer("alpha");
  await btn(drawer().locator(".versions"), "查看文件").click();
  await drawer().locator("b", { hasText: "版本 1 的文件" }).waitFor();
  await card("beta").click();
  await drawer().locator('[data-slot="sheet-title"]', { hasText: /^beta$/ }).waitFor();
  assert((await drawer().locator("b", { hasText: /的文件$/ }).count()) === 0, "换技能后不再显示上一个技能的版本文件");

  const blank = () => page.locator('.a-list[data-page="all"]').click({ position: { x: 4, y: 4 } });
  const isOpen = async () => (await drawer().getAttribute("data-state")) === "open";
  await btn(drawer(), "添加备注").click();
  await drawer().locator("textarea").fill("还没保存的备注");
  await blank();
  assert(await isOpen(), "写备注时点空白处不关详情");
  assert((await drawer().locator("textarea").inputValue()) === "还没保存的备注", "备注草稿还在");
  await btn(drawer(), "取消").click();

  await drawer().locator(".agent-pick").click();
  await page.locator(".agent-menu").waitFor();
  await blank();
  await page.locator(".agent-menu").waitFor({ state: "detached" });
  assert(await isOpen(), "开着下拉框时点空白处只收起下拉框");
  await blank();
  await drawer().waitFor({ state: "detached" });

  await selectScope("Claude Code");
  await card("alpha").first().click();
  await drawer().waitFor();
  await page.locator(".a-scope-sum").first().click();
  assert(await isOpen(), "点作用域页的摘要条不关详情");
  await closeDrawer();
  await page.locator(".a-left .nav-item", { hasText: "技能库" }).click();
  await page.locator('.a-list[data-page="all"]').waitFor();
});

// ============ 分组 ============
group("groups", ["fetch"]);
await step("新建组(左栏 +)", async () => {
  await closeDrawer();
  await page.locator(".a-left .nav-sec", { hasText: "组" }).locator("button[title='新建组']").click();
  await modal().locator('[data-slot="input"]').fill("前端调试");
  await btn(modal(), "创建").click();
  await toast("已创建组「前端调试」");
  await settle();
  assert((await page.locator(".a-left .nav-item", { hasText: "前端调试" }).count()) === 1, "左栏应出现组");
  // 左栏点组：回到技能库页、按组分节，空组那一节写明还没有技能。
  await page.locator(".a-left .nav-item", { hasText: "前端调试" }).click();
  await page.locator('.list-section[data-section^="group-"]', { hasText: "这个组还没有技能" }).waitFor({ timeout: 5000 });
  await page.locator(".arrange-seg button", { hasText: "按集合" }).click();
});

await step("同名新建组自动加 #2", async () => {
  await page.locator(".a-left .nav-sec", { hasText: "组" }).locator("button[title='新建组']").click();
  await modal().locator('[data-slot="input"]').fill("前端调试");
  await btn(modal(), "创建").click();
  await toast("前端调试#2");
  await settle();
});

await step("详情：加入分组 / 新建组并加入 / 移出", async () => {
  await openDrawer("alpha");
  await drawer().locator("select.chip-add").selectOption({ label: "前端调试" });
  await toast("已把「alpha」加入「前端调试」");
  await settle();
  assert((await drawer().locator('[data-slot="chip"]', { hasText: "前端调试" }).count()) >= 1, "应显示组 chip");
  await drawer().locator("select.chip-add").selectOption({ label: "新建组…" });
  await modal().locator('[data-slot="input"]').fill("文档处理");
  await btn(modal(), "创建").click();
  await settle();
  assert((await drawer().locator('[data-slot="chip"]', { hasText: "文档处理" }).count()) === 1, "新建组并加入");
  await drawer().locator('[data-slot="chip"]', { hasText: "文档处理" }).locator("button").click();
  await toast("移出「文档处理」");
  await settle();
  assert((await drawer().locator('[data-slot="chip"]', { hasText: "文档处理" }).count()) === 0, "应已移出");
});

await step("重命名组与删除组(左栏悬停按钮)", async () => {
  await closeDrawer();
  const row = page.locator(".a-left .nav-item", { hasText: "前端调试#2" });
  await row.hover();
  await row.locator(".row-actions button[title='重命名']").click();
  await modal().locator('[data-slot="input"]').fill("临时组");
  await btn(modal(), "重命名").click();
  await toast("已重命名为「临时组」");
  await settle();
  const row2 = page.locator(".a-left .nav-item", { hasText: "临时组" });
  await row2.hover();
  await row2.locator(".row-actions button[title='删除组']").click();
  await btn(modal(), "删除组").click();
  await toast("已删除组");
  await settle();
  assert((await page.locator(".a-left .nav-item", { hasText: "临时组" }).count()) === 0, "组应已删除");
});

// ============ 项目 ============
group("projects", []);
await step("登记项目 proj-a / proj-b", async () => {
  for (const p of ["proj-a", "proj-b"]) {
    await page.locator(".a-right .nav-sec button[title='登记项目']").click();
    await modal().locator('[data-slot="input"]').fill(`${HOME}/code/${p}`);
    await btn(modal(), "登记").click();
    await toast("已登记项目");
    await settle();
  }
  assert((await page.locator(".a-right .nav-item.proj").count()) === 2, "应有 2 个项目");
});

await step("重复登记同一项目报错", async () => {
  await page.locator(".a-right .nav-sec button[title='登记项目']").click();
  await modal().locator('[data-slot="input"]').fill(`${HOME}/code/proj-a`);
  await btn(modal(), "登记").click();
  await toast("已经存在", "error");
  await modal().getByRole("button", { name: "取消" }).click();
});

await step("登记项目后：一次确认入库项目里不是库装的技能，项目仓库里的默认不勾;确认前清空认出的来源;之后在作用域节标题、项目页摘要上再全部入库，确认里按来源整批勾选", async () => {
  const projC = path.join(HOME, "code", "team-proj");
  const dir = path.join(projC, ".claude", "skills");
  const docs = { "team-rules": "committed by the team", "proj-notes": "my project notes", "locked-tool": "installed by the lock file", "lint-rules": "also in the lock file" };
  for (const [name, description] of Object.entries(docs)) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\n---\n`);
  }
  // skills-lock.json 提交在仓库里，技能文件夹本身没提交;记下的来源已经不在了。
  const locked = { source: "./vendor/missing", sourceType: "local", computedHash: "abc" };
  fs.writeFileSync(path.join(projC, "skills-lock.json"), JSON.stringify({ version: 1, skills: { "locked-tool": locked, "lint-rules": locked } }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "-C", projC, ...args]);
  git("init", "-q", "-b", "main");
  git("add", "-f", ".claude/skills/team-rules", "skills-lock.json");
  git("commit", "-qm", "team");
  const disk = () => Object.keys(docs).map((n) => fs.readFileSync(path.join(dir, n, "SKILL.md"), "utf8"));
  const before = disk();
  const row = (name) => modal().locator('[data-slot="list-row"]', { has: page.locator(".fetch-unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  const checked = (name) => row(name).locator('input[type="checkbox"]').isChecked();
  try {
    await page.locator(".a-right .nav-sec button[title='登记项目']").click();
    await modal().locator('[data-slot="input"]').fill(projC);
    await btn(modal(), "登记").click();
    await toast("已登记项目");
    await modal().locator(".fetch-unmanaged-lead", { hasText: "在项目「team-proj」里发现 4 个不是库装的技能" }).waitFor({ timeout: 15000 });
    assert(!(await modal().textContent()).includes("登记项目时再接"), "登记项目时不再说之后再接");
    assert(!(await checked("team-rules")) && (await row("team-rules").textContent()).includes("在项目仓库里"), "提交在项目仓库里的默认不勾");
    assert(!(await checked("locked-tool")) && (await row("locked-tool").textContent()).includes("记在 skills-lock.json 里"), "skills-lock.json 记的默认不勾");
    assert(await checked("proj-notes"), "自己的默认勾上");
    assert((await modal().locator(".fetch-unmanaged-team").count()) === 0, "没勾项目仓库里的就不提醒");
    // 勾上归项目仓库管的，才写清之后在 app 里更新会改动项目仓库里的文件。
    await row("locked-tool").click();
    assert((await modal().locator(".fetch-unmanaged-team").textContent()).includes("「locked-tool」归项目仓库管。之后在 app 里更新它，会改动项目仓库里的文件"), "勾上一项时提醒里说「它」");
    await row("lint-rules").click();
    assert((await modal().locator(".fetch-unmanaged-team").textContent()).includes("「lint-rules」「locked-tool」归项目仓库管。之后在 app 里更新它们"), "勾上几项时说「它们」");
    await row("lint-rules").click();
    await page.screenshot({ path: path.join(SHOTS, "register-project-fetch.png") });
    // 记下的来源已经不在了：确认前清空来源，作为没有来源的技能入库。
    await row("locked-tool").locator(".fetch-unmanaged-edit").click();
    assert.equal(await modal().locator(".fetch-unmanaged-source").inputValue(), path.join(fs.realpathSync(projC), "vendor", "missing"), "来源链接预填记下的来源");
    await modal().locator(".fetch-unmanaged-source").fill("");
    assert.equal(await row("locked-tool").locator(".fetch-unmanaged-changed").textContent(), "改为没有来源", "清空后写明没有来源");
    await btn(modal(), "入库 2 个").click();
    await toast("已入库 2 个技能");
    await settle();
    await card("proj-notes").waitFor();
    await openDrawer("locked-tool");
    assert((await drawer().locator(".meta").textContent()).includes("没有来源"), "清空来源后是没有来源的技能");
    await closeDrawer();
    assert((await card("team-rules").count()) === 0, "没勾的不入库");
    assert.deepStrictEqual(disk(), before, "入库时磁盘上什么都没动");
    // 没入库的 lint-rules 记在 skills-lock.json 里:卡片上和确认列表一样标出来。
    await selectScope("Claude Code", "team-proj");
    const lint = page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: /^lint-rules$/ }) });
    await lint.waitFor();
    assert.equal(await lint.locator(".unmanaged-state").textContent(), "记在 skills-lock.json 里", "最后一列写出记在 skills-lock.json 里");
    // 搜索时节里只列搜到的，节标题上不放整个作用域的「全部入库…」。
    await page.getByPlaceholder("搜索技能").fill("lint");
    await page.locator(".unmanaged-row", { hasText: "team-rules" }).waitFor({ state: "detached" });
    assert.equal(await btn(unmanagedHead(), "全部入库…").count(), 0, "搜索时不放全部入库");
    await page.getByPlaceholder("搜索技能").fill("");
    // 只剩归项目仓库管的，节标题上照样能一次入库：确认里默认不勾，来源标题上一次勾上那一批(提醒照常写出)，再点一次全部取消。
    await btn(unmanagedHead(), "全部入库…").click();
    await modal().locator(".fetch-unmanaged-lead", { hasText: "发现 2 个不是库装的技能" }).waitFor({ timeout: 15000 });
    assert(!(await checked("lint-rules")) && !(await checked("team-rules")), "归项目仓库管的默认不勾");
    const lockGroup = modal().locator(".fetch-unmanaged-group", { has: page.locator(".fetch-unmanaged-name", { hasText: /^lint-rules$/ }) });
    const toggle = lockGroup.locator(".fetch-unmanaged-group-toggle");
    assert(!(await toggle.isChecked()), "组里一个都没勾时组标题不勾");
    await toggle.click();
    assert((await checked("lint-rules")) && !(await checked("team-rules")), "组标题只勾上这一组");
    assert((await modal().locator(".fetch-unmanaged-team").textContent()).includes("「lint-rules」归项目仓库管"), "整组勾上时照常提醒");
    assert.equal(await btn(modal(), "入库 1 个").count(), 1, "确认按钮数上整组勾上的");
    await page.screenshot({ path: path.join(SHOTS, "fetch-unmanaged-group-toggle.png") });
    await toggle.click();
    assert(!(await checked("lint-rules")), "再点一次整组取消");
    await btn(modal(), "先不入库").click();
    // 项目页顶部写出项目里有几个不在技能库里，也能一次入库，范围是各 Agent 在这个项目里。
    await page.locator(".a-right .nav-item.proj", { hasText: "team-proj" }).click();
    await page.locator('.a-list[data-page="project"]').waitFor();
    const sum = page.locator(".a-list .a-scope-sum");
    assert((await sum.textContent()).includes("2 不在技能库里"), `项目摘要写出不在技能库里的个数:${await sum.textContent()}`);
    await page.screenshot({ path: path.join(SHOTS, "project-fetch-all.png") });
    await btn(sum, "全部入库…").click();
    await modal().locator(".fetch-unmanaged-lead", { hasText: "在项目「team-proj」里发现 2 个不是库装的技能" }).waitFor({ timeout: 15000 });
    await btn(modal(), "先不入库").click();
    await clearScope();
  } finally {
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
    for (const n of ["proj-notes", "locked-tool"]) {
      if ((await card(n).count()) === 0) continue;
      await openDrawer(n);
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    const projRow = page.locator(".a-right .nav-item.proj", { hasText: "team-proj" });
    if (await projRow.count()) {
      await projRow.hover();
      await projRow.locator(".row-actions button[title='注销项目']").click();
      await btn(modal(), "注销").click();
      await toast("已注销项目");
      await settle();
    }
    fs.rmSync(projC, { recursive: true, force: true });
  }
});

await step("入库技能里随时可以把各 Agent 全局和已登记项目里不是库装的技能一次入库，磁盘不动;都交给 app 管了时只提示", async () => {
  const entry = () => btn(modal(), "从 Agent 目录入库…");
  await openFetch();
  await entry().click();
  await toast("各 Agent 目录里的技能都已经交给 app 管了");
  assert.equal(await modal().locator('[data-slot="dialog-title"]', { hasText: "入库技能" }).count(), 1, "没有可入库的时留在入库技能里");
  await btn(modal(), "取消").click();

  const folders = [path.join(HOME, ".claude", "skills", "anywhere-global"), path.join(HOME, "code", "proj-b", ".claude", "skills", "anywhere-proj")];
  for (const dir of folders) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${path.basename(dir)}\ndescription: "copied by hand"\n---\n`);
  }
  const disk = () => folders.map((dir) => fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"));
  const before = disk();
  try {
    // 读的时候不能入库预览;读回来之前关掉入库技能，结果不再打开确认。
    const hold = await holdCall(methodID("PlanFetchUnmanaged"));
    try {
      await openFetch();
      await modal().locator('[data-slot="input"]').first().fill(SK);
      await entry().click();
      await hold.requested();
      assert(await btn(modal(), "入库预览").isDisabled(), "读 Agent 目录的时候不能入库预览");
      await btn(modal(), "取消").click();
      await hold.release();
      await modal().waitFor({ state: "detached" });
      assert.equal(await page.locator('[data-slot="dialog-title"]', { hasText: "把你在用的技能交给 app 管" }).count(), 0, "关掉之后读回来的结果不再打开确认");
    } finally {
      await hold.close();
    }

    await openFetch();
    await entry().click();
    await modal().locator(".fetch-unmanaged-lead", { hasText: "在各 Agent 的全局目录和 2 个项目里发现 2 个不是库装的技能" }).waitFor();
    await page.locator('[data-slot="dialog-title"]', { hasText: /^入库技能$/ }).waitFor({ state: "detached" });
    for (const [name, where] of [["anywhere-global", "Claude Code · 全局"], ["anywhere-proj", "Claude Code · proj-b"]]) {
      const row = modal().locator('[data-slot="list-row"]', { has: page.locator(".fetch-unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
      assert(await row.locator('input[type="checkbox"]').isChecked(), `${name} 默认勾上`);
      assert((await row.textContent()).includes(where), `${name} 写明在哪里:${await row.textContent()}`);
    }
    await page.screenshot({ path: path.join(SHOTS, "fetch-unmanaged-everywhere.png") });
    await btn(modal(), "入库 2 个").click();
    await toast("已入库 2 个技能");
    await settle();
    await card("anywhere-global").waitFor();
    await card("anywhere-proj").waitFor();
    assert.deepStrictEqual(disk(), before, "入库时磁盘上什么都没动");
  } finally {
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
    for (const n of ["anywhere-global", "anywhere-proj"]) {
      if ((await card(n).count()) === 0) continue;
      await openDrawer(n);
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true });
    await refocus();
    await settle();
  }
});

// ============ 安装 ============
let claudeGlobal;
group("install", ["groups", "projects"]);
await step("详情：安装到 Claude Code 全局，并落盘", async () => {
  await openDrawer("alpha");
  const d = drawer();
  await d.locator(".install-to select").nth(0).selectOption("0");
  await pickAgents(d, ["claude-code"]);
  await btn(d, "安装").click();
  await toast("已安装「alpha」");
  await settle();
  assert((await d.locator(".scope-table tbody tr", { hasText: "Claude Code · 全局" }).count()) === 1, "安装表应有该行");
  // 安装表里显示的是技能文件夹，它的上一级是 Agent 目录。
  const folder = (await d.locator(".scope-table tbody tr", { hasText: "Claude Code · 全局" }).locator(".font-mono").textContent()).replace(/^~/, HOME);
  claudeGlobal = path.dirname(folder);
  assert(fs.existsSync(path.join(claudeGlobal, "alpha", "SKILL.md")), `磁盘上应有 ${claudeGlobal}/alpha`);
  assert(fs.statSync(path.join(claudeGlobal, "alpha", "scripts", "run.sh")).mode & 0o100, "run.sh 应保持可执行");
});

await step("右栏点作用域打开作用域页，开关安装 beta", async () => {
  await closeDrawer();
  await selectScope("Codex");
  assert((await page.locator(".scope-sees", { hasText: "Codex 全局目录里有" }).count()) === 1, "摘要标题应写 Codex 全局");
  assert.equal(await page.locator(".tb-crumb b").count(), 0, "顶栏不重复写作用域");
  await card("beta").locator('[role="switch"]').click();
  await toast("已安装「beta」到 Codex · 全局");
  await settle();
  assert((await card("beta").locator('[role="switch"][aria-checked="true"]').count()) === 1, "开关应打开");
  const dir = await scopeDir();
  assert(fs.existsSync(path.join(dir, "beta", "SKILL.md")), `磁盘上应有 ${dir}/beta`);
});

await step("作用域页：上面按存在方式分节(无顶部分节切换)，下面是库里没装在这里的(可独立切换按集合/按组)", async () => {
  assert.equal(await page.locator(".arrange-seg").count(), 0, "作用域页顶部不再放技能库页的按集合/按组切换");
  const direct = page.locator('.a-list .in-use > .list-section[data-section$=":scope-direct"]');
  assert.equal(await direct.locator(".section-name").textContent(), "直接安装", "单独安装的技能归入「直接安装」节");
  const above = page.locator('.a-list .in-use > .list-section .skill-row');
  assert.deepStrictEqual(await above.evaluateAll((rows) => rows.map((r) => r.dataset.name)), ["beta"], "上面那块只有装在这里的 beta");
  assert.equal(await above.locator('[role="switch"][aria-checked="true"]').count(), 1, "上面那块的开关都开着");
  const below = page.locator(".a-list .not-here .skill-row");
  assert((await below.count()) >= 2, "下面那块列出库里没装在这里的");
  assert.equal(await below.locator('[role="switch"][aria-checked="true"]').count(), 0, "下面那块的开关都关着");
  assert.equal(await below.filter({ hasText: /^beta/ }).count(), 0, "beta 不在下面那块");
  assert((await page.locator(".a-list .not-here .list-section[data-section*=\":not-here:collection-\"]").count()) >= 1, "下面那块默认按集合分节");
  // 下面那块自己的按集合/按组切换只影响下面那块，不改变上面的存在方式分节。
  await page.locator(".not-here-arrange-seg button", { hasText: "按组" }).click();
  assert((await page.locator(".a-list .not-here .list-section[data-section*=\":not-here:group-\"]").count()) >= 1, "下面那块可独立切到按组分节");
  assert.equal(await direct.count(), 1, "切下面那块不影响上面按存在方式分节");
  await page.locator(".not-here-arrange-seg button", { hasText: "按集合" }).click();
  assert((await page.locator(".scope-sees").textContent()).includes("Codex 全局目录里有 1 个技能"), "摘要写出全局目录里有几个");
  // 下面那块默认折成一行，写出个数;展开状态按作用域记着。
  await page.locator(".a-list .not-here-fold").click();
  await idle();
  assert.match(await page.locator(".a-list .not-here-fold").textContent(), /^技能库里还有 \d+ 个，没装到这里：/, "折起来时写出个数和名字");
  assert.equal(await below.count(), 0, "折起来后不列出");
  await showNotHere();
});

await step("组安装(摘要里的组开关)→ 已组安装的组节 → 卸载组安装", async () => {
  await page.locator(".gchip", { hasText: "前端调试" }).click();
  await toast("已把「前端调试」组安装到");
  await settle();
  const groupSec = page.locator('.a-list .in-use > .list-section[data-section*=":scope-group-"]', { has: page.locator(".section-name", { hasText: /^前端调试$/ }) });
  assert.equal(await groupSec.count(), 1, "本作用域已组安装的组自成一节");
  assert.equal(await groupSec.locator('.skill-row[data-name="alpha"]').count(), 1, "alpha 在「前端调试」组节里");
  assert.equal(await groupSec.locator('.skill-row[data-name="alpha"] .skill-state').count(), 0, "在组节里不再每行重复写随这个组安装");
  assert((await page.locator('.gchip[data-state="on"]', { hasText: "前端调试" }).count()) === 1, "组开关应为 on");
  // 只随组安装：开关开着(Agent 在用),点了不改安装，说明怎样在这里不用它。
  const sw = groupSec.locator('.skill-row[data-name="alpha"] [role="switch"]');
  assert.equal(await sw.getAttribute("aria-checked"), "true", "随组安装的开关应开着");
  await sw.click();
  await toast("「alpha」随「前端调试」安装。要在这里不用它");
  assert.equal(await sw.getAttribute("aria-checked"), "true", "点了不改安装");
  // 卸载整组的组安装一点就生效，容易误点：总是先确认，写出会从这里卸载几个（组节标题上也能直接卸载）。
  await groupSec.locator(".scope-group-uninstall").click();
  await modal().getByText("只随这个组装的技能会从").waitFor();
  await btn(modal(), "卸载").click();
  await toast("已卸载「前端调试」");
  await settle();
  assert.equal(await groupSec.count(), 0, "卸载组安装后该组节消失");
  assert.equal(await card("alpha").locator('[role="switch"]').getAttribute("aria-checked"), "false", "卸载后 alpha 应未安装");
});

await step("卡片开关卸载直接安装", async () => {
  await card("beta").locator('[role="switch"]').click();
  await toast("已卸载「beta」");
  await settle();
  const dir = await scopeDir();
  assert(!fs.existsSync(path.join(dir, "beta")), "撤掉最后一个安装后文件夹应移除");
});

await step("安装到项目作用域(右栏项目展开 → 检测到的 Agent 直接列出 → 选中)", async () => {
  await clearScope();
  await page.locator(".a-right .nav-item.proj", { hasText: "proj-a" }).locator(".proj-toggle").click();
  assert((await page.locator(".a-right .nav-item.more").count()) === 0, "检测到的 Agent 应直接列出，不折进其他");
  await page.locator(".a-right .nav-item.sub", { hasText: "Claude Code" }).nth(1).click();
  await settle();
  assert((await page.locator(".scope-sees", { hasText: "在 proj-a 的目录里有" }).count()) === 1, "摘要标题应写 proj-a");
  assert((await page.locator(".a-list .skill-row", { has: page.locator('[role="switch"][aria-checked="true"]') }).count()) === 0, "该作用域还没有安装，开关都应关着");
  await showNotHere();
  await card("gamma").locator('[role="switch"]').click();
  await toast("已安装「gamma」");
  await settle();
  const dir = await scopeDir();
  // macOS 上 /tmp 是 /private/tmp 的软链接，登记时路径被规范化。
  assert(fs.realpathSync(dir).startsWith(fs.realpathSync(`${HOME}/code/proj-a`)), `项目目录应在 proj-a 下:${dir}`);
  assert(fs.existsSync(path.join(dir, "gamma", "SKILL.md")), "项目里应有 gamma");
});

await step("未记录的外来文件夹：安装计划发现后询问覆盖", async () => {
  const dir = await scopeDir();
  fs.mkdirSync(path.join(dir, "beta"), { recursive: true });
  fs.writeFileSync(path.join(dir, "beta", "note.txt"), "hand made");
  await card("beta").locator('[role="switch"]').click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "目标已有同名文件夹" }).waitFor();
  await btn(modal(), "覆盖并安装").click();
  await toast("已安装「beta」");
  await settle();
  assert(fs.existsSync(path.join(dir, "beta", "SKILL.md")) && !fs.existsSync(path.join(dir, "beta", "note.txt")), "应已覆盖");
});

await step("作用域页上面那块的节只有装在这里的;点项目打开项目页，按 Agent 列出项目里装的技能，箭头只展开收起", async () => {
  await selectScope("Claude Code", "proj-a");
  const sections = page.locator('.a-list .in-use > .list-section[data-section$=":scope-direct"]');
  assert.equal(await sections.count(), 1, "上面那块有直接安装一节");
  for (const sec of await sections.all()) {
    const rows = await sec.locator(".skill-row").count();
    assert.equal(await sec.locator('.skill-row [role="switch"][aria-checked="true"]').count(), rows, "上面那块的节里都是装在这里的");
  }

  const proj = page.locator(".a-right .nav-item.proj", { hasText: "proj-a" });
  await proj.click();
  await page.locator('.a-list[data-page="project"]').waitFor();
  assert((await page.locator(".project-sum", { hasText: "proj-a 里有" }).count()) === 1, "摘要标题应写 proj-a");
  assert((await proj.getAttribute("aria-expanded")) === "true", "打开项目页时右栏展开这个项目");
  const claude = page.locator('.a-list[data-page="project"] .list-section', { has: page.locator(".section-name", { hasText: /^Claude Code$/ }) });
  for (const name of ["beta", "gamma"]) {
    const row = claude.locator(".skill-row", { has: page.locator(".skill-name", { hasText: new RegExp(`^${name}$`) }) });
    assert((await row.locator('[role="switch"][aria-checked="true"]').count()) === 1, `Claude Code 一节应列出装着的 ${name}`);
  }
  assert((await page.locator('.a-list[data-page="project"] [role="switch"][aria-checked="false"]').count()) === 0, "项目页只列装着的技能");

  await btn(claude, "打开作用域").click();
  await page.locator('.a-list[data-page="scope"]').waitFor();
  assert((await page.locator(".scope-sees", { hasText: "Claude Code 在 proj-a 的目录里有" }).count()) === 1, "打开作用域应到 Claude Code · proj-a");

  await proj.click();
  await page.locator('.a-list[data-page="project"]').waitFor();
  await proj.click();
  await page.locator('.a-list[data-page="all"]').waitFor();
  await proj.locator(".proj-toggle").click();
  assert((await proj.getAttribute("aria-expanded")) === "false", "箭头收起项目");
  assert((await page.locator('.a-list[data-page="all"]').count()) === 1, "箭头不换页");
  await selectScope("Claude Code", "proj-a");
});

// 「装在哪」分成 Agent 名字和其后的「全局」、项目两段：列很窄时先把名字缩没，再截「全局」和项目名;只装在项目里的一行也截断，不溢出到旁边的列。
await step("技能库页「装在哪」列很窄时：先截 Agent 名字，留住「全局」和项目名，不溢出到旁边的列", async () => {
  await clearScope();
  await settle();
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll(".skill-where")].map((where) => {
      const spans = [...where.querySelectorAll(":scope > span")];
      const level = spans[spans.length - 1];
      const at = (width) => {
        where.style.flex = "none";
        where.style.width = `${width}px`;
        const inside = level.getBoundingClientRect().right <= where.getBoundingClientRect().right + 0.5;
        const whole = level.scrollWidth <= level.clientWidth + 0.5;
        return { inside, whole };
      };
      const roomy = at(level.scrollWidth + 12);
      const tight = at(8);
      where.style.flex = where.style.width = "";
      return { text: where.textContent, agents: spans.length > 1, roomy, tight };
    }),
  );
  assert(rows.some((r) => r.agents && r.text.includes(" 全局")), `应有一行写 Agent 名字和「全局」:${JSON.stringify(rows)}`);
  for (const r of rows) {
    assert(r.tight.inside, `列很窄时也不溢出:${r.text}`);
    if (r.agents) assert(r.roomy.whole, `只够放下「全局」和项目时，名字缩没、它们完整显示:${r.text}`);
  }
  await selectScope("Claude Code", "proj-a");
});

// ============ 未纳管技能 ============
group("unmanaged", ["install"]);
await step("未纳管技能：作用域里列出不是库装的技能(符号链接、项目仓库里的),只能在 Finder 中显示", async () => {
  // npx skills 的布局：真实文件夹在 ~/.agents/skills(Codex 全局),Claude Code 全局里是指过去的符号链接。
  const real = path.join(HOME, ".agents", "skills", "npx-tool");
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, "SKILL.md"), '---\nname: npx-tool\ndescription: "installed by npx skills"\n---\n');
  const link = path.join(claudeGlobal, "npx-tool");
  fs.symlinkSync(path.join("..", "..", ".agents", "skills", "npx-tool"), link);
  // proj-b 是 git 仓库：team-skill 已提交，my-draft 只在工作区。
  const projB = path.join(HOME, "code", "proj-b");
  const git = (...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "-C", projB, ...args]);
  for (const [name, description] of [["team-skill", "committed by the team"], ["my-draft", "not committed"]]) {
    fs.mkdirSync(path.join(projB, ".claude", "skills", name), { recursive: true });
    fs.writeFileSync(path.join(projB, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\n---\n`);
  }
  git("init", "-q", "-b", "main");
  git("add", ".claude/skills/team-skill");
  git("commit", "-qm", "team");
  await refocus();
  await settle();

  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  const reveals = recordReveals();
  try {
    await selectScope("Claude Code");
    const npx = unmanaged("npx-tool");
    await npx.waitFor();
    assert((await card("alpha").count()) === 1, "库装的 alpha 照常列出");
    assert.equal(await page.locator('[data-section="scope-unmanaged"] .section-name').textContent(), "不在技能库里", "未纳管技能那一节叫不在技能库里");
    assert.equal(await npx.locator(".unmanaged-state").count(), 0, "节标题已经写了不在技能库里，最后一列不再写");
    assert.deepStrictEqual(await npx.locator(".fetch-unmanaged").allTextContents(), ["入库"], "行首是入库按钮，行尾没有另一个入库");
    assert.equal(await npx.locator('[role="switch"], [data-slot="switch-mark"]').count(), 0, "不在技能库里的没有开关");
    const foot = await npx.locator(".unmanaged-status").textContent();
    assert(foot.startsWith("符号链接 → ") && foot.includes(shownPath(real)), `应写出符号链接指向哪里:${foot}`);
    assert((await npx.getByRole("button").allTextContents()).join() === "入库,在 Finder 中显示", "只有入库与在 Finder 中显示，没有删除");
    assert((await page.locator(".a-scope-sum .stat", { hasText: "不在技能库里" }).textContent()).includes("1"), "摘要应数出 1 个不在技能库里");
    await page.screenshot({ path: path.join(SHOTS, "unmanaged-claude-global.png") });
    await btn(npx, "在 Finder 中显示").click();
    await idle();
    assert.deepStrictEqual(reveals.paths, [link], "在 Finder 中显示的是符号链接本身");

    await selectScope("Codex");
    await unmanaged("npx-tool").waitFor();
    assert((await unmanaged("npx-tool").locator(".unmanaged-status", { hasText: "符号链接" }).count()) === 0, "真实文件夹不标符号链接");

    await selectScope("Claude Code", "proj-b");
    await unmanaged("team-skill").waitFor();
    assert.equal(await unmanaged("team-skill").locator(".unmanaged-state").textContent(), "在项目仓库里", "已提交的写在项目仓库里");
    assert.equal(await unmanaged("my-draft").locator(".unmanaged-state").count(), 0, "没提交的不写");
    await page.screenshot({ path: path.join(SHOTS, "unmanaged-project.png") });

    // 搜索同样作用于未纳管技能。
    await page.getByPlaceholder("搜索技能").fill("draft");
    await idle();
    assert((await page.locator(".unmanaged-row").count()) === 1, "搜索应只剩 my-draft");
    await page.getByPlaceholder("搜索技能").fill("");
  } finally {
    reveals.stop();
    await selectScope("Claude Code", "proj-a");
    // 选中 proj-b 的作用域时右栏展开了它，收回去，后面的拖放步骤要从折叠的 proj-b 开始。
    const projRow = page.locator(".a-right .nav-item.proj", { hasText: "proj-b" });
    if ((await projRow.getAttribute("aria-expanded")) === "true") await projRow.locator(".proj-toggle").click();
  }
  assert(fs.lstatSync(link).isSymbolicLink() && fs.existsSync(path.join(projB, ".claude", "skills", "my-draft", "SKILL.md")), "磁盘上什么都没动");
});

await step("未纳管技能入库：磁盘不动，成为没有来源的技能;内容一致的自动记为安装;项目仓库里的也能入库", async () => {
  const real = path.join(HOME, ".agents", "skills", "npx-tool");
  const link = path.join(claudeGlobal, "npx-tool");
  const team = path.join(HOME, "code", "proj-b", ".claude", "skills", "team-skill", "SKILL.md");
  const before = [fs.readlinkSync(link), fs.readFileSync(path.join(real, "SKILL.md"), "utf8"), fs.readFileSync(team, "utf8")];
  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  try {
    await selectScope("Claude Code");
    await btn(unmanaged("npx-tool"), "入库").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「npx-tool」" }).waitFor();
    const text = await modal().textContent();
    assert(text.includes("入库就是把它交给 app 管") && text.includes("更新到作者的新版时，app 会认出来") && text.includes("app 会把它报为被手动改过"), `确认时应写清由谁管:${text}`);
    assert(!text.includes("项目仓库"), "不在项目仓库里的不提仓库");
    assert(text.includes("Codex · 全局 里是同一个文件夹"), `链接指向的另一处一起记下，确认时说出来:${text}`);
    await btn(modal(), "入库").click();
    await toast("已入库「npx-tool」，文件夹原样没动");
    assert.equal(await page.locator('[data-slot="toast"][data-state="open"] button', { hasText: "装到别处…" }).count(), 1, "提示里给装到别处…");
    // 它那一行换成库里技能的一行：在上面那块、开关开着，闪一下。
    await page.locator('.in-use .skill-row[data-name="npx-tool"][data-flash]').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('.in-use .skill-row[data-name="npx-tool"] [role="switch"][aria-checked="true"]').count(), 1, "入库后开关开着");
    await settle();
    await card("npx-tool").waitFor();
    assert((await unmanaged("npx-tool").count()) === 0, "入库后不再是未纳管技能");
    assert((await card("npx-tool").textContent()).includes("没有来源"), "卡片上应写没有来源");
    await openDrawer("npx-tool");
    const meta = await drawer().locator(".meta").textContent();
    assert(meta.includes("没有来源") && !meta.includes("检查更新") && !meta.includes("来源版本"), `没有来源的技能不检查更新:${meta}`);
    assert((await btn(drawer(), "更新").count()) === 0 && (await btn(drawer(), "重新读取").count()) === 0, "没有更新与重新读取");
    const row = drawer().locator(".scope-table tbody tr", { hasText: "Claude Code" });
    assert((await row.locator('[data-slot="badge"]', { hasText: "最新" }).count()) === 1, "入库的这一处巡检为最新");
    await closeDrawer();

    // Codex 全局里是链接指向的真实文件夹，是同一个文件夹：入库时一起记为装在 Codex 那里，不用在 Codex 再入库一次。
    await selectScope("Codex");
    assert((await unmanaged("npx-tool").count()) === 0, "同一个文件夹不再列在不在技能库里");
    const copy = page.locator('.in-use .skill-row[data-name="npx-tool"]');
    assert.equal(await copy.locator('[role="switch"][aria-checked="true"]').count(), 1, "Codex 里已经是装着的库里的技能");
    assert.equal(await copy.locator(".take-over").count(), 0, "不用再入库");
    // 另一个文件夹、内容一样的副本入库时不连带记下，但它和库里的一样：app 看到它时自动记为装在那里，不用入库，文件夹原样不动。
    const separate = path.join(HOME, "code", "proj-b", ".agents", "skills", "npx-tool");
    fs.cpSync(real, separate, { recursive: true });
    try {
      await refocus();
      await settle();
      await selectScope("Codex", "proj-b");
      const twin = page.locator('.in-use .skill-row[data-name="npx-tool"]');
      assert.equal(await twin.locator('[role="switch"][aria-checked="true"]').count(), 1, "内容一致的副本自动记为装着");
      assert.equal(await twin.locator(".take-over").count(), 0, "不用再入库");
      assert.equal(await twin.locator(".identical-state").count(), 0, "不再写已在库里、待入库");
      assert.equal(fs.readFileSync(path.join(separate, "SKILL.md"), "utf8"), before[1], "自动纳入不改文件夹");
      await twin.locator('[role="switch"]').click();
      await toast("已卸载「npx-tool」");
    } finally {
      fs.rmSync(separate, { recursive: true, force: true });
      await refocus();
      await settle();
    }

    await selectScope("Claude Code", "proj-b");
    await btn(unmanaged("team-skill"), "入库").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「team-skill」" }).waitFor();
    assert((await modal().textContent()).includes("之后在 app 里更新它，会改动项目仓库里的文件"), "项目仓库里的应写清会改动仓库");
    await btn(modal(), "入库").click();
    await toast("已入库「team-skill」");
    await settle();
    await card("team-skill").waitFor();
    // 移出库(保留文件夹)后又是未纳管技能;后面的步骤要求 proj-b 里没有 Claude Code 装的技能。
    await openDrawer("team-skill");
    await btn(drawer(), "移除技能").click();
    await modal().locator('[data-slot="choice"]', { hasText: "保留已安装的文件夹" }).click();
    await btn(modal(), "移除").click();
    await toast("已移除");
    await settle();
    await unmanaged("team-skill").waitFor();
  } finally {
    await selectScope("Claude Code", "proj-a");
    const projRow = page.locator(".a-right .nav-item.proj", { hasText: "proj-b" });
    if ((await projRow.getAttribute("aria-expanded")) === "true") await projRow.locator(".proj-toggle").click();
  }
  const after = [fs.readlinkSync(link), fs.readFileSync(path.join(real, "SKILL.md"), "utf8"), fs.readFileSync(team, "utf8")];
  assert.deepStrictEqual(after, before, "入库时磁盘上什么都没动");
  assert(fs.lstatSync(link).isSymbolicLink(), "符号链接还是符号链接");
});

await step("未纳管技能认出来源：npx skills 来源记录里的来源预填可改，入库进集合;和来源不一样的标出可能有你的修改;读不成时留在框里", async () => {
  // npx skills 从本地目录 team-kit 装了 kit-a(和来源一样)与 kit-b(装完被改过);kit-c 没有记录。
  const kit = path.join(HOME, "sources", "team-kit");
  const doc = (name, body) => `---\nname: ${name}\ndescription: "${name} from team-kit"\n---\n${body}\n`;
  for (const name of ["kit-a", "kit-b"]) {
    fs.mkdirSync(path.join(kit, name), { recursive: true });
    fs.writeFileSync(path.join(kit, name, "SKILL.md"), doc(name, "v1"));
  }
  // kit-d 的 SKILL.md 描述是空的，来源记录里有来源。(没有 description 的 SKILL.md 不能入库，见下面 SKILL.md 写错了的那一步。)
  const folders = { "kit-a": doc("kit-a", "v1"), "kit-b": doc("kit-b", "edited"), "kit-c": doc("kit-c", "mine"), "kit-d": '---\nname: kit-d\ndescription: ""\n---\nno description\n' };
  for (const [name, content] of Object.entries(folders)) {
    fs.mkdirSync(path.join(claudeGlobal, name), { recursive: true });
    fs.writeFileSync(path.join(claudeGlobal, name, "SKILL.md"), content);
  }
  const records = { version: 3, skills: Object.fromEntries(["kit-a", "kit-b", "kit-d"].map((name) => [name, { source: kit, sourceType: "local", sourceUrl: kit, skillFolderHash: "" }])) };
  fs.writeFileSync(path.join(HOME, ".agents", ".skill-lock.json"), JSON.stringify(records));
  await refocus();
  await settle();
  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  try {
    await selectScope("Claude Code");
    await unmanaged("kit-a").waitFor();
    assert.equal(await unmanaged("kit-a").locator(".unmanaged-source-label").textContent(), `来自 ${kit}`, "卡片上写出认出的来源");
    // 行首的「入库」要能看全;行高固定，来源不占一行，写在描述的悬停提示里(提示和上面核对的留在 DOM 里的那一份由同一份数据生成)。
    const clipped = (el) => el.evaluate((e) => e.scrollWidth > e.clientWidth + 1);
    assert(!(await clipped(unmanaged("kit-a").locator(".fetch-unmanaged"))), "「入库」没被截断");
    // 每一行一样高：有来源的和没有来源的行高相同。
    const rowHeight = (name) => unmanaged(name).evaluate((e) => e.getBoundingClientRect().height);
    assert.equal(await rowHeight("kit-a"), await rowHeight("kit-c"), "有没有来源，行高都一样");
    await page.screenshot({ path: path.join(SHOTS, "unmanaged-source-label.png") });
    assert((await unmanaged("kit-c").locator(".unmanaged-source-label").count()) === 0, "认不出的不写来源");
    // 没有描述的：描述那一格直接写来源，不留一块悬停不到的空白。
    assert.equal(await unmanaged("kit-d").locator(".unmanaged-desc").textContent(), `来自 ${kit}`, "没有描述时描述那一格写来源");
    assert((await unmanaged("kit-d").locator(".unmanaged-desc").evaluate((e) => e.getBoundingClientRect().height)) > 0, "没有描述的行也有能悬停的地方");

    await btn(unmanaged("kit-a"), "入库").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「kit-a」" }).waitFor();
    assert.equal(await modal().locator(".unmanaged-source").inputValue(), kit, "来源链接预填来源记录里的来源");
    assert((await modal().locator(".unmanaged-source-note").textContent()).startsWith(`以后跟着 ${kit} 检查更新`), "确认时写清以后跟着谁");
    await btn(modal(), "入库").click();
    await toast(`已入库「kit-a」，跟着 ${kit} 检查更新`);
    await settle();
    await card("kit-a").waitFor();
    assert(!(await card("kit-a").textContent()).includes("没有来源"), "进了来源的集合");

    // 和来源里的不一样，又说不清是不是改过:照样进集合，版本历史里标出可能有你的修改。
    await btn(unmanaged("kit-b"), "入库").click();
    await btn(modal(), "入库").click();
    await toast(`已入库「kit-b」，跟着 ${kit} 检查更新`);
    await settle();
    await openDrawer("kit-b");
    assert((await drawer().locator(".versions").textContent()).includes("入库时和来源里的不一样，可能有你的修改"), "版本历史标出可能有你的修改");
    await closeDrawer();

    // 用户给的来源读不成：留在框里说明原因;清空来源链接后作为没有来源的技能入库。
    await btn(unmanaged("kit-c"), "入库").click();
    await modal().locator(".unmanaged-source").fill(path.join(HOME, "sources", "missing"));
    await btn(modal(), "入库").click();
    await modal().locator(".unmanaged-error").waitFor();
    assert((await modal().locator(".unmanaged-error").textContent()).includes("清空来源链接"), "读不成时告诉用户能清空来源");
    await modal().locator(".unmanaged-source").fill("");
    assert((await modal().locator(".unmanaged-source-note").textContent()).startsWith("没有来源"), "清空后写明没有来源");
    await btn(modal(), "入库").click();
    await toast("已入库「kit-c」");
    await settle();
    assert((await card("kit-c").textContent()).includes("没有来源"), "清空来源后是没有来源的技能");
    assert.equal(fs.readFileSync(path.join(claudeGlobal, "kit-b", "SKILL.md"), "utf8"), folders["kit-b"], "入库时磁盘上什么都没动");
  } finally {
    // 后面的步骤不认这几个技能：连同文件夹移除，来源记录也删掉。
    for (const name of ["kit-a", "kit-b", "kit-c"]) {
      if ((await card(name).count()) === 0) continue;
      await openDrawer(name);
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    for (const name of ["kit-a", "kit-b", "kit-c", "kit-d"]) fs.rmSync(path.join(claudeGlobal, name), { recursive: true, force: true });
    fs.rmSync(path.join(HOME, ".agents", ".skill-lock.json"), { force: true });
    await refocus();
    await settle();
    await selectScope("Claude Code", "proj-a");
  }
});

await step("SKILL.md 写错了的未纳管技能：作用域里就说明不能入库、哪一行写错了，全部入库里原因写全", async () => {
  const folder = path.join(claudeGlobal, "broken-yaml");
  const fine = path.join(claudeGlobal, "fine-skill");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: broken-yaml\ndescription: Use when: something breaks\n---\n# broken\n");
  const row = page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: /^broken-yaml$/ }) });
  try {
    await refocus();
    await settle();
    await selectScope("Claude Code");
    await row.waitFor();
    assert.equal(await row.locator(".fetch-unmanaged").count(), 0, "不能入库的不给「入库」");
    assert.equal(await row.locator(".cannot-fetch").count(), 1, "行首标出不能入库");
    const reason = await row.locator(".unmanaged-invalid").textContent();
    assert(reason.includes("SKILL.md 第 3 行") && reason.includes("加上引号"), `写出哪一行写错了、怎样改:${reason}`);
    // 只剩写错了的时候不给「全部入库…」:点开也是 0 个能入库。
    assert.equal(await page.locator(".fetch-all-unmanaged").count(), 0, "没有能入库的就没有全部入库");
    fs.mkdirSync(fine, { recursive: true });
    fs.writeFileSync(path.join(fine, "SKILL.md"), "---\nname: fine-skill\ndescription: a skill that can be fetched\n---\n# fine\n");
    await refocus();
    await settle();
    await page.locator(".fetch-all-unmanaged").first().click();
    const unusable = modal().locator(".fetch-unmanaged-unusable");
    await unusable.locator("summary").click();
    const text = await unusable.locator(".unusable-reason").textContent();
    assert(text.includes("SKILL.md 第 3 行") && !text.includes("mapping values") && !text.includes(folder), `全部入库里原因是看得懂的说明、不带路径:${text}`);
    await page.keyboard.press("Escape");
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(fine, { recursive: true, force: true });
    await refocus();
    await settle();
  }
});

await step("[离线] 未纳管技能在 skills.sh 上找来源：认不出来源的按名字搜，内容大部分相同的写出来源、入库确认里预填", async () => {
  // run.sh 把 skills.sh 与 skills.e2e.test 指到本地：搜索结果里的 found-a、found-b 都来自 skills.e2e.test。
  // found-a 和站点里的一样;found-b 只是同名，内容是自己写的。
  const site = "https://skills.e2e.test";
  const folders = {
    "found-a": `---\nname: found-a\ndescription: "found-a from skills.e2e.test"\n---\n\n# found-a\n\n- one\n- two\n- three\n`,
    "found-b": `---\nname: found-b\ndescription: "my own found-b"\n---\n\n# mine\n\n- a\n- b\n- c\n- d\n`,
  };
  for (const [name, content] of Object.entries(folders)) {
    fs.mkdirSync(path.join(claudeGlobal, name), { recursive: true });
    fs.writeFileSync(path.join(claudeGlobal, name, "SKILL.md"), content);
  }
  await refocus();
  await settle();
  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  try {
    await selectScope("Claude Code");
    const label = unmanaged("found-a").locator(".unmanaged-source-label", { hasText: `来自 ${site}` });
    await label.waitFor({ timeout: 20000 });
    assert((await unmanaged("found-a").locator(".unmanaged-source-how").textContent()).includes("在 skills.sh 上找到的同名技能"), "悬停提示写明是在 skills.sh 上找到的");
    await unmanaged("found-b").waitFor();
    assert((await unmanaged("found-b").locator(".unmanaged-source-label").count()) === 0, "只是同名、内容不同的不写来源");

    await btn(unmanaged("found-b"), "入库").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「found-b」" }).waitFor();
    assert.equal(await modal().locator(".unmanaged-source").inputValue(), "", "没找到来源的不预填");
    await page.keyboard.press("Escape");

    await btn(unmanaged("found-a"), "入库").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「found-a」" }).waitFor();
    assert.equal(await modal().locator(".unmanaged-source").inputValue(), site, "来源链接预填找到的来源");
    assert((await modal().locator(".unmanaged-source-note").textContent()).startsWith("在 skills.sh 上找到的同名技能"), "确认时写明来源是在 skills.sh 上找到的");
    await btn(modal(), "入库").click();
    await toast("已入库「found-a」，跟着 skills.e2e.test 检查更新");
    await settle();
    await card("found-a").waitFor();
    assert(!(await card("found-a").textContent()).includes("没有来源"), "进了找到的来源的集合");
    await openDrawer("found-a");
    assert(!(await drawer().locator(".versions").textContent()).includes("可能有你的修改"), "和来源里一致，是来源里的那一版");
    await closeDrawer();
    assert.equal(fs.readFileSync(path.join(claudeGlobal, "found-a", "SKILL.md"), "utf8"), folders["found-a"], "入库时磁盘上什么都没动");
  } finally {
    if ((await card("found-a").count()) > 0) {
      await openDrawer("found-a");
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    for (const name of Object.keys(folders)) fs.rmSync(path.join(claudeGlobal, name), { recursive: true, force: true });
    await refocus();
    await settle();
    await selectScope("Claude Code", "proj-a");
  }
});

// ============ 同名技能 ============
group("same-name", ["unmanaged"]);
await step("同名技能：全局和项目里同名的两处都标出来，并说明在这个 Agent 里会怎样", async () => {
  // 全局手动拷了一个 gamma(库把 gamma 装在了 proj-a);proj-a 里有一个自己写的 alpha(库把 alpha 装在了全局);
  // Codex 全局里有上一步入库的 npx-tool,proj-a 里有一个文件夹名不同、SKILL.md 里 name 也是 npx-tool 的(Agent 按 name 认同名)。
  const projA = fs.realpathSync(path.join(HOME, "code", "proj-a"));
  const made = [
    [path.join(claudeGlobal, "gamma"), "gamma", "hand copied"],
    [path.join(projA, ".claude", "skills", "alpha"), "alpha", "my alpha"],
    [path.join(projA, ".agents", "skills", "vendored-npx"), "npx-tool", "vendored"],
  ];
  for (const [folder, name, description] of made) {
    assert(!fs.existsSync(folder), `${folder} 不应已存在`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\n---\n`);
  }
  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  const sameNameTip = '.same-name-badge [data-slot="badge-tip"]';
  const note = async (item) => {
    assert((await item.locator(".same-name-badge").count()) === 1, "应标同名");
    // 同名的后果写在圆点的悬停提示里;提示里显示的和留在 DOM 里的是同一份，第一行是后果，后面是哪个文件夹。
    return (await item.locator(sameNameTip).textContent()).split("\n")[0].trim();
  };
  try {
    await refocus();
    await settle();

    // 排查「gamma 在这个项目里表现得不像我装的版本」:在项目的作用域里直接看到全局那个生效。
    await selectScope("Claude Code", "proj-a");
    await card("gamma").locator(sameNameTip).waitFor();
    assert.equal(await note(card("gamma")), "全局也有 gamma（不在技能库里），Claude Code 用全局的那个，这里的不会生效");
    assert.equal(await note(unmanaged("alpha")), "全局也有 alpha（库装的），Claude Code 用全局的那个，这里的不会生效");
    assert((await card("beta").locator(".same-name-badge").count()) === 0, "只在一处的不标");
    await page.screenshot({ path: path.join(SHOTS, "same-name-claude-project.png") });
    // 全局那个 gamma 在「来自全局」一节里：最后一列先写来自全局，再写未纳管。
    // 「来自全局」的收起状态不分作用域，前面的步骤可能已经展开过。
    const fromGlobal = page.locator('.list-section[data-section="scope-global"]');
    const collapsed = (await fromGlobal.locator(".sec-toggle").getAttribute("aria-expanded")) === "false";
    if (collapsed) await fromGlobal.locator(".sec-toggle").click();
    await idle();
    assert.equal(await fromGlobal.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: /^gamma$/ }) }).locator(".unmanaged-state").textContent(), "来自全局 · 不在技能库里", "来自全局的未纳管技能写来自全局、不在技能库里");
    if (collapsed) await fromGlobal.locator(".sec-toggle").click();
    await idle();

    await selectScope("Claude Code");
    await card("alpha").locator(sameNameTip).waitFor();
    assert.equal(await note(card("alpha")), "项目「proj-a」里也有 alpha，Claude Code 在那里用全局的这个");
    assert.equal(await note(unmanaged("gamma")), "项目「proj-a」里也有 gamma，Claude Code 在那里用全局的这个");
    assert((await card("npx-tool").locator(".same-name-badge").count()) === 0, "Claude Code 的项目里没有 npx-tool,不标");
    await page.screenshot({ path: path.join(SHOTS, "same-name-claude-global.png") });

    await selectScope("Codex", "proj-a");
    await unmanaged("vendored-npx").locator(sameNameTip).waitFor();
    assert.equal(await note(unmanaged("vendored-npx")), "全局也有 npx-tool（库装的），Codex 里两份都会出现");
    await selectScope("Codex");
    assert.equal(await note(card("npx-tool")), "项目「proj-a」里也有 npx-tool，Codex 在那里两份都会出现");

    // 技能库页的一行也标同名：同一个 Agent 里的同一对只说一次，写出是哪两处、后果是什么。
    await clearScope();
    assert.equal(await note(card("alpha")), "Claude Code 的全局（库装的）和项目「proj-a」（不在技能库里）里都有 alpha：Claude Code 在「proj-a」里用全局的那个，项目里的不会生效");
    assert.equal((await card("alpha").locator(sameNameTip).textContent()).split("\n").length, 1, "同一对只说一次");
    assert((await card("beta").locator(".same-name-badge").count()) === 0, "只在一处的不标");
  } finally {
    for (const [folder] of made) fs.rmSync(folder, { recursive: true, force: true });
    await refocus();
    await settle();
    await selectScope("Claude Code", "proj-a");
  }
});

// ============ 重新安装 ============
group("reinstall", ["same-name"]);
await step("切回窗口发现被手动改过的文件夹 → 全部重新安装 → 逐处勾选覆盖", async () => {
  const dir = await scopeDir();
  fs.writeFileSync(path.join(dir, "gamma", "SKILL.md"), "edited by hand\n");
  await refocus();
  await settle();
  // 被手动改过是用户自己的修改：提示一级，单独数，不算进需重新安装。
  await page.locator('.a-scope-sum .stat[data-tone="info"]', { hasText: "1 被手动改过" }).waitFor();
  assert((await card("gamma").locator('[data-slot="badge"]', { hasText: "被手动改过" }).count()) === 1, "gamma 应标被手动改过");
  await btn(page.locator(".a-scope-sum"), "全部重新安装").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "有技能文件夹被改过" }).waitFor();
  await modal().locator('[data-slot="list-row"]', { hasText: "gamma" }).locator("input[type=checkbox]").check();
  await btn(modal(), "重新安装并覆盖 1 处").click();
  await toast("已重新安装");
  await settle();
  assert(fs.readFileSync(path.join(dir, "gamma", "SKILL.md"), "utf8").includes("name: gamma"), "文件应恢复");
});

await step("删除已安装的文件夹 → 文件夹不在了 → 详情里单条重新安装;文件夹在的地方能在 Finder 中显示", async () => {
  const dir = await scopeDir();
  fs.rmSync(path.join(dir, "gamma"), { recursive: true });
  await refocus();
  await settle();
  await openDrawer("gamma");
  const row = drawer().locator(".scope-table tbody tr", { hasText: "proj-a" });
  assert((await row.locator('[data-slot="badge"]', { hasText: "文件夹不在了" }).count()) === 1, "应显示文件夹不在了");
  assert.equal(await btn(row, "在 Finder 中显示").count(), 0, "文件夹不在了的地方没有在 Finder 中显示");
  await placeAction(row, "重新安装");
  await toast("已重新安装 1 处");
  await settle();
  assert(fs.existsSync(path.join(dir, "gamma", "SKILL.md")), "应已重新创建");
  const reveals = recordReveals();
  try {
    await btn(row, "在 Finder 中显示").click();
    await idle();
    assert.deepStrictEqual(reveals.paths, [path.join(dir, "gamma")], "在 Finder 中显示的是这一处的技能文件夹");
  } finally {
    reveals.stop();
  }
  assert((await drawer().getAttribute("data-state")) === "open", "点在 Finder 中显示不关详情");
  await closeDrawer();
});

await step("删除已安装的文件夹 → 全部重新安装：文件夹不在了的默认不动，可以装回去或卸载", async () => {
  const gone = path.join(await scopeDir(), "gamma");
  const refresh = async () => {
    await refocus();
    await settle();
  };
  const reinstallAll = async () => {
    await btn(page.locator(".a-scope-sum"), "全部重新安装").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "重新安装前确认" }).waitFor();
  };
  const row = () => modal().locator('[data-slot="list-row"]', { hasText: "gamma" });
  fs.rmSync(gone, { recursive: true });
  await refresh();
  await reinstallAll();
  assert.equal(await row().locator('button[aria-pressed="true"]').textContent(), "不动", "默认不动");
  // 一处都没选要动时，确认点了什么都不会做：确认按钮点不了，只能取消。
  assert(await btn(modal(), "确定").isDisabled(), "一处都没选要动时确认点不了");
  await btn(modal(), "取消").click();
  await settle();
  assert(!fs.existsSync(gone), "没选装回去时不装回去");

  await reinstallAll();
  await btn(modal(), "全部装回去").click();
  await btn(modal(), "确定").click();
  await toast("已重新安装 1 处");
  await settle();
  assert(fs.existsSync(path.join(gone, "SKILL.md")), "选了装回去就装回去");

  fs.rmSync(gone, { recursive: true });
  await refresh();
  await reinstallAll();
  await btn(row(), "卸载").click();
  await btn(modal(), "确定").click();
  await toast("卸载了 1 处");
  await settle();
  assert.equal(await card("gamma").locator('[role="switch"]').getAttribute("aria-checked"), "false", "选了卸载就不再装在这里");
  assert(!fs.existsSync(gone), "卸载不会把文件夹装回去");
  // 后面的步骤还要用 proj-a 里的 gamma,装回来。
  await card("gamma").locator('[role="switch"]').click();
  await toast("已安装「gamma」");
  await settle();
});

// ============ 更新 ============
// URL 来源的更新：改写 zip 里的 delta(带一个新脚本),检查更新 → 更新列表(风险提示)→ 按默认勾选更新，装出去的地方一起换成新版;
// 之后在历史里回滚、从更新计划里把回滚掉的改动找回来。
const updatesNav = () => page.locator(".a-left .nav-item").filter({ has: page.locator("span", { hasText: /^更新$/ }) });
function rewriteZip(description) {
  fs.writeFileSync(`${ZIP_DIR}/delta/SKILL.md`, `---\nname: delta\ndescription: "${description}"\n---\n\n# ${description}\n`);
  fs.mkdirSync(`${ZIP_DIR}/delta/scripts`, { recursive: true });
  fs.writeFileSync(`${ZIP_DIR}/delta/scripts/setup.sh`, "echo setup\n");
  fs.rmSync(`${ZIP_DIR}/delta.zip`);
  execFileSync("zip", ["-qr", "delta.zip", "delta"], { cwd: ZIP_DIR });
}
const rezip = (name, dirs) => {
  fs.rmSync(`${ZIP_DIR}/${name}.zip`);
  execFileSync("zip", ["-qr", `../${name}.zip`, ...dirs], { cwd: `${ZIP_DIR}/${name}` });
};
const projSkill = (name) => {
  const projDir = `${HOME}/code/proj-a`;
  const found = fs.readdirSync(projDir, { recursive: true }).find((f) => String(f).endsWith(`${name}/SKILL.md`));
  return found ? fs.readFileSync(path.join(projDir, String(found)), "utf8") : "";
};
const checkUpdates = async (text) => {
  await page.locator(".titlebar .tb-check").click();
  await toast(text);
  await settle();
};
const planRow = (cls, name) => modal().locator(`.${cls}`, { has: page.locator("b", { hasText: new RegExp(`^${name}$`) }) });

group("update", ["reinstall"]);
await step("检查更新 → 更新列表(风险提示)→ 更新(连同装出去的地方)", async () => {
  await clearScope();
  await openDrawer("delta");
  await drawer().locator(".install-to select").nth(0).selectOption({ label: "proj-a" });
  await pickAgents(drawer(), ["claude-code"]);
  await btn(drawer(), "安装").click();
  await toast("已安装「delta」");
  await settle();
  await closeDrawer();
  rewriteZip("delta v2");
  await checkUpdates("1 个技能有新版本");
  assert((await updatesNav().locator('[data-slot="count"]').textContent()) === "1", "侧边栏计数应为 1");
  await updatesNav().click();
  assert((await card("delta").locator('[data-slot="badge"][data-tone="update"]', { hasText: "有新版本" }).count()) === 1, "delta 应标有新版本");
  // 「要处理的技能」里不列描述和日期，只写要处理什么;那一格是按钮：键盘聚焦后按回车，打开这个技能所在集合的更新计划。
  assert.equal(await card("delta").locator(".skill-desc, .skill-changed").count(), 0, "要处理的技能不列描述和日期");
  await card("delta").locator("button.update-what").focus();
  await page.keyboard.press("Enter");
  await modal().locator('[data-slot="dialog-title"]', { hasText: "更新" }).waitFor();
  await btn(modal(), "取消").click();
  await modal().waitFor({ state: "detached" });
  const row = page.locator(".update-row", { hasText: "delta" });
  assert((await row.getByText("来自 delta.zip", { exact: false }).count()) === 1, "只有一个技能的集合直接显示技能名");
  await row.locator('.update-risk[data-tone="warn"]', { hasText: "新增 1 个脚本" }).waitFor({ timeout: 15000 });
  // 主次不随风险读没读完而变：读出风险后「更新」照样是绿胶囊;「全部更新」在整页的那一行上，只有一个集合时也在。
  assert.equal(await row.locator(".update-direct").getAttribute("data-variant"), "pill", "读出风险后「更新」仍是绿胶囊");
  assert.equal(await page.locator(".updates-top .update-all").isEnabled(), true, "只有一个集合时也有「全部更新」");
  await btn(row, "更新").click();
  await toast("已更新 delta · 1 个技能换了新版本 · 换到了 1 个地方");
  assert((await page.locator('[data-slot="toast"]').getByRole("button", { name: "回滚" }).count()) === 1, "完成提示应带回滚");
  await settle();
  assert(projSkill("delta").includes("delta v2"), "项目里的 delta 应换成 v2");
  assert((await updatesNav().count()) === 0, "没有更新后左栏不再显示更新");
});

await step("版本历史：两个版本、与当前比较(左右对比与行内对比)、查看旧版文件", async () => {
  await openDrawer("delta");
  const d = drawer();
  assert((await d.locator(".versions li").count()) === 2, "应有 2 个版本");
  await btn(d, "与当前比较").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "「delta」版本 1 → 当前" }).waitFor();
  await modal().locator('[data-diff="changed"]', { hasText: "SKILL.md" }).waitFor();
  const diff = (layout) => modal().locator(`[data-slot="file-diff"][data-layout="${layout}"]`);
  await diff("split").locator('[data-diff="del"]', { hasText: /^-# delta$/ }).waitFor();
  await diff("split").locator('[data-diff="add"]', { hasText: "# delta v2" }).waitFor();
  await btn(modal(), "行内对比").click();
  await diff("unified").locator('[data-diff="add"]', { hasText: "# delta v2" }).waitFor();
  await btn(modal(), "左右对比").click();
  await diff("split").locator('[data-diff="add"]', { hasText: "# delta v2" }).waitFor();
  // 新增的文件只有一侧：不分两栏、铺满整宽，也不显示布局切换。
  await modal().locator('[data-diff="added"][data-path="scripts/setup.sh"]').click();
  await diff("unified").locator('[data-diff="add"]', { hasText: "echo setup" }).waitFor();
  assert((await btn(modal(), "左右对比").count()) === 0, "只有一侧的文件不显示布局切换");
  await page.keyboard.press("Escape");
  await modal().waitFor({ state: "detached" });
  await btn(d.locator(".versions li").nth(1), "查看文件").click();
  await d.locator('[data-slot="code"]', { hasText: "delta skill from a zip" }).waitFor();
  assert((await d.locator(".meta", { hasText: "已是最新" }).count()) === 1, "更新后检查状态应为已是最新");
  await closeDrawer();
});

await step("历史与回滚：库和装过的地方回到旧版，回滚掉的改动不计入角标，之后能在更新计划里找回来", async () => {
  await openDrawer("delta");
  await btn(drawer(), "更新历史").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "「delta」的更新历史" }).waitFor();
  const record = modal().locator(".update-record", { has: page.locator('[data-slot="badge"]', { hasText: "更新" }) });
  await record.first().getByText(/^从 [0-9a-f]{7} 换到 [0-9a-f]{7}$/).waitFor();
  await btn(record.first(), "改了什么").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "「delta」改了什么" }).waitFor();
  await modal().locator('[data-diff="added"][data-path="scripts/setup.sh"]').waitFor();
  await modal().getByText(/^从 [0-9a-f]{7} · .+ 换到 /).waitFor();
  await page.keyboard.press("Escape");
  await modal().locator('[data-slot="dialog-title"]', { hasText: "「delta」改了什么" }).waitFor({ state: "detached" });
  await record.first().locator(".update-places summary").click();
  await record.first().locator(".update-places", { hasText: "Claude Code · proj-a" }).locator('[data-slot="badge"]', { hasText: "换上了" }).waitFor();
  await btn(record.first(), "回滚").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "回滚这次更新" }).waitFor();
  // 确认页换掉历史，不叠两层;写出会换回哪个技能、装回哪些地方。
  assert.equal(await page.locator('[data-slot="dialog-content"]').count(), 1, "回滚的确认不叠在历史上");
  await modal().locator(".rollback-skill", { hasText: "delta" }).waitFor();
  await modal().locator(".rollback-places", { hasText: "Claude Code · proj-a" }).waitFor();
  // 回滚进行中不能退出确认页：没装回的地方要接着在这个弹窗里列出来。
  const rolling = await holdCall(methodID("Rollback"));
  try {
    await btn(modal(), "回滚").click();
    await rolling.requested();
    assert(await btn(modal(), "取消").isDisabled(), "回滚进行中「取消」不能点");
    await page.keyboard.press("Escape");
    await modal().locator('[data-slot="dialog-title"]', { hasText: "回滚这次更新" }).waitFor({ timeout: 1000 });
    await rolling.release();
  } finally {
    await rolling.close();
  }
  await toast("已回滚：delta 换回了更新之前的版本 · 装回了 1 个地方");
  await settle();
  assert(projSkill("delta").includes("delta skill from a zip"), "项目里的 delta 应回到 v1");
  await page.locator(".update-record", { has: page.locator('[data-slot="badge"]', { hasText: "回滚" }) }).first().waitFor();
  assert((await page.locator(".update-record").getByText("已回滚", { exact: true }).count()) === 1, "那次更新应标已回滚");
  // 回滚掉的改动算作跳过：回滚记录和被回滚的那次更新上都能找回来再更新。
  assert.equal(await modal().getByRole("button", { name: "再看更新计划", exact: true }).count(), 2, "回滚记录和被回滚的更新上都有找回的入口");
  await page.keyboard.press("Escape");
  assert((await updatesNav().count()) === 0, "回滚掉的改动不计入角标");
  // 从技能发起时就是要更新这一个：跳过的改动照样标出来，但默认勾上。
  await btn(drawer(), "更新").click();
  const delta = planRow("update-skill", "delta");
  await delta.locator('[data-slot="badge"]', { hasText: "已跳过" }).waitFor({ timeout: 15000 });
  assert(await delta.locator("input[type=checkbox]").isChecked(), "从技能发起时默认勾上这一个");
  await btn(modal(), "更新 1 个").click();
  await toast("已更新 delta");
  await settle();
  assert(projSkill("delta").includes("delta v2"), "找回来再更新后项目里的 delta 又是 v2");
  await closeDrawer();
});

await step("详情：本地目录来源重新读取，一个操作完成，改过的地方不动", async () => {
  await openDrawer("gamma");
  assert((await btn(drawer(), "检查更新").count()) === 0, "单个技能不提供检查更新");
  await drawer().locator(".install-to select").nth(0).selectOption("0");
  await pickAgents(drawer(), ["codex"]);
  await btn(drawer(), "安装").click();
  await toast("已安装「gamma」");
  await settle();
  const codexGlobal = (await drawer().locator(".scope-table tbody tr", { hasText: "Codex · 全局" }).locator(".font-mono").textContent()).replace(/^~/, HOME);
  const edited = projSkill("gamma").replace("does gamma things", "edited by hand");
  const projGamma = fs.readdirSync(`${HOME}/code/proj-a`, { recursive: true }).find((f) => String(f).endsWith("gamma/SKILL.md"));
  fs.writeFileSync(path.join(`${HOME}/code/proj-a`, String(projGamma)), edited);
  fs.writeFileSync(`${SK}/gamma/SKILL.md`, '---\nname: gamma\ndescription: "gamma v3"\n---\n\n# gamma v3\n');
  await btn(drawer(), "重新读取").click();
  await toast("已重新读取「gamma」 · 1 个技能换了新版本 · 换到了 1 个地方 · 1 个地方你改过，没动");
  await settle();
  assert(fs.readFileSync(path.join(codexGlobal, "SKILL.md"), "utf8").includes("gamma v3"), "Codex 全局的 gamma 应为 v3");
  assert(projSkill("gamma").includes("edited by hand"), "改过的地方保持原样");
  // 文件夹不在了的地方可能是用户有意删掉的：重新读取不把它装回去，改过的地方照样不动;要装回去在那一行单独重新安装。
  fs.rmSync(codexGlobal, { recursive: true });
  await btn(drawer(), "重新读取").click();
  await toast("「gamma」的内容没有变化 · 1 个地方你改过，没动 · 1 个地方文件夹不在了，没动");
  await settle();
  assert(!fs.existsSync(codexGlobal), "重新读取不装回文件夹不在了的地方");
  assert(projSkill("gamma").includes("edited by hand"), "改过的地方仍保持原样");
  await placeAction(drawer().locator(".scope-table tbody tr", { hasText: "Codex · 全局" }), "重新安装");
  await toast("已重新安装 1 处");
  await settle();
  assert(fs.readFileSync(path.join(codexGlobal, "SKILL.md"), "utf8").includes("gamma v3"), "Codex 全局的 gamma 应重新装回 v3");
  // 上次重新读取没换上的地方，补装算进那次更新：回滚那次更新时它也一起装回旧版。
  fs.writeFileSync(`${SK}/gamma/SKILL.md`, '---\nname: gamma\ndescription: "gamma v4"\n---\n\n# gamma v4\n');
  const codexSkills = path.dirname(codexGlobal);
  fs.chmodSync(codexSkills, 0o555);
  try {
    await btn(drawer(), "重新读取").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "有地方没换上" }).waitFor();
  } finally {
    fs.chmodSync(codexSkills, 0o755);
  }
  await btn(modal(), "知道了").click();
  await settle();
  assert(fs.readFileSync(path.join(codexGlobal, "SKILL.md"), "utf8").includes("gamma v3"), "没换上的地方保持 v3");
  // 在历史里重试，还是没换上：顶栏画叉、写没有全部完成，和从完成弹窗里重试一样。
  fs.chmodSync(codexSkills, 0o555);
  try {
    await btn(drawer(), "更新历史").click();
    await btn(modal().locator(".update-record").first(), "重试没换上的").click();
    await toast("还有 1 个地方没换上");
    await page.locator('.tb-crumb [data-slot="status-mark"][data-status="failed"]').waitFor({ timeout: 1000 });
    await page.locator(".tb-crumb .busy-mark", { hasText: "重试没换上的地方：没有全部完成" }).waitFor({ timeout: 1000 });
  } finally {
    fs.chmodSync(codexSkills, 0o755);
  }
  await page.keyboard.press("Escape");
  await settle();
  await btn(drawer(), "重新读取").click();
  await toast("已重新读取「gamma」 · 内容没有变化 · 换到了 1 个地方 · 1 个地方你改过，没动");
  await settle();
  assert(fs.readFileSync(path.join(codexGlobal, "SKILL.md"), "utf8").includes("gamma v4"), "补装后 Codex 全局的 gamma 应为 v4");
  await btn(drawer(), "更新历史").click();
  const latest = modal().locator(".update-record", { has: page.locator('[data-slot="badge"]', { hasText: "更新" }) }).first();
  await btn(latest, "回滚").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "回滚这次更新" }).waitFor();
  await btn(modal(), "回滚").click();
  await toast("装回了 1 个地方");
  await settle();
  await page.keyboard.press("Escape");
  assert(fs.readFileSync(path.join(codexGlobal, "SKILL.md"), "utf8").includes("gamma v3"), "回滚后补装过的地方也回到 v3");
  await closeDrawer();
});

// 用目录里的修改更新：上一步在 proj-a 里改过 gamma,用它更新库里的 gamma,连带换到 Codex 全局;之后回滚，库和 Codex 全局回到 v3,
// 取内容的 proj-a 不动。
await step("详情：用这里的修改更新，连带换到其他地方，能回滚", async () => {
  await openDrawer("gamma");
  const codexGlobal = (await drawer().locator(".scope-table tbody tr", { hasText: "Codex · 全局" }).locator(".font-mono").textContent()).replace(/^~/, HOME);
  const versions = await drawer().locator(".versions li").count();
  const row = drawer().locator(".scope-table tbody tr", { hasText: "proj-a" });
  assert((await row.locator('[data-slot="badge"]', { hasText: "被手动改过" }).count()) === 1, "proj-a 里的 gamma 应标被手动改过");
  assert((await drawer().locator(".scope-table tbody tr", { hasText: "Codex · 全局" }).locator(".place-actions").count()) === 0, "没改过的地方不提供");
  await placeAction(row, "用这里的修改更新");
  await modal().locator('[data-slot="dialog-title"]', { hasText: "用 Claude Code · proj-a 里的修改更新「gamma」" }).waitFor();
  await modal().locator('[data-diff="changed"]', { hasText: "SKILL.md" }).waitFor({ timeout: 15000 });
  await modal().locator('[data-slot="file-diff"] [data-diff="add"]', { hasText: "edited by hand" }).waitFor();
  const place = modal().locator(".update-place", { hasText: "Codex · 全局" });
  assert(await place.locator("input[type=checkbox]").isChecked(), "其他地方默认勾上");
  assert((await modal().locator(".update-place", { hasText: "proj-a" }).count()) === 0, "取内容的那一处不列");
  await btn(modal(), "更新").click();
  await toast("已用 Claude Code · proj-a 里的修改更新「gamma」 · 换到了 1 个地方");
  assert((await page.locator('[data-slot="toast"]').getByRole("button", { name: "回滚" }).count()) === 1, "完成提示应带回滚");
  await settle();
  assert(fs.readFileSync(path.join(codexGlobal, "SKILL.md"), "utf8").includes("edited by hand"), "Codex 全局的 gamma 应换成这份修改");
  assert(projSkill("gamma").includes("edited by hand"), "取内容的地方不动");
  await row.locator('[data-slot="badge"]', { hasText: "最新" }).waitFor();
  assert((await drawer().locator(".versions li").count()) === versions + 1, "应多一个版本");
  await drawer().locator(".versions li").first().getByText(/^你的修改（基于版本 \d+）$/).waitFor();
  await btn(drawer(), "更新历史").click();
  const record = modal().locator(".update-record", { hasText: "用 Claude Code · proj-a 里的修改更新" }).first();
  await record.waitFor();
  await btn(record, "回滚").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "回滚这次更新" }).waitFor();
  // 用目录里的修改更新回滚掉不记跳过：确认页说修改还在取内容的那一处，历史里也不给「再看更新计划」。
  await modal().getByText(/取内容的 Claude Code · proj-a 不动，那里还是你的修改/).waitFor();
  await btn(modal(), "回滚").click();
  await toast("装回了 1 个地方");
  await settle();
  const rollbackRecord = modal().locator(".update-record", { has: page.locator('[data-slot="badge"]', { hasText: "回滚" }) }).first();
  await rollbackRecord.waitFor();
  for (const r of [rollbackRecord, record]) {
    assert.equal(await r.getByRole("button", { name: "再看更新计划", exact: true }).count(), 0, "回滚用目录里的修改的更新后，这两条记录上不给找回的入口");
  }
  await page.keyboard.press("Escape");
  assert(fs.readFileSync(path.join(codexGlobal, "SKILL.md"), "utf8").includes("gamma v3"), "回滚后 Codex 全局回到 v3");
  assert(projSkill("gamma").includes("edited by hand"), "回滚不动取内容的地方");
  await closeDrawer();
});

// 符号链接:npx skills 的布局(真实文件夹在 Codex 全局,Claude Code 全局里是指过去的链接)入库后，库第一次写链接那一处时
// 换成独立的一份，确认里先说出来;删被链着的真实文件夹前，先给链着它的那一处换上独立的一份。指向 Agent 目录以外的默认不入库。
await step("符号链接：用这里的修改更新、回滚、重新安装前说明会换成独立的一份;卸载被链着的文件夹前先给链着它的换上一份;指向 Agent 目录以外的默认不入库", async () => {
  const real = path.join(HOME, ".agents", "skills", "link-tdd");
  const link = path.join(claudeGlobal, "link-tdd");
  const authored = path.join(HOME, "code", "authoring", "link-own");
  const own = path.join(claudeGlobal, "link-own");
  const doc = (name, body) => `---\nname: ${name}\ndescription: "${name} skill"\n---\n${body}\n`;
  const relink = () => {
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(path.join("..", "..", ".agents", "skills", "link-tdd"), link);
  };
  const content = (folder) => fs.readFileSync(path.join(folder, "SKILL.md"), "utf8");
  const isLink = (folder) => fs.lstatSync(folder).isSymbolicLink();
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, "SKILL.md"), doc("link-tdd", "v1"));
  fs.mkdirSync(authored, { recursive: true });
  fs.writeFileSync(path.join(authored, "SKILL.md"), doc("link-own", "mine"));
  relink();
  fs.symlinkSync(authored, own);
  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  const outsideBadge = '[data-slot="badge"]:text-is("指向 Agent 目录以外")';
  const refresh = async () => {
    await refocus();
    await settle();
  };
  try {
    await refresh();
    await selectScope("Claude Code");
    await unmanaged("link-own").waitFor();
    assert((await unmanaged("link-own").locator(".unmanaged-state").textContent()).startsWith("链到 "), "指向 Agent 目录以外的在最后一列写出链到哪里");
    assert.equal(await unmanaged("link-tdd").locator(".unmanaged-state").count(), 0, "指向另一个 Agent 目录的不写");

    // 一次确认入库：默认不勾，勾上才写清之后在 app 里更新会换掉链接。
    await btn(unmanagedHead(), "全部入库…").click();
    const ownRow = modal().locator('[data-slot="list-row"]', { hasText: "link-own" });
    await ownRow.waitFor();
    assert(!(await ownRow.locator("input[type=checkbox]").isChecked()), "指向 Agent 目录以外的默认不勾");
    assert.equal(await ownRow.locator(outsideBadge).count(), 1, "确认里也标出来");
    assert(await modal().locator('[data-slot="list-row"]', { hasText: "link-tdd" }).locator("input[type=checkbox]").isChecked(), "指向 Agent 目录里的照常勾上");
    assert.equal(await modal().locator(".fetch-unmanaged-link-outside").count(), 0, "没勾时不说");
    await ownRow.locator("input[type=checkbox]").check();
    const note = await modal().locator(".fetch-unmanaged-link-outside").textContent();
    assert(note.includes(shownPath(authored)) && note.includes("之后在 app 里更新它，会把链接换成独立的一份"), `勾上时写清后果:${note}`);
    await page.screenshot({ path: path.join(SHOTS, "fetch-unmanaged-link-outside.png") });
    await btn(modal(), "先不入库").click();
    await btn(unmanaged("link-own"), "入库").click();
    await modal().locator(".unmanaged-link-outside").waitFor();
    await btn(modal(), "取消").click();

    await btn(unmanaged("link-tdd"), "入库").click();
    await btn(modal(), "入库").click();
    await toast("已入库「link-tdd」");
    await settle();
    // Codex 全局里是链接指向的真实文件夹，是同一个文件夹：入库时已一起记为装在那里，不用再入库。
    await selectScope("Codex");
    assert.equal(await page.locator('.in-use .skill-row[data-name="link-tdd"] [role="switch"][aria-checked="true"]').count(), 1, "Codex 里已经装着");
    await clearScope();
    await openDrawer("link-tdd");
    await drawer().locator(".install-to select").nth(0).selectOption({ label: "proj-a" });
    await pickAgents(drawer(), ["claude-code"]);
    await btn(drawer(), "安装").click();
    await toast("已安装「link-tdd」");
    await settle();
    assert(isLink(link), "入库、安装到别处都不动链接");
    const row = (label) => drawer().locator(".scope-table tbody tr", { hasText: label });

    // 用 proj-a 里的修改更新：Claude Code 全局那一处写明原来指向哪里、这次会换成独立的一份。
    const projFolder = path.dirname(path.join(`${HOME}/code/proj-a`, String(fs.readdirSync(`${HOME}/code/proj-a`, { recursive: true }).find((f) => String(f).endsWith("link-tdd/SKILL.md")))));
    fs.writeFileSync(path.join(projFolder, "SKILL.md"), doc("link-tdd", "edited in proj-a"));
    await refresh();
    await placeAction(row("proj-a"), "用这里的修改更新");
    const linked = modal().locator(".update-place", { hasText: "Claude Code · 全局" }).locator(".update-place-link");
    await linked.waitFor({ timeout: 15000 });
    assert.equal(await linked.textContent(), `这次会换成独立的一份（现在是指向 ${shownPath(real)} 的符号链接）`, "写明原来指向哪里");
    const codexPlace = modal().locator(".update-place", { hasText: "Codex · 全局" });
    assert.equal(await codexPlace.locator(".update-place-link").count(), 0, "真实文件夹不说");
    // 去掉链着它的那一处:换 Codex 之前，Claude Code 全局先换成独立的一份、保持现在的内容，在 Codex 那一行说出来。
    const claudeBox = modal().locator(".update-place", { has: page.locator("span", { hasText: /^Claude Code · 全局$/ }) }).locator("input[type=checkbox]");
    await claudeBox.uncheck();
    assert.equal(await codexPlace.locator(".update-place-kept").textContent(), "Claude Code · 全局 链着这里，没勾，会先换成独立的一份，保持现在的内容", "没勾的链接写在被链着的那一行");
    await claudeBox.check();
    assert.equal(await codexPlace.locator(".update-place-kept").count(), 0, "勾上后不再说");
    await idle();
    await page.screenshot({ path: path.join(SHOTS, "update-linked-place.png") });
    await btn(modal(), "更新").click();
    await toast("已用 Claude Code · proj-a 里的修改更新「link-tdd」");
    await settle();
    assert(!isLink(link) && content(link).includes("edited in proj-a"), "Claude Code 全局换成了独立的一份");
    assert(content(real).includes("edited in proj-a"), "Codex 全局也换上了");

    // 用户又链回去;回滚的确认里说这一处会换成独立的一份。
    relink();
    await refresh();
    await btn(drawer(), "更新历史").click();
    await btn(modal().locator(".update-record", { hasText: "用 Claude Code · proj-a 里的修改更新" }).first(), "回滚").click();
    await modal().locator(".write-linked").waitFor();
    assert((await modal().locator(".linked-place").textContent()).includes("Claude Code · 全局"), "列出是符号链接的那一处");
    await btn(modal(), "回滚").click();
    await toast("装回了 2 个地方");
    await settle();
    await page.keyboard.press("Escape");
    assert(!isLink(link) && content(link).includes("v1") && content(real).includes("v1"), "回滚后两处都是旧版，链接那一处是独立的一份");

    // 重新安装：链接那一处被改过(改的是链接指向的文件夹),覆盖时写成独立的一份，Codex 里的修改不动。
    relink();
    fs.writeFileSync(path.join(real, "SKILL.md"), doc("link-tdd", "edited in codex"));
    await refresh();
    await placeAction(row("Claude Code · 全局"), "重新安装");
    await modal().locator('[data-slot="dialog-title"]', { hasText: "有技能文件夹被改过" }).waitFor();
    assert((await modal().textContent()).includes("这次会换成独立的一份（现在是指向"), "覆盖前说明是符号链接");
    await modal().locator('[data-slot="list-row"] input[type=checkbox]').check();
    await btn(modal(), "重新安装并覆盖 1 处").click();
    await toast("已重新安装 1 处");
    await settle();
    assert(!isLink(link) && content(link).includes("v1"), "Claude Code 全局换成独立的一份");
    assert(content(real).includes("edited in codex"), "链接指向的文件夹不动");

    // 从 Codex 卸载：Claude Code 全局链着这个文件夹，先给它换上独立的一份(现在的内容),再删。
    relink();
    await refresh();
    await row("Codex · 全局").locator('[role="switch"]').click();
    const linkedNote = modal().locator(".detach-linked");
    await linkedNote.waitFor();
    assert((await linkedNote.textContent()).includes("Claude Code · 全局 里的「link-tdd」是指向"), `卸载前说明:${await linkedNote.textContent()}`);
    await idle();
    await page.screenshot({ path: path.join(SHOTS, "uninstall-linked-folder.png") });
    await btn(modal(), "卸载").click();
    await toast("已卸载「link-tdd」");
    await settle();
    assert(!fs.existsSync(real), "Codex 全局的文件夹删了");
    assert(!isLink(link) && content(link).includes("edited in codex"), "Claude Code 全局成了独立的一份，内容是卸载前看到的");
    await row("Claude Code · 全局").waitFor();
  } finally {
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
    await clearScope();
    await settle();
    if (await card("link-tdd").count()) {
      await openDrawer("link-tdd");
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    for (const folder of [link, real, own, authored]) fs.rmSync(folder, { recursive: true, force: true });
    await refresh();
  }
});

// 改了作者的技能，照样跟着作者走：用 proj-a 里的修改更新库里的 delta 后，作者没再改时检查更新不报有更新;作者发了新版时照常计入角标，
// 更新计划里标明会换掉修改、默认不勾;勾上更新后能回滚回这份修改，也可以跳过，直到作者再改。
await step("改了作者的技能：只看作者那边有没有新版，更新会换掉修改、默认不勾，能回滚、能跳过", async () => {
  const projDelta = path.join(`${HOME}/code/proj-a`, String(fs.readdirSync(`${HOME}/code/proj-a`, { recursive: true }).find((f) => String(f).endsWith("delta/SKILL.md"))));
  fs.writeFileSync(projDelta, projSkill("delta").replace("# delta v2", "# delta edited by hand"));
  await refocus();
  await settle();
  await openDrawer("delta");
  await placeAction(drawer().locator(".scope-table tbody tr", { hasText: "proj-a" }), "用这里的修改更新");
  await modal().locator('[data-slot="dialog-title"]', { hasText: "用 Claude Code · proj-a 里的修改更新「delta」" }).waitFor();
  await modal().locator('[data-diff="changed"]', { hasText: "SKILL.md" }).waitFor({ timeout: 15000 });
  await btn(modal(), "更新").click();
  await toast("已用 Claude Code · proj-a 里的修改更新「delta」");
  await settle();
  await closeDrawer();

  await checkUpdates("没有要处理的更新");
  assert((await updatesNav().count()) === 0, "作者没再改时不显示有更新");

  rewriteZip("delta v3");
  await checkUpdates("1 个技能有新版本");
  assert((await updatesNav().locator('[data-slot="count"]').textContent()) === "1", "作者发了新版时计入角标");
  await updatesNav().click();
  const row = page.locator(".update-row", { hasText: "delta" });
  // 要处理的改动都会换掉你的修改：这一行和卡片直接写出来，「更新」不直接执行，打开更新计划。
  assert((await row.textContent()).includes("有新版本，更新会换掉你的修改"), `列表这一行写出会换掉你的修改:${await row.textContent()}`);
  assert((await row.locator('[data-slot="button"][data-variant="primary"]').count()) === 0, "没有直接执行的主按钮");
  assert((await card("delta").locator(".update-edited-note").textContent()).includes("更新会换掉你的修改"), "卡片上写出会换掉你的修改");
  await page.screenshot({ path: path.join(SHOTS, "update-row-edited.png") });
  await btn(row, "更新…").click();
  const delta = planRow("update-skill", "delta");
  await delta.locator(".update-edited", { hasText: "更新会换掉你的修改" }).waitFor({ timeout: 15000 });
  assert(!(await delta.locator("input[type=checkbox]").isChecked()), "会换掉修改的技能默认不勾");
  assert(await btn(modal(), "更新 0 个").isDisabled(), "没勾时不能更新");
  await delta.locator("input[type=checkbox]").check();
  await btn(modal(), "更新 1 个").click();
  await toast("已更新 delta · 1 个技能换了新版本 · 换到了 1 个地方");
  await settle();
  assert(projSkill("delta").includes("delta v3"), "勾上更新后项目里的 delta 换成来源的新版本");

  await openDrawer("delta");
  await btn(drawer(), "更新历史").click();
  const record = modal().locator(".update-record", { has: page.locator('[data-slot="badge"]', { hasText: "更新" }) }).first();
  await btn(record, "回滚").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "回滚这次更新" }).waitFor();
  await btn(modal(), "回滚").click();
  await toast("装回了 1 个地方");
  await settle();
  await page.keyboard.press("Escape");
  assert(projSkill("delta").includes("delta edited by hand"), "回滚回这份修改");
  assert((await updatesNav().count()) === 0, "回滚掉的改动不计入角标");
  await closeDrawer();

  rewriteZip("delta v4");
  await checkUpdates("1 个技能有新版本");
  await updatesNav().click();
  await btn(page.locator(".update-row", { hasText: "delta" }), "更新…").click();
  await planRow("update-skill", "delta").locator(".update-edited").waitFor({ timeout: 15000 });
  await btn(planRow("update-skill", "delta"), "跳过").click();
  await toast("已跳过「delta」这次的改动");
  await page.keyboard.press("Escape");
  await settle();
  assert((await updatesNav().count()) === 0, "跳过后角标消失");
  await checkUpdates("没有要处理的更新");
  assert(projSkill("delta").includes("delta edited by hand"), "跳过后修改还在");
  rewriteZip("delta v5");
  await checkUpdates("1 个技能有新版本");
  // 后面的步骤按角标计数，这次的改动也跳过。
  await updatesNav().click();
  await btn(page.locator(".update-row", { hasText: "delta" }), "更新…").click();
  await btn(planRow("update-skill", "delta"), "跳过").click();
  await toast("已跳过「delta」这次的改动");
  await page.keyboard.press("Escape");
  await settle();
});

await step("从技能发起更新：只勾这一个、其余折叠;之后更新集合重新对齐", async () => {
  const pairURL = ZIP_URL.replace(/delta\.zip$/, "pair.zip");
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(pairURL);
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  await btn(modal(), "入库所选").click();
  await toast("已入库 2 个技能");
  await settle();
  for (const name of ["eta", "theta"]) {
    fs.writeFileSync(`${ZIP_DIR}/pair/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name} v2"\n---\n\n# ${name} v2\n`);
  }
  rezip("pair", ["eta", "theta"]);
  await checkUpdates("2 个技能有新版本");

  await openDrawer("eta");
  await btn(drawer(), "更新").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "更新 pair.zip" }).waitFor();
  assert(await planRow("update-skill", "eta").locator("input[type=checkbox]").isChecked(), "eta 应勾上");
  await modal().locator('[data-slot="list-row"]', { hasText: "同一来源还有 1 个技能有变化（theta）" }).waitFor();
  // 不在同一个来源版本上只是提示一级的小字，不是和脚本风险同级的警告。
  await modal().locator(".update-splitting", { hasText: "只更新 eta 后，pair.zip 里的技能会不在同一个来源版本上" }).waitFor();
  assert.equal(await modal().locator('[data-slot="notice"][data-alert]', { hasText: "不在同一个来源版本上" }).count(), 0, "不用警告的样式");
  await btn(modal(), "更新 1 个").click();
  await toast("已更新 pair.zip · 1 个技能换了新版本");
  await settle();
  const relation = drawer().locator(".meta dd").filter({ hasText: "有变化" });
  assert((await relation.filter({ hasText: " 在 " }).count()) === 1, "eta 与 theta 应不在同一个来源版本上，且 theta 仍有变化");
  await closeDrawer();

  await updatesNav().click();
  const row = page.locator(".update-row", { hasText: "pair.zip" });
  assert((await row.getByText("theta 有变化", { exact: false }).count()) === 1, "更新列表应列出 theta");
  await btn(row, "查看").click();
  await modal().locator('[data-slot="list-row"]', { hasText: "没变化：eta" }).waitFor({ timeout: 15000 });
  await btn(modal(), "更新 1 个").click();
  await toast("已更新 pair.zip · 1 个技能换了新版本");
  await settle();
  await openDrawer("eta");
  await drawer().locator(".meta dd", { hasText: "和其他 1 个技能在同一个来源版本上" }).waitFor();
  await closeDrawer();
});

await step("更新计划：风险与差异、确认改名、继续保留已删除的、新技能不感兴趣、跳过", async () => {
  const trioURL = ZIP_URL.replace(/delta\.zip$/, "trio.zip");
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(trioURL);
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  await btn(modal(), "入库所选").click();
  await toast("已入库 3 个技能");
  await settle();
  await openDrawer("lambda");
  await drawer().locator(".install-to select").nth(0).selectOption("0");
  await pickAgents(drawer(), ["claude-code"]);
  await btn(drawer(), "安装").click();
  await toast("已安装「lambda」");
  await settle();
  const claudeSkills = path.dirname((await drawer().locator(".scope-table tbody tr", { hasText: "Claude Code · 全局" }).locator(".font-mono").textContent()).replace(/^~/, HOME));
  await closeDrawer();

  // kappa 改了并新增一个脚本，还放宽了 Claude Code 里不用确认就能用的工具;lambda 改名为 lambda-kit(内容不变);mu 删掉;新增 nu。
  const trio = `${ZIP_DIR}/trio`;
  fs.writeFileSync(`${trio}/kappa/SKILL.md`, fs.readFileSync(`${trio}/kappa/SKILL.md`, "utf8").replace("name: kappa\n", "name: kappa\nallowed-tools: Bash(*)\n"));
  fs.appendFileSync(`${trio}/kappa/SKILL.md`, "\nNow with a script.\n");
  fs.mkdirSync(`${trio}/kappa/scripts`);
  fs.writeFileSync(`${trio}/kappa/scripts/x.sh`, "echo kappa\n");
  fs.mkdirSync(`${trio}/lambda-kit`);
  fs.writeFileSync(`${trio}/lambda-kit/SKILL.md`, fs.readFileSync(`${trio}/lambda/SKILL.md`, "utf8").replace("name: lambda", "name: lambda-kit"));
  fs.rmSync(`${trio}/lambda`, { recursive: true });
  fs.rmSync(`${trio}/mu`, { recursive: true });
  fs.mkdirSync(`${trio}/nu`);
  fs.writeFileSync(`${trio}/nu/SKILL.md`, '---\nname: nu\ndescription: "nu v1"\n---\n\n# nu\n');
  rezip("trio", ["kappa", "lambda-kit", "nu"]);
  await checkUpdates("1 个技能可能改了名");
  assert((await updatesNav().locator('[data-slot="count"]').textContent()) === "3", "侧边栏计数应为 3(有新版本、可能改名、来源里已删除)");

  await updatesNav().click();
  const row = page.locator(".update-row", { hasText: "trio.zip" });
  await row.getByText("lambda 可能改名为 lambda-kit", { exact: false }).waitFor();
  await row.locator('.update-risk[data-tone="warn"]', { hasText: "新增 1 个脚本" }).waitFor({ timeout: 15000 });
  // 更新计划读取中和读完一样大：不先弹一个小的再撑开。
  const size = () => modal().evaluate((el) => [el.offsetWidth, el.offsetHeight]);
  const hold = await holdCall(planMethodID);
  try {
    await btn(row, "查看").click();
    await hold.requested();
    const loading = await size();
    await hold.release();
    await modal().locator(".update-panes").waitFor();
    assert.deepEqual(await size(), loading, "更新计划读完后弹窗大小不变");
  } finally {
    await hold.close();
  }
  // 技能对 Agent 声明的设置放宽了：和脚本一样列在风险里，写出新增的那几项。
  await modal().locator(".update-risk", { hasText: "Claude Code 里不用确认就能用的工具多了" }).filter({ hasText: "Bash(*)" }).waitFor();
  await modal().locator(".update-risk", { hasText: "scripts/x.sh" }).click();
  await modal().locator('.update-diff [data-slot="file-diff"] [data-diff="add"]', { hasText: "echo kappa" }).waitFor();
  // 差异在右栏，左栏的技能和要换的地方不动;文件列表写明是改了的文件，每个文件标出新增、修改还是删除。
  assert.equal(await modal().locator(".update-right .update-diff").count(), 1, "差异在右栏");
  assert.equal(await modal().locator(".update-left .update-skill").count() > 0, true, "技能列表在左栏");
  assert((await modal().locator(".update-diff .changed-count").textContent()).endsWith("个文件有改动"), "写明列的是改了的文件");
  assert.equal(await modal().locator('.update-diff [data-diff="added"][data-path="scripts/x.sh"] .change-mark').textContent(), "新增");
  assert.equal(await modal().locator('.update-diff [data-diff="changed"][data-path="SKILL.md"] .change-mark').textContent(), "修改");
  await btn(planRow("update-skill", "kappa"), "收起差异").click();
  await btn(planRow("update-skill", "kappa"), "看差异").click();
  await modal().locator(".update-diff button", { hasText: "SKILL.md" }).click();
  await modal().locator('.update-diff [data-slot="file-diff"] [data-diff="add"]', { hasText: "Now with a script." }).waitFor();
  // 放大查看：铺满窗口的比较弹窗打开在同一个文件上，风险标记跟过去;新增的脚本只有一侧，铺满整宽。
  await btn(modal().locator(".update-diff"), "放大查看").click();
  const big = () => modal().locator(".version-compare");
  await big().locator('[data-slot="file-diff"][data-layout="split"] [data-diff="add"]', { hasText: "Now with a script." }).waitFor();
  await big().locator('[data-diff="added"][data-path="scripts/x.sh"]').locator('[data-slot="badge"]').waitFor();
  await big().locator('[data-diff="added"][data-path="scripts/x.sh"]').click();
  await big().locator('[data-slot="file-diff"][data-layout="unified"] [data-diff="add"]', { hasText: "echo kappa" }).waitFor();
  await page.keyboard.press("Escape");
  await big().waitFor({ state: "detached" });

  await btn(planRow("update-rename", "lambda"), "是同一个").click();
  await planRow("update-rename", "lambda").locator('[data-slot="badge"]', { hasText: "已确认是同一个" }).waitFor();
  assert((await planRow("update-rename", "lambda").textContent()).includes("lambda 在来源里改名为 lambda-kit"), "回答后标题不再是问句");
  await modal().locator(".update-place", { hasText: "Claude Code · 全局" }).getByText("lambda → lambda-kit").waitFor();
  await btn(planRow("update-deleted", "mu"), "继续保留").click();
  await toast("已继续保留「mu」");
  await planRow("update-deleted", "mu").locator('[data-slot="badge"]', { hasText: "已继续保留" }).waitFor();
  await modal().locator(".update-new", { hasText: "nu" }).waitFor();
  await btn(modal().locator(".update-new"), "不感兴趣").click();
  await toast("不再提示这几个新技能");
  assert((await modal().locator(".update-new").count()) === 0, "点了不感兴趣后不再提新技能");
  await btn(planRow("update-skill", "kappa"), "跳过").click();
  await toast("已跳过「kappa」这次的改动");
  assert(!(await planRow("update-skill", "kappa").locator("input[type=checkbox]").isChecked()), "跳过后不再勾选");
  await btn(modal(), "更新 1 个").click();
  await toast("已更新 trio.zip · 1 个技能换了新版本 · 换到了 1 个地方");
  await settle();

  assert(fs.existsSync(path.join(claudeSkills, "lambda-kit", "SKILL.md")), "确认改名后装出去的文件夹换成新名字");
  assert(!fs.existsSync(path.join(claudeSkills, "lambda")), "旧文件夹清掉");
  assert((await card("lambda-kit").count()) === 1 && (await card("lambda").count()) === 0, "技能改用新名字");
  assert((await updatesNav().count()) === 0, "跳过的、继续保留的不计入角标");
  assert((await card("mu").getByText("来源已删除").count()) === 1, "继续保留的技能留一个淡色标记");
  // 左栏点集合：回到技能库页，滚到这个集合的那一节;集合的更新、历史与新技能都在节标题上。
  await page.locator(".a-left .nav-item", { hasText: "trio.zip" }).click();
  const trioHead = page.locator('.list-section[data-section^="collection-"]', { has: page.locator(".section-name", { hasText: "trio.zip" }) });
  assert((await trioHead.locator(".collection-new").count()) === 0, "不感兴趣的新技能不再在集合上提");
  // 标题和角标说的是同一回事：跳过了的 kappa、继续保留的 mu 都不算，标题上既没有「有变化」也没有「更新」。
  await trioHead.locator(".section-head").getByText("trio.zip").waitFor();
  assert.equal(await trioHead.locator(".section-head").getByText("有变化", { exact: false }).count(), 0, "跳过的改动不算有变化");
  assert.equal(await trioHead.locator(".section-head").getByRole("button", { name: "更新", exact: true }).count(), 0, "没有要处理的变化时没有「更新」");
  await sectionMenu(trioHead.locator(".section-head"), "看来源里的其他技能");
  await modal().locator('[data-slot="list-row"]', { hasText: "nu" }).waitFor({ timeout: 20000 });
  await page.keyboard.press("Escape");
  await page.locator(".a-left .nav-item", { hasText: "技能库" }).click();
});

// ============ 拖放 ============
// npx skills 从一个 Git 仓库装了三个技能:lint 和来源一样;tdd 装的是来源现在这一版、之后被改过(记录里的哈希等于来源的);
// grill-me 被改过、记录里没有哈希(说不清)。Git 来源的名字与来源版本照常显示;来源版本未知的如实写出;
// tdd 第一次检查更新没有更新，作者再改才报，和 grill-me 一样写明更新会换掉你的修改。
group("git-unmanaged", ["install"]);
await step("Git 来源与 npx skills 记录：来源名字与来源版本、来源版本未知的如实写出、装的是来源现在这一版又改过的不报有更新", async () => {
  const work = path.join(HOME, "sources", "matt-skills");
  const bare = path.join(HOME, "sources", "matt-skills.git");
  const url = "https://git.pm.test/matt/skills.git";
  const names = ["grill-me", "tdd", "lint"];
  const doc = (name, body) => `---\nname: ${name}\ndescription: "${name} from matt"\n---\n\n${body}\n`;
  const gitIn = (dir, ...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "-C", dir, ...args]).toString().trim();
  for (const name of names) {
    fs.mkdirSync(path.join(work, "skills", name), { recursive: true });
    fs.writeFileSync(path.join(work, "skills", name, "SKILL.md"), doc(name, "v1"));
  }
  gitIn(work, "init", "-q", "-b", "main");
  gitIn(work, "add", "-A");
  gitIn(work, "commit", "-qm", "v1");
  execFileSync("git", ["clone", "-q", "--bare", work, bare]);
  execFileSync("git", ["config", "--file", path.join(HOME, ".gitconfig"), `url.file://${bare}.insteadOf`, url]);
  const head = () => gitIn(work, "rev-parse", "HEAD");
  const tree = (name) => gitIn(work, "rev-parse", `HEAD:skills/${name}`);
  const codex = path.join(HOME, ".agents", "skills");
  const disk = { "grill-me": doc("grill-me", "edited"), tdd: doc("tdd", "edited"), lint: doc("lint", "v1") };
  for (const [name, content] of Object.entries(disk)) {
    fs.mkdirSync(path.join(codex, name), { recursive: true });
    fs.writeFileSync(path.join(codex, name, "SKILL.md"), content);
  }
  const record = (hash) => ({ source: url, sourceType: "git", sourceUrl: url, skillFolderHash: hash });
  fs.writeFileSync(
    path.join(HOME, ".agents", ".skill-lock.json"),
    JSON.stringify({ version: 3, skills: { "grill-me": record(""), tdd: record(tree("tdd")), lint: record(tree("lint")) } }),
  );
  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  const label = "git.pm.test/matt/skills";
  try {
    await refocus();
    await settle();
    await selectScope("Codex");
    for (const name of names) {
      await btn(unmanaged(name), "入库").click();
      await btn(modal(), "入库").click();
      await toast(`已入库「${name}」`);
      await settle();
    }
    await clearScope();
    await settle();

    // Git 来源：左栏集合、卡片和详情都写出 host/仓库路径，详情里的来源版本和 GitHub 一样写分支与 commit。
    const nav = page.locator(".a-left .nav-item", { hasText: label });
    assert.equal(await nav.count(), 1, "左栏集合写出 Git 仓库");
    assert.equal(await page.locator(".a-left .nav-item", { hasText: "未知来源" }).count(), 0, "没有未知来源");
    await openDrawer("lint");
    const meta = drawer().locator(".meta");
    assert((await meta.textContent()).includes(label), `详情的集合写出 Git 仓库:${await meta.textContent()}`);
    assert((await meta.textContent()).includes(`main · ${head().slice(0, 12)}`), `来源版本写分支与 commit:${await meta.textContent()}`);
    await openDrawer("grill-me");
    assert((await drawer().locator(".meta").textContent()).includes("main · 来源版本未知"), "来源版本未知时如实写出");
    await closeDrawer();

    // tdd 装的是来源现在这一版又被改过：第一次检查更新只有 grill-me 有新版本。
    await checkUpdates("1 个技能有新版本");
    await updatesNav().click();
    const row = page.locator(".update-row", { hasText: label });
    const facts = await row.textContent();
    assert(facts.includes("grill-me 的来源版本未知") && facts.includes(`其余 2 个在 ${head().slice(0, 7)}`), `列表写出哪些技能的来源版本未知:${facts}`);
    assert(!facts.includes(`${head().slice(0, 7)} → ${head().slice(0, 7)}`), `不写同一个来源版本到它自己:${facts}`);
    assert(facts.includes("grill-me 有变化，更新会换掉你的修改") && !facts.includes("tdd"), `只有 grill-me 有变化，写明会换掉你的修改:${facts}`);
    assert((await card("tdd").locator('[data-slot="badge"]', { hasText: "有新版本" }).count()) === 0, "tdd 没有更新");
    await page.screenshot({ path: path.join(SHOTS, "git-npx-updates.png") });
    await btn(row, "更新…").click();
    await planRow("update-skill", "grill-me").locator(".update-edited").waitFor({ timeout: 15000 });
    const hint = await modal().locator('[data-slot="hint"]').first().textContent();
    assert(hint.startsWith(label) && hint.includes("grill-me 的来源版本未知") && !hint.includes("技能都在"), `计划顶部如实写出:${hint}`);
    assert.equal(await modal().locator(".update-splitting").count(), 0, "可能有你的修改的默认没勾，不提示不在同一个来源版本上");
    await page.screenshot({ path: path.join(SHOTS, "git-npx-plan.png") });
    await page.keyboard.press("Escape");
    await settle();

    // 作者改了 tdd:照常报有新版本，写明会换掉你的修改。
    fs.writeFileSync(path.join(work, "skills", "tdd", "SKILL.md"), doc("tdd", "v2"));
    gitIn(work, "commit", "-qam", "tdd v2");
    gitIn(work, "push", "-q", bare, "main");
    await checkUpdates("2 个技能有新版本");
    // 更新列表还开着：再点一次"更新"会收起，先回到技能库。
    await page.locator(".a-left .nav-item", { hasText: "技能库" }).click();
    await updatesNav().click();
    assert((await page.locator(".update-row", { hasText: label }).textContent()).includes("grill-me、tdd 有变化，更新会换掉你的修改"), "作者再改时 tdd 也报");
    assert((await card("tdd").locator(".update-edited-note").textContent()).includes("更新会换掉你的修改"), "技能行里写明");
  } finally {
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
    await clearScope();
    for (const name of names) {
      if ((await card(name).count()) === 0) continue;
      await openDrawer(name);
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    for (const name of names) fs.rmSync(path.join(codex, name), { recursive: true, force: true });
    fs.rmSync(path.join(HOME, ".agents", ".skill-lock.json"), { force: true });
    await refocus();
    await settle();
  }
});

// 库里已有一个没有来源的 review,在另一个作用域入库同名、内容不一样的 review:确认时说出来，入库后两个 review 写出各装在哪里;
// 从行上的菜单、详情里的同名技能打开另一个，在详情里移除不要的那个并在它装着的地方装上留下的这个。
group("duplicates", ["install"]);
await step("库里同名的技能：入库确认时说出来，写出各装在哪里，能打开另一个、移除不要的那个", async () => {
  const claude = path.join(HOME, ".claude", "skills", "review");
  const codex = path.join(HOME, ".agents", "skills", "review");
  for (const [dir, body] of [[claude, "review in claude"], [codex, "review in codex"]]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: review\ndescription: "${body}"\n---\n`);
  }
  const unmanaged = page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: /^review$/ }) });
  try {
    await refocus();
    await settle();
    await selectScope("Claude Code");
    await btn(unmanaged, "入库").click();
    assert.equal(await modal().locator(".unmanaged-same-name").count(), 0, "库里还没有同名的");
    await btn(modal(), "入库").click();
    await toast("已入库「review」");
    await settle();

    await selectScope("Codex");
    await btn(unmanaged, "入库").click();
    const note = await modal().locator(".unmanaged-same-name").textContent();
    assert(note.includes("库里已经有叫「review」的技能") && note.includes("Claude Code · 全局") && note.includes("都不一样时不合并"), `确认时说出库里已有同名的、装在哪里:${note}`);
    // 带来源时只和这个来源里同名的比，说法跟着变;清空后回到不带来源的说法。
    await modal().locator(".unmanaged-source").fill(path.join(HOME, "sources", "review-kit"));
    assert((await modal().locator(".unmanaged-same-name").textContent()).includes("带来源入库时只和这个来源里同名的技能比"), "带来源时说清只和这个来源里的比");
    await modal().locator(".unmanaged-source").fill("");
    await page.screenshot({ path: path.join(SHOTS, "same-name-in-library-confirm.png") });
    await btn(modal(), "入库").click();
    await toast("已入库「review」");
    await settle();
    await clearScope();
    await settle();

    const cards = card("review");
    assert.equal(await cards.count(), 2, "同名但内容不同不合并");
    const notes = (await cards.locator('.dup-name-note [data-slot="badge-tip"]').allTextContents()).sort();
    assert.deepStrictEqual(notes, ["库里有 2 个「review」；这个装在 Claude Code · 全局", "库里有 2 个「review」；这个装在 Codex · 全局"], `卡片写出各装在哪里:${notes}`);
    await page.screenshot({ path: path.join(SHOTS, "same-name-in-library-cards.png") });
    // 行上的「库里有同名的」点开是另外那个的菜单，选它打开它的详情。它不是排在最前的那条提醒时也一样：
    // Claude Code 里那一份改过以后，这一行最前面是改过的提醒。
    fs.appendFileSync(path.join(claude, "SKILL.md"), "edited\n");
    await refocus();
    await settle();
    const ids = await Promise.all([0, 1].map((i) => cards.nth(i).getAttribute("data-skill-id")));
    const byWhere = async (agent) => {
      for (const i of [0, 1]) if ((await cards.nth(i).locator(".dup-name-note").textContent()).includes(`这个装在 ${agent} · 全局`)) return ids[i];
    };
    const [inClaude, inCodex] = [await byWhere("Claude Code"), await byWhere("Codex")];
    const twinIn = () => drawer().locator(".same-name-twin").getAttribute("data-skill-id");
    const status = page.locator(`.skill-row[data-skill-id="${inClaude}"] [data-slot="alert-dot"].skill-status`);
    assert(!(await status.textContent()).startsWith("库里有同名的"), `最前面的不是同名提醒:${await status.textContent()}`);
    await status.click();
    assert.equal(await page.locator(".alert-menu .alert-menu-title").textContent(), "库里有同名的", "菜单写明下面是库里同名的");
    const entries = page.locator('.alert-menu [role="menuitem"]');
    assert.deepStrictEqual(await entries.allTextContents(), ["没有来源，装在 Codex · 全局"], "菜单里只有另外那个，写出来源和装在哪");
    await entries.first().click();
    await drawer().waitFor();
    assert.equal(await twinIn(), inClaude, "打开的是 Codex 里那个，它的同名技能是 Claude Code 里那个");

    // 详情里点同名技能的名字，换成那一个。
    const twin = drawer().locator(".same-name-twin");
    assert((await twin.textContent()).includes("没有来源，装在 Claude Code · 全局"), "写出另一个的来源和装在哪");
    await twin.locator(".twin-name").click();
    await page.waitForFunction((id) => document.querySelector(".same-name-twin")?.dataset.skillId === id, inCodex);

    // 留下 Claude Code 里那个，在它的详情里移除 Codex 里那个，并在 Codex 全局装上留下的这个。
    // 窗口一直开着时 Codex 里那一份在后台被改了：确认框照界面上已有的状态写，删之前核对出来再问一次。
    fs.appendFileSync(path.join(codex, "SKILL.md"), "edited in background\n");
    await btn(twin, "移除").click();
    const confirm = await modal().textContent();
    assert(confirm.includes("从 Codex · 全局 删除文件夹，这几处不再有这个「review」") && !confirm.includes("被改过"), `确认里写出装在哪、移除后那里不再有它，不先现查磁盘:${confirm}`);
    const swap = modal().locator(".replace-twin input[type=checkbox]");
    assert(!(await swap.isChecked()), "在这几处装上留下的这个，默认不勾");
    assert((await modal().locator(".replace-twin").textContent()).includes("装到 Codex · 全局"), "写出装到哪几处");
    // 选保留文件夹时文件夹还在，装不上，不给这个选项。
    await modal().locator('[data-slot="choice"]', { hasText: "保留已安装的文件夹" }).click();
    assert.equal(await modal().locator(".replace-twin").count(), 0, "保留文件夹时没有这个选项");
    await modal().locator('[data-slot="choice"]', { hasText: "同时删除已安装的文件夹" }).click();
    await swap.check();
    await page.screenshot({ path: path.join(SHOTS, "same-name-remove-twin.png") });
    await btn(modal(), "移除").click();
    await btn(await justEdited(["review"], "移除同名技能"), "仍然删掉").click();
    await toast("已移除，并在原来的几处装上「review」");
    await settle();
    assert.equal(await cards.count(), 1, "库里只剩一个 review");
    assert.equal(await drawer().locator(".same-name-twin").count(), 0, "详情里不再有同名技能");
    assert(fs.readFileSync(path.join(codex, "SKILL.md"), "utf8").includes("review in claude"), "Codex 全局装上的是留下的那个");
    await closeDrawer();
  } finally {
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
    await clearScope();
    while ((await card("review").count()) > 0) {
      await closeDrawer();
      await card("review").first().click();
      await drawer().waitFor();
      await btn(drawer(), "移除技能").click();
      await btn(modal(), "移除").click();
      await toast("已移除");
      await settle();
    }
    for (const dir of [claude, codex]) fs.rmSync(dir, { recursive: true, force: true });
    await refocus();
    await settle();
  }
});

group("drag", ["update"]);
await step("拖放：卡片 → 左栏组(加入)", async () => {
  await card("delta").dragTo(page.locator(".a-left .nav-item", { hasText: "前端调试" }));
  await toast("已把「delta」加入「前端调试」");
  await settle();
});

await step("拖放：卡片 → 右栏作用域(安装)", async () => {
  await card("delta").dragTo(page.locator(".a-right .nav-item.sub", { hasText: "Claude Code" }).first());
  await toast("已安装「delta」到 Claude Code · 全局");
  await settle();
  assert(fs.existsSync(path.join(claudeGlobal, "delta", "SKILL.md")), "磁盘上应有 delta");
});

await step("拖放：按指针轨迹预判，朝哪个折叠的项目移就提前展开哪个，拖完收回", async () => {
  const proj = page.locator(".a-right .nav-item.proj", { hasText: "proj-b" });
  assert((await proj.getAttribute("aria-expanded")) === "false", "proj-b 应是折叠的");
  const rail = await page.locator(".a-right").boundingBox();
  const stopX = rail.x - 60;
  // 以约 1.5px/ms 的速度横向移到右栏左边 60px 处停下，指针始终没进右栏。
  const sweep = async (y) => {
    await page.mouse.move(stopX - 360, y);
    await page.waitForTimeout(150);
    for (let x = stopX - 360; x <= stopX; x += 24) {
      await page.mouse.move(x, y);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(150);
  };
  await card("delta").hover();
  await page.mouse.down();
  await page.mouse.move(stopX - 360, rail.y + rail.height / 2, { steps: 5 });

  const global = await page.locator(".a-right .nav-item.sub", { hasText: "Claude Code" }).first().boundingBox();
  await sweep(global.y + global.height / 2);
  const notAimed = await proj.getAttribute("aria-expanded");

  const row = await proj.boundingBox();
  await sweep(row.y + row.height / 2);
  const aimed = await proj.getAttribute("aria-expanded");

  await page.mouse.move(stopX, 5, { steps: 5 });
  await page.mouse.up();
  assert(notAimed === "false", "朝全局那一行移动时 proj-b 不应展开");
  assert(aimed === "true", "朝 proj-b 移动、还没进右栏时 proj-b 就应展开");
  await page.locator('.a-right .nav-item.proj[aria-expanded="false"]', { hasText: "proj-b" }).waitFor({ timeout: 2000 });
});

await step("拖放：组 → 右栏作用域(组安装)", async () => {
  await page.locator(".a-left .nav-item", { hasText: "前端调试" }).dragTo(page.locator(".a-right .nav-item.sub", { hasText: "Claude Code" }).first());
  await toast("已把「前端调试」组安装到");
  await settle();
});

await step("拖放：集合 → 集合、组 → 组调整先后，列表分节跟着变，重新载入后还在;节标题右键恢复默认顺序;旧版存的先后写进技能库", async () => {
  await clearScope();
  const rows = (sec) =>
    page
      .locator(".a-left .nav-sec", { has: page.locator(".sec-toggle", { hasText: new RegExp(`^${sec}\\d+$`) }) })
      .locator("xpath=following-sibling::ul[1]")
      .locator(":scope > li");
  const names = (sec) => rows(sec).evaluateAll((lis) => lis.map((li) => li.querySelector(".truncate").textContent));
  const sections = () => page.locator('.list-section[data-section^="collection-"] .section-name').allTextContents();
  const collections = await names("集合");
  const groups = await names("组");
  assert(collections.length >= 2 && groups.length >= 2, `要有两个以上的集合和组:${collections} / ${groups}`);
  const front = (list) => [list.at(-1), ...list.slice(0, -1)];
  // 拖到第一行的上半，放到它前面。
  const dragLastToFront = async (sec) => {
    await rows(sec).last().dragTo(rows(sec).first(), { targetPosition: { x: 20, y: 2 } });
    await settle();
  };

  await dragLastToFront("集合");
  assert.deepStrictEqual(await names("集合"), front(collections), "最后一个集合应挪到最前");
  assert.equal((await sections())[0], collections.at(-1), "列表的第一节应跟着变");
  await dragLastToFront("组");
  assert.deepStrictEqual(await names("组"), front(groups), "最后一个组应挪到最前");

  await page.reload();
  await page.waitForSelector(".a-list");
  await settle();
  assert.deepStrictEqual(await names("集合"), front(collections), "重新载入后集合的先后应还在");
  assert.deepStrictEqual(await names("组"), front(groups), "重新载入后组的先后应还在");

  for (const [sec, want] of [
    ["集合", collections],
    ["组", groups],
  ]) {
    await page.locator(".a-left .nav-sec .sec-toggle", { hasText: new RegExp(`^${sec}\\d+$`) }).click({ button: "right" });
    await page.locator('[data-slot="context-menu-item"]', { hasText: "恢复默认顺序" }).click();
    await settle();
    assert.deepStrictEqual(await names(sec), want, `${sec}应恢复默认顺序`);
    await page.locator(".a-left .nav-sec .sec-toggle", { hasText: new RegExp(`^${sec}\\d+$`) }).click({ button: "right" });
    assert(await page.locator('[data-slot="context-menu-item"]', { hasText: "恢复默认顺序" }).isDisabled(), `${sec}已是默认顺序时菜单项应不能点`);
    await page.keyboard.press("Escape");
    // 等菜单退场动画结束，下一次右键开的菜单才是页面上唯一的一个。
    await until(async () => (await page.locator('[data-slot="context-menu-content"]').count()) === 0, "右键菜单关掉");
  }

  // 旧版把先后存在 localStorage 的 mechbox.order 里：升级后第一次打开时写进技能库，再删掉旧的那份。
  const last = await page
    .locator('.list-section[data-section^="collection-"]')
    .last()
    .getAttribute("data-section");
  await page.evaluate((id) => localStorage.setItem("mechbox.order", JSON.stringify({ collections: [id], groups: [] })), Number(last.replace("collection-", "")));
  await page.reload();
  await page.waitForSelector(".a-list");
  await until(async () => (await names("集合"))[0] === collections.at(-1), "旧版存的先后写进技能库");
  await settle();
  assert.equal(await page.evaluate(() => localStorage.getItem("mechbox.order")), null, "写进技能库后旧的那份应删掉");
  assert.deepStrictEqual(await names("组"), groups, "旧版没拖过组时组的先后不变");
  await page.locator(".a-left .nav-sec .sec-toggle", { hasText: /^集合\d+$/ }).click({ button: "right" });
  await page.locator('[data-slot="context-menu-item"]', { hasText: "恢复默认顺序" }).click();
  await settle();
  assert.deepStrictEqual(await names("集合"), collections, "集合应恢复默认顺序");
});

await step("拖放：集合的节标题 → 右栏作用域(把集合里的技能逐个直接安装，一次性的)", async () => {
  await clearScope();
  const handle = page.locator('.list-section[data-section^="collection-"]', { has: page.locator(".section-name", { hasText: "my-skills" }) }).locator(".collection-handle");
  await handle.dragTo(await scopeRow("Codex", "proj-b"));
  await toast("的 3 个技能装到 Codex · proj-b");
  await settle();
  await selectScope("Codex", "proj-b");
  const here = page.locator(".a-list .skill-row", { has: page.locator('[role="switch"][aria-checked="true"]') });
  assert.deepStrictEqual((await here.locator(".skill-name").allTextContents()).sort(), ["alpha", "beta", "gamma"], "集合里的 3 个技能都装在这里");
  // 直接安装是常态，最后一列不写;开关的提示说是直接安装。
  assert.equal(await here.locator('[role="switch"][title="卸载直接安装"]').count(), 3, "都是直接安装");
  const dir = await scopeDir();
  for (const n of ["alpha", "beta", "gamma"]) assert(fs.existsSync(path.join(dir, n, "SKILL.md")), `磁盘上应有 ${dir}/${n}`);
  await clearScope();
  for (const n of ["alpha", "beta", "gamma"]) {
    await selectScope("Codex", "proj-b");
    await card(n).locator('[role="switch"]').click();
    await toast(`已卸载「${n}」`);
    await settle();
  }
  await clearScope();
});

await step("组的节标题：组安装于 chip、卸载", async () => {
  await page.locator(".a-left .nav-item", { hasText: "前端调试" }).click();
  const head = page.locator('.list-section[data-section^="group-"]', { has: page.locator(".section-name", { hasText: /^前端调试$/ }) }).locator(".section-head");
  // 写全是哪个 Agent 的哪一处;× 卸载整组的组安装，总是先确认。
  assert((await head.locator('[data-slot="chip"]', { hasText: / · 全局/ }).count()) === 1, "应显示组安装于哪个 Agent 的全局");
  // 左栏选中的是这个组，不再是「技能库」。
  await page.locator('.a-left .nav-item[data-active="true"]', { hasText: "前端调试" }).waitFor();
  await head.locator('[data-slot="chip"]', { hasText: / · 全局/ }).locator("button").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: /卸载「前端调试」在 .+ · 全局 的组安装/ }).waitFor();
  await btn(modal(), "卸载").click();
  await toast("已卸载「前端调试」");
  await settle();
  await page.locator(".arrange-seg button", { hasText: "按集合" }).click();
});

await step("移出分组(有组安装时询问去留)", async () => {
  await selectScope("Claude Code");
  await page.locator(".gchip", { hasText: "前端调试" }).click(); // 重新组安装
  await settle();
  await openDrawer("alpha");
  await drawer().locator('[data-slot="chip"]', { hasText: "前端调试" }).locator("button").click();
  await modal().locator('[data-slot="choice"]', { hasText: "一并卸载" }).click();
  await btn(modal(), "移出").click();
  await toast("移出「前端调试」");
  await settle();
  await closeDrawer();
  await clearScope();
});

await step("勾选几个技能一起操作：节标题全选、Shift 勾一段，一起安装、加入新建的组、拖到作用域、从这里卸载、移出组;做成后、换页、Esc 清空，取消的、一处都没做成的留着", async () => {
  const mine = () => page.locator('.list-section[data-section*="collection-"]', { has: page.locator(".section-name", { hasText: "my-skills" }) });
  const bar = page.locator(".pick-bar");
  const picked = async (n) => bar.locator("span", { hasText: `已选 ${n} 个` }).waitFor({ timeout: 5000 });
  const cleared = async (what) => {
    await bar.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    assert((await bar.count()) === 0, `${what}后勾选清空`);
  };
  const codexB = () => path.join(HOME, "code", "proj-b", ".agents", "skills");
  const names = ["alpha", "beta", "gamma"];
  const uninstallHere = async () => {
    await selectScope("Codex", "proj-b");
    assert((await bar.count()) === 0, "换页后勾选清空");
    await page.locator('.a-list .in-use > .list-section[data-section$=":scope-direct"] .section-pick').click();
    await picked(3);
    await btn(bar, "从这里卸载").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "从 Codex · proj-b 卸载 3 个技能" }).waitFor();
    await btn(modal(), "卸载").click();
    await toast("已从 Codex · proj-b 卸载 3 处直接安装");
    await settle();
    await cleared("从这里卸载");
    for (const n of names) assert(!fs.existsSync(path.join(codexB(), n)), `${n} 应已从 proj-b 卸载`);
  };

  await clearScope();
  await mine().locator(".section-pick").click();
  await picked(3);
  await mine().locator(".section-pick").click();
  assert((await bar.count()) === 0, "全部取消后操作栏消失");
  const boxes = mine().locator(".skill-row .pick-box");
  await boxes.first().click();
  await boxes.last().click({ modifiers: ["Shift"] });
  await picked(3);

  await btn(bar, "安装到…").click();
  await modal().locator(".install-picked select").nth(0).selectOption({ label: "proj-b" });
  await pickAgents(modal(), ["Codex"]);
  await btn(modal(), "安装").click();
  await toast("已把 3 个技能装到 Codex · proj-b");
  await settle();
  await cleared("安装到…");
  for (const n of names) assert(fs.existsSync(path.join(codexB(), n, "SKILL.md")), `磁盘上应有 proj-b 的 ${n}`);

  await mine().locator(".section-pick").click();
  await picked(3);
  const newGroup = async () => {
    await btn(bar, "加入组…").click();
    await modal().locator(".group-picked select").selectOption({ label: "新建组…" });
    await btn(modal(), "下一步").click();
    await modal().locator('[data-slot="input"]').waitFor();
  };
  await newGroup();
  await page.keyboard.press("Escape"); // 起名时取消：什么都没做，勾选留着
  await modal().waitFor({ state: "detached" });
  await picked(3);
  // 组建成了、技能一个都没加进去：勾选留着。
  const failAdd = async (route) =>
    isCall(route.request(), methodID("AddSkillToGroup"))
      ? route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ message: "e2e 注入的失败", cause: { code: "internal", message: "e2e 注入的失败" } }) })
      : route.continue();
  await page.route("**/wails/runtime*", failAdd);
  try {
    await newGroup();
    await modal().locator('[data-slot="input"]').fill("空组");
    await btn(modal(), "创建").click();
    await page.locator('[data-slot="toast"][data-state="open"][data-tone="error"]', { hasText: "e2e 注入的失败" }).waitFor({ timeout: 15000 });
    await settle();
  } finally {
    await page.unroute("**/wails/runtime*", failAdd);
  }
  await picked(3);
  const emptyGroup = page.locator(".a-left .nav-item", { hasText: "空组" });
  await emptyGroup.hover();
  await emptyGroup.locator(".row-actions button[title='删除组']").click();
  await btn(modal(), "删除组").click();
  await toast("已删除组");
  await settle();
  await picked(3);
  await newGroup();
  await modal().locator('[data-slot="input"]').fill("批量");
  await btn(modal(), "创建").click();
  await toast("已创建组「批量」");
  await settle();
  await page.locator(".a-left .nav-item", { hasText: "批量" }).locator("text=3").waitFor({ timeout: 5000 });
  await cleared("加入组");

  await uninstallHere();

  // 一处都没装上(proj-b 里 Codex 的目录写不进去):勾选留着，好重试。
  await clearScope();
  await mine().locator(".section-pick").click();
  await picked(3);
  fs.mkdirSync(codexB(), { recursive: true });
  fs.chmodSync(codexB(), 0o555);
  try {
    await btn(bar, "安装到…").click();
    await modal().locator(".install-picked select").nth(0).selectOption({ label: "proj-b" });
    await pickAgents(modal(), ["Codex"]);
    await btn(modal(), "安装").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "把 3 个技能装到 Codex · proj-b" }).waitFor();
    await btn(modal(), "知道了").click();
    await modal().waitFor({ state: "detached" });
  } finally {
    fs.chmodSync(codexB(), 0o755);
  }
  await picked(3);
  for (const n of names) assert(!fs.existsSync(path.join(codexB(), n)), `${n} 不应装进写不进去的目录`);

  // 拖勾选着的一行 = 拖勾选的全部;勾选还留着，直接拖过去重试。
  // 装的时候又改了勾选(取消 gamma):做完不去清用户新改的勾选。
  const install = await holdCall(methodID("Install"));
  try {
    await card("alpha").dragTo(await scopeRow("Codex", "proj-b"));
    await install.requested();
    await card("gamma").locator(".pick-box").click();
    await picked(2);
    await install.release();
  } finally {
    await install.close();
  }
  await toast("已把 3 个技能装到 Codex · proj-b");
  await settle();
  await picked(2);
  for (const n of names) assert(fs.existsSync(path.join(codexB(), n, "SKILL.md")), `拖放后磁盘上应有 proj-b 的 ${n}`);
  await uninstallHere();

  // 只勾了一个时拖这一行也是对勾选的操作，做成后同样清空。
  await clearScope();
  await card("alpha").locator(".pick-box").click();
  await picked(1);
  await card("alpha").dragTo(await scopeRow("Codex", "proj-b"));
  await toast("已把 1 个技能装到 Codex · proj-b");
  await settle();
  await cleared("拖只勾了一个的行");
  assert(fs.existsSync(path.join(codexB(), "alpha", "SKILL.md")), "拖放后磁盘上应有 proj-b 的 alpha");
  await selectScope("Codex", "proj-b");
  await card("alpha").locator(".pick-box").click();
  await picked(1);
  await btn(bar, "从这里卸载").click();
  await btn(modal(), "卸载").click();
  await toast("已从 Codex · proj-b 卸载 1 处直接安装");
  await settle();
  await cleared("卸载一个");
  assert(!fs.existsSync(path.join(codexB(), "alpha")), "alpha 应已从 proj-b 卸载");

  await clearScope();
  await mine().locator(".section-pick").click();
  await btn(bar, "移除技能").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "移除 3 个技能" }).waitFor();
  await page.keyboard.press("Escape"); // Esc 只关弹窗，勾选留着
  await modal().waitFor({ state: "detached" });
  await picked(3);
  await btn(bar, "移出组…").click();
  await modal().locator(".group-picked select").selectOption({ label: "批量" });
  await btn(modal(), "移出").click(); // 组没有组安装：选好组就直接移出，不再问
  await toast("已把 3 个技能移出「批量」");
  await settle();
  await cleared("移出组");

  await mine().locator(".section-pick").click();
  await picked(3);
  await page.keyboard.press("Escape");
  assert((await bar.count()) === 0, "Esc 清空勾选");

  const row = page.locator(".a-left .nav-item", { hasText: "批量" });
  await row.hover();
  await row.locator(".row-actions button[title='删除组']").click();
  await btn(modal(), "删除组").click();
  await toast("已删除组");
  await settle();
});

// ============ 其他视图 ============
group("views", ["drag"]);
await step("搜索与 ⌘K、按组分节、侧栏开关", async () => {
  // 左栏开着时，技能库的个数只写在左栏那一行上，顶栏不再写一遍;收起左栏时才写在顶栏。
  const libraryCount = () => page.locator(".a-left .nav-item", { hasText: "技能库" }).locator('[data-slot="count"]').textContent();
  assert.equal(await page.locator(".tb-crumb b").count(), 0, "左栏开着时顶栏不写标题");
  const total = await libraryCount();
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("gam");
  await page.waitForFunction(() => document.querySelectorAll(".skill-row").length === 1);
  assert((await page.locator(".skill-row").count()) === 1, "搜索 gam 应只剩 1 个");
  assert.equal(await libraryCount(), total, "技能库的个数不随搜索变");
  assert((await page.locator(".search-line").textContent()).includes("搜索「gam」：1 个结果"), "顶上写出搜的是什么、几个结果");
  await page.keyboard.press("Escape");
  assert((await page.locator(".search-line").count()) === 0, "Esc 清掉搜索");
  await page.locator(".arrange-seg button", { hasText: "按组" }).click();
  assert((await page.locator('.list-section[data-section="rest-group"]').count()) === 1, "按组时不在任何组里的合进没有归组");
  await page.locator(".arrange-seg button", { hasText: "按集合" }).click();
  await page.locator(".titlebar button[title='显示/隐藏侧栏']").click();
  assert((await page.locator(".a-left").count()) === 0, "左栏应隐藏");
  assert.equal(await page.locator('.tb-crumb [data-slot="count"]').textContent(), total, "左栏收起时顶栏写出技能库和个数");
  await page.locator(".titlebar button[title='显示/隐藏侧栏']").click();
});

await step("左栏集合跳到那一节 → 看来源里的其他技能", async () => {
  assert((await page.locator(".a-left .nav-item", { hasText: "delta.zip" }).count()) === 1, "只有一个技能的集合也列出");
  assert((await page.locator('.list-section[data-section^="collection-"]', { has: card("delta") }).count()) === 1, "只有一个技能的集合也自成一节");
  // 排在最后的集合也能滚到底板顶上。
  const last = page.locator('.a-list[data-page="all"] .list-section[data-section^="collection-"]').last();
  await page.locator(".a-left .nav-item", { hasText: (await last.locator(".section-name").textContent()).trim() }).first().click();
  await until(async () => Math.abs(await last.evaluate((el) => el.getBoundingClientRect().top - el.closest(".a-list").getBoundingClientRect().top)) < 2, "集合滚动到列表顶部");
  const gap = await last.evaluate((el) => el.getBoundingClientRect().top - el.closest(".a-list").getBoundingClientRect().top);
  assert(Math.abs(gap) < 2, `跳到的那一节应贴着列表顶，实际差 ${gap}px`);
  await page.locator(".a-left .nav-item", { hasText: "my-skills" }).click();
  // 左栏选中的是跳到的那个集合，不再是「技能库」。
  await page.locator('.a-left .nav-item[data-active="true"]', { hasText: "my-skills" }).waitFor();
  assert.equal(await page.locator('.a-left .nav-item[data-active="true"]', { hasText: "技能库" }).count(), 0, "跳到集合后「技能库」不再是选中的");
  const mine = page.locator('.list-section[data-section^="collection-"]', { has: page.locator(".section-name", { hasText: "my-skills" }) });
  await unfold();
  assert((await mine.locator(".skill-row").count()) === 3, "my-skills 那一节应有 3 个技能");
  assert((await page.locator('.a-list[data-page="all"]').count()) === 1, "仍在技能库页");
  await sectionMenu(mine.locator(".section-head"), "看来源里的其他技能");
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  assert((await modal().locator('[data-slot="list-row"] [data-slot="badge"]', { hasText: "已入库" }).count()) === 3, "已入库的候选应标出来");
  await page.keyboard.press("Escape");
  await page.locator(".a-left .nav-item", { hasText: "技能库" }).click();
});

// ============ 同步与设置 ============
group("settings", ["install"]);
await step("左栏分节折叠与展开", async () => {
  const toggle = page.locator(".a-left .sec-toggle", { hasText: "集合" });
  await toggle.click();
  assert((await page.locator(".a-left .nav-item", { hasText: "my-skills" }).isVisible()) === false, "折叠后集合条目应隐藏");
  await toggle.click();
  assert(await page.locator(".a-left .nav-item", { hasText: "my-skills" }).isVisible(), "展开后集合条目应可见");
});

await step("左栏一键折叠技能少的来源，点最后一行列出;设置里改上限与开关", async () => {
  const row = (name) => page.locator(".a-left .nav-item", { hasText: name });
  const small = page.locator(".a-left .small-collections");
  await page.locator(".a-left .nav-sec", { hasText: "集合" }).hover();
  await page.locator(".a-left button.fold-small").click();
  await until(async () => (await small.count()) === 1, "出现收着技能少的来源的那一行");
  assert((await row("delta.zip").count()) === 0, "只有一个技能的 delta.zip 应收起来");
  assert((await row("my-skills").count()) === 1, "3 个技能的 my-skills 不少于 3 个，照常列出");
  await small.click();
  assert((await row("delta.zip").count()) === 1, "点开后列出 delta.zip");
  await small.click();
  assert((await row("delta.zip").count()) === 0, "再点收起");
  // 点开以后关掉折叠再打开：点开过的收回去，不是排在末尾照样列出。
  await small.click();
  await page.locator(".a-left button.fold-small").click();
  await until(async () => (await small.count()) === 0, "关掉折叠后没有最后那一行");
  await page.locator(".a-left .nav-sec", { hasText: "集合" }).hover();
  await page.locator(".a-left button.fold-small").click();
  await until(async () => (await small.count()) === 1, "再打开折叠");
  assert.equal(await small.getAttribute("aria-expanded"), "false", "再打开折叠时那一行是收着的");
  assert((await row("delta.zip").count()) === 0, "再打开折叠时 delta.zip 收起来");
  await settle();
  assert.equal(appConfig().fold_collections, "true", "左栏的开关应保存进应用设置");
  await page.reload();
  await page.waitForSelector(".a-list");
  await until(async () => (await small.count()) === 1, "重新载入后仍折叠");

  // 设置页「通用」:这时没有一个集合有 4 个技能，上限改成 4 就全都不够数，不折(免得只剩一行「另外 K 个」);关掉开关后全部列出。
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  const fold = page.locator(".settings .set-row", { hasText: "折叠技能少的来源" }).locator('[role="switch"]');
  assert.equal(await fold.getAttribute("aria-checked"), "true", "设置页的开关和左栏是同一项");
  await page.locator(".settings .fold-below-row select").selectOption("4");
  await settle();
  // 返回技能库时重读快照，左栏按重读到的设置折叠：等重读完再看。
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await settle();
  assert((await small.count()) === 0 && (await row("my-skills").count()) === 1 && (await row("delta.zip").count()) === 1, "没有一个集合够数时不折");
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  await page.locator(".settings .fold-below-row select").selectOption("3");
  await fold.click();
  await settle();
  assert(await page.locator(".settings .fold-below-row select").isDisabled(), "关掉折叠后上限不可选");
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await settle();
  assert((await small.count()) === 0 && (await row("delta.zip").count()) === 1, "关掉后每个集合都列出");
});

await step("同步：未配置时左栏不显示同步那一行", async () => {
  await page.locator(".a-left .nav-item", { hasText: "设置" }).waitFor();
  assert.equal(await page.locator(".a-left .nav-item", { hasText: "同步" }).count(), 0, "未配置时左栏不常驻同步");
});

await step("设置页：分区、应用设置写进数据库、项目、关于", async () => {
  const sw = (label) => page.locator(".settings .set-row", { hasText: label }).locator('[role="switch"]');
  const interval = (label) => btn(section("检查技能更新"), label);
  const open = async () => {
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    await page.locator('.settings [role="switch"]').first().waitFor();
  };
  await open();
  for (const name of ["GitHub", "同步", "检查技能更新", "通用", "Agent", "项目", "关于"]) {
    assert((await section(name).count()) === 1, `应有分区「${name}」`);
  }
  // 卸载不和平常的分区并列：目录里没有它，在关于分区的最后一行
  assert((await page.locator(".nav-item", { hasText: "卸载 Mechbox" }).count()) === 0, "目录里不应有卸载 Mechbox");
  assert((await btn(section("关于"), "卸载 Mechbox…").count()) === 1, "关于分区里应有卸载 Mechbox");
  assert((await section("关于").locator(".kv", { hasText: `${HOME}/Library/Application Support/mechbox/library.db` }).count()) === 1, "关于应显示数据库位置");
  assert(/^\d+\.\d+\.\d+/.test((await section("关于").locator("dd").first().textContent()).trim()), "关于应显示应用版本");
  assert((await section("Agent").locator(".set-row", { hasText: "Codex" }).count()) === 1, "应列出 Codex");
  assert((await section("项目").locator(".set-row", { hasText: "proj-a" }).count()) === 1, "项目分区应列出 proj-a");

  // 默认：自动检查打开、每天;留在菜单栏、Dock 角标、自动翻译技能描述打开。改了立即保存到数据库，重新载入后仍是改过的值。
  for (const label of ["自动检查更新", "关闭窗口后留在菜单栏", "Dock 角标", "自动翻译技能描述"]) {
    assert((await sw(label).getAttribute("aria-checked")) === "true", `「${label}」默认应打开`);
  }
  assert((await interval("每天").getAttribute("aria-pressed")) === "true", "间隔默认应为每天");
  // 连着改两项、不等第一项保存完：后一次保存不能把前一次改的值盖回去。本机保存太快，这里把保存请求拖慢，让两次一定重叠
  const slowSave = async (route) => {
    if (route.request().postData()?.includes("check_interval")) await new Promise((r) => setTimeout(r, 600));
    await route.continue();
  };
  await page.route("**/wails/runtime", slowSave);
  await sw("Dock 角标").click();
  await interval("每周").click();
  assert((await sw("Dock 角标").getAttribute("aria-checked")) === "false", "保存中界面也应显示已关掉的 Dock 角标");
  await idle();
  await page.unroute("**/wails/runtime", slowSave);
  await settle();
  assert.deepStrictEqual(appConfig(), { auto_check: "true", check_interval: "weekly", stay_in_menu_bar: "true", dock_badge: "false", auto_translate: "true", fold_collections: "false", fold_below: "3", first_open_done: "true", agent_pool_offered: "true" });
  await page.reload();
  await page.waitForSelector(".a-list");
  await open();
  assert((await sw("Dock 角标").getAttribute("aria-checked")) === "false", "重新载入后 Dock 角标应仍关闭");
  assert((await interval("每周").getAttribute("aria-pressed")) === "true", "重新载入后间隔应仍为每周");
  await sw("自动检查更新").click();
  await settle();
  assert(await interval("每周").isDisabled(), "关闭自动检查后间隔不可选");
  await sw("自动检查更新").click();
  await settle();
  await sw("Dock 角标").click();
  await settle();
  await interval("每天").click();
  await settle();

  // 外观：选深色，重新载入后仍是深色;设置里没有毛玻璃浓度这一项。之后改回跟随系统。
  assert.equal(await section("通用").getByRole("slider").count(), 0, "设置里不应再有毛玻璃浓度的滑块");
  await btn(section("通用").locator(".appearance-row"), "深色").click();
  await settle();
  assert.equal(appConfig().appearance, "dark", "外观应保存为深色");
  await page.reload();
  await page.waitForSelector(".a-list");
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark", "重新载入后应仍是深色");
  await open();
  await btn(section("通用").locator(".appearance-row"), "跟随系统").click();
  await settle();
  assert.equal(appConfig().appearance, undefined, "跟随系统时不存外观");

  // 项目分区：登记、改位置、注销走主界面同一套弹窗
  fs.mkdirSync(`${HOME}/code/proj-c`, { recursive: true });
  fs.mkdirSync(`${HOME}/code/proj-d`, { recursive: true });
  await btn(section("项目"), "登记项目").click();
  await modal().locator('[data-slot="input"]').fill(`${HOME}/code/proj-c`);
  await btn(modal(), "登记").click();
  await toast("已登记项目");
  await settle();
  assert((await page.locator(".settings .set-row", { hasText: "proj-c" }).count()) === 1, "登记后应列出 proj-c");
  await btn(page.locator(".settings .set-row", { hasText: "proj-c" }), "改位置").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "改项目「proj-c」的位置" }).waitFor();
  await modal().locator('[data-slot="input"]').fill(`${HOME}/code/proj-d`);
  await btn(modal(), "改位置").click();
  // 项目名取目录名，改位置后跟着变
  await toast("已把项目「proj-d」指到");
  await settle();
  assert((await page.locator(".settings .set-row", { hasText: "/code/proj-d" }).count()) === 1, "改位置后应显示新位置");
  await btn(page.locator(".settings .set-row", { hasText: "proj-d" }), "注销").click();
  await btn(modal(), "注销").click();
  await toast("已注销项目");
  await settle();
  assert((await page.locator(".settings .set-row", { hasText: "proj-d" }).count()) === 0, "注销后不再列出");
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
});

await step("设置页：网络代理（跟随系统、手动含用户名密码、不用代理）", async () => {
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  const general = section("通用");
  const proxyRow = general.locator(".proxy-row");
  await proxyRow.waitFor();
  assert((await general.locator(".proxy-system-row").count()) === 1, "默认跟随系统时应展示当前系统代理行");
  assert((await general.locator(".proxy-manual-row").count()) === 0, "跟随系统时不应展示手动输入框");
  assert.equal(config()["proxy.mode"], undefined, "默认跟随系统时不写 proxy.mode");

  // 切到手动：未填地址时保存按钮不可点，默认隐藏地址并支持切换显隐；填无效地址给行内报错且不落库
  await btn(proxyRow, "手动").click();
  const manualRow = general.locator(".proxy-manual-row");
  await manualRow.waitFor();
  const input = manualRow.locator("input");
  const toggleVisibility = manualRow.locator(".proxy-visibility");
  const saveBtn = btn(manualRow, "保存");
  assert.equal(await input.getAttribute("type"), "password", "手动代理输入框应默认遮住内容");
  await toggleVisibility.click();
  assert.equal(await input.getAttribute("type"), "text", "点切换按钮后应明文显示");
  await toggleVisibility.click();
  assert.equal(await input.getAttribute("type"), "password", "再点应恢复隐藏");
  assert(await saveBtn.isDisabled(), "地址为空时保存按钮应禁用");
  await input.fill("127.0.0.1:7890");
  await saveBtn.click();
  await manualRow.locator("text=代理地址格式无效").waitFor();
  assert.equal(config()["proxy.mode"], undefined, "地址无效时不应写入 proxy.mode");

  // 填合法带用户名密码的代理地址并保存（含尾斜杠，规范化后应清掉「有改动」提示）
  await input.fill("http://alice:secret@127.0.0.1:7890/");
  await saveBtn.click();
  await toast("网络代理已保存");
  await settle();
  assert.equal(config()["proxy.mode"], "manual", "手动模式应写入 proxy.mode=manual");
  assert.equal(config()["proxy.url"], "http://alice:secret@127.0.0.1:7890", "代理地址应规范化后写入数据库");
  assert.equal(await input.inputValue(), "http://alice:secret@127.0.0.1:7890", "保存后输入框应同步为规范化后的地址");
  assert((await manualRow.locator("text=有改动，点保存才生效").count()) === 0, "规范化保存后不应残留有改动提示");
  // 再输入等价的带尾斜杠地址保存，仍应清掉有改动提示
  await input.fill("HTTP://alice:secret@127.0.0.1:7890/");
  await saveBtn.click();
  await toast("网络代理已保存");
  await settle();
  assert.equal(await input.inputValue(), "http://alice:secret@127.0.0.1:7890", "等价地址重新保存后应同步回规范值");
  assert((await manualRow.locator("text=有改动，点保存才生效").count()) === 0, "等价地址保存后不应残留有改动提示");

  // 切到不用代理：收起手动行，但保留已填地址以便切回
  await btn(proxyRow, "不用代理").click();
  await settle();
  assert((await general.locator(".proxy-manual-row").count()) === 0, "不用代理时应收起手动输入行");
  assert((await general.locator(".proxy-system-row").count()) === 0, "不用代理时不应显示系统代理行");
  assert.equal(config()["proxy.mode"], "direct", "不用代理应写入 proxy.mode=direct");
  assert.equal(config()["proxy.url"], "http://alice:secret@127.0.0.1:7890", "切到不用代理时应保留之前填的地址");

  // 切回手动应立即生效并保留原地址，再切回跟随系统恢复默认
  await btn(proxyRow, "手动").click();
  await settle();
  assert.equal(config()["proxy.mode"], "manual", "有已保存地址时切回手动应立即生效");
  assert.equal(await manualRow.locator("input").inputValue(), "http://alice:secret@127.0.0.1:7890", "切回手动应回显已保存的地址");

  await btn(proxyRow, "跟随系统").click();
  await settle();
  assert((await general.locator(".proxy-system-row").count()) === 1, "切回跟随系统应恢复显示系统代理行");
  assert.equal(config()["proxy.mode"], undefined, "跟随系统时删除 proxy.mode");

  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
});

await step("设置页:GitHub 镜像加速开关立即存进数据库", async () => {
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  const row = section("通用").locator(".github-mirror-row");
  await row.waitFor();
  const toggle = row.locator("[data-slot=switch]");
  assert.equal(await toggle.getAttribute("aria-checked"), "false", "GitHub 镜像加速默认关闭");
  assert.equal(config()["proxy.github_mirror"], undefined, "默认关闭时不写 proxy.github_mirror");
  await toggle.click();
  await settle();
  assert.equal(await toggle.getAttribute("aria-checked"), "true", "点开关后应打开");
  assert.equal(config()["proxy.github_mirror"], "on", "打开后应立即写入 proxy.github_mirror=on");
  await toggle.click();
  await settle();
  assert.equal(await toggle.getAttribute("aria-checked"), "false", "再点应关闭");
  assert.equal(config()["proxy.github_mirror"], undefined, "关闭后删除 proxy.github_mirror");
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
});

await step("设置页换全局目录：库里记着全局安装时先确认，取消或关掉保持原来的选择，点「换过去」才换、补弹添加那里的 Agent", async () => {
  const wsl = await fakeWSL();
  try {
    const select = await openGlobalDir();
    assert.equal(await select.inputValue(), "", "全局目录一开始在 Windows 本机");
    const confirmBox = async () => {
      await select.selectOption("Ubuntu");
      await modal().locator('[data-slot="dialog-title"]', { hasText: "把全局目录换到「WSL · Ubuntu」？" }).waitFor({ timeout: 15000 });
    };

    // 取消、关掉：什么都不保存，下拉框留在 Windows 本机，也不弹添加 Agent。
    await confirmBox();
    const text = await modal().textContent();
    assert.match(text, /库里记着 [1-9]\d* 处全局安装。换到「WSL · Ubuntu」后按那里的目录检查，那里没有的显示「文件夹不在了」，可以到各 Agent 的作用域页重新安装过去。/, `写明有几处、换过去会怎样:${text}`);
    assert.match(text, /「Windows 本机」全局目录里的文件夹留在原处，不再管；换回来时，这 [1-9]\d* 处安装又按「Windows 本机」的目录检查。/, `写明原来位置的文件夹留在原处:${text}`);
    // 等弹窗放大的动画播完再截图。
    await modal().evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await page.screenshot({ path: path.join(SHOTS, "switch-global-dir.png") });
    await btn(modal(), "取消").click();
    await modal().waitFor({ state: "detached" });
    await settle();
    assert.equal(await select.inputValue(), "", "取消后仍是 Windows 本机");
    await confirmBox();
    await btn(modal(), "关闭").click();
    await modal().waitFor({ state: "detached" });
    await settle();
    assert.equal(await select.inputValue(), "", "关掉后仍是 Windows 本机");
    assert.equal(wsl.saves.length, 0, "取消、关掉都不保存");

    // 换过去：保存选的发行版，保存完之前下拉框不能再选;之后照常补弹添加那里的 Agent。
    await confirmBox();
    const release = wsl.hold();
    await btn(modal(), "换过去").click();
    await modal().waitFor({ state: "detached" });
    await until(async () => wsl.saves.length === 1, "发出换到发行版的保存");
    assert(await select.isDisabled(), "保存完之前下拉框不能再选");
    release();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "添加 WSL · Ubuntu 里的 Agent" }).waitFor({ timeout: 15000 });
    assert(!(await select.isDisabled()), "保存完以后下拉框又能选了");
    assert.equal(wsl.saves.length, 1, "点「换过去」才保存");
    assert.equal(wsl.saves[0].wsl_distro, "Ubuntu", "保存的是选的发行版");
    await page.keyboard.press("Escape");
    await modal().waitFor({ state: "detached" });
    assert.equal(await select.inputValue(), "Ubuntu", "下拉框换成了选的发行版");
  } finally {
    await leaveGlobalDir(wsl);
  }
  assert.equal(config().wsl_distro, undefined, "Go 端的全局目录没有换");
});

await step("设置页换全局目录：启动时打不开选的发行版、已退回 Windows 本机时，选回 Windows 本机直接换，换到别的发行版时原来位置写 Windows 本机", async () => {
  const wsl = await fakeWSL({ distros: ["Ubuntu", "Debian"], fallback: "Ubuntu" });
  try {
    const select = await openGlobalDir();
    await section("通用").getByText("现在用的是 Windows 本机的全局目录").waitFor();
    assert.equal(await select.inputValue(), "Ubuntu", "设置里仍记着打不开的发行版");

    // 换到别的发行版：先确认，原来位置是实际在用的 Windows 本机;取消。
    await select.selectOption("Debian");
    await modal().locator('[data-slot="dialog-title"]', { hasText: "把全局目录换到「WSL · Debian」？" }).waitFor({ timeout: 15000 });
    const text = await modal().textContent();
    assert(text.includes("「Windows 本机」全局目录里的文件夹留在原处") && !text.includes("WSL · Ubuntu"), `原来位置应写 Windows 本机:${text}`);
    await btn(modal(), "取消").click();
    await modal().waitFor({ state: "detached" });
    assert.equal(await select.inputValue(), "Ubuntu", "取消后仍是原来的选择");

    // 选回 Windows 本机：实际用的目录不变，不弹确认框，直接保存，也不弹添加 Agent。
    await select.selectOption("");
    await until(async () => wsl.saves.length === 1, "选回 Windows 本机直接保存");
    await settle();
    assert.equal(wsl.saves[0].wsl_distro ?? "", "", "保存的是 Windows 本机");
    assert.equal(await modal().count(), 0, "不弹确认框，也不弹添加 Agent");
  } finally {
    await leaveGlobalDir(wsl);
  }
});

await step("设置页:GitHub 令牌与同步设置都存在数据库里，只认这里填的", async () => {
  // sync.device、sync.last_pushed_at、sync.last_pushed_to 是同步状态(设备目录与上次推送),不是设置页填的
  const isSyncSetting = (k) => k.startsWith("sync.") && !["sync.device", "sync.last_pushed_at", "sync.last_pushed_to"].includes(k);
  const endpoint = ZIP_URL.replace(/\/delta\.zip$/, "");
  const field = (name, label) => section(name).locator('[data-slot="field"]', { hasText: label }).locator("input");
  const sidebarSync = () => page.locator(".a-left .nav-item", { hasText: "同步" });
  // 回到主界面后侧栏重读配置状态，等它变成预期的文字
  const sidebarSays = async (text, message) => {
    await sidebarSync().filter({ hasText: text }).waitFor({ timeout: 5000 }).catch(() => assert.fail(message));
  };
  // 没配置好同步时侧栏没有同步那一行(回到主界面后侧栏重读配置状态，等它消失)
  const sidebarHidesSync = async (message) => {
    await page.locator(".a-left .nav-item", { hasText: "设置" }).waitFor();
    await sidebarSync().waitFor({ state: "detached", timeout: 5000 }).catch(() => assert.fail(message));
  };
  const open = async () => {
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    await field("GitHub", "个人访问令牌").waitFor();
  };
  await sidebarHidesSync("没填同步设置时侧栏不显示同步");
  await open();
  assert(await btn(section("GitHub"), "保存").isDisabled(), "没改时不能保存");
  assert((await field("GitHub", "个人访问令牌").getAttribute("type")) === "password", "令牌输入框应遮住内容");
  const pending = (name) => section(name).locator(".save-pending", { hasText: "有改动，点保存才生效" });
  assert((await pending("GitHub").count()) === 0, "没改时不提示要保存");
  await field("GitHub", "个人访问令牌").fill("ghp_e2e_token");
  assert((await pending("GitHub").count()) === 1, "改了还没保存时应提示点保存才生效");
  await btn(section("GitHub"), "保存").click();
  await toast("已保存 GitHub 令牌");
  await settle();
  assert((await pending("GitHub").count()) === 0, "保存后不再提示要保存");

  // 只填存储桶时缺密钥，仍是未配置
  await field("同步", /^存储桶$/).fill("e2e-bucket");
  await btn(section("同步"), "保存").click();
  await toast("已保存同步设置");
  await settle();
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await sidebarHidesSync("只填了存储桶时仍是未配置，侧栏不显示同步");

  await open();
  await field("同步", "服务地址").fill(endpoint);
  await field("同步", "Access Key ID").fill("AKIDE2E");
  await field("同步", "Secret Access Key").fill("e2e-secret");
  // 文件夹、保留份数是高级项，没填过时收着，点「高级」才出现
  assert((await field("同步", "文件夹").count()) === 0, "没填过时高级项应收着");
  await btn(section("同步"), "高级").click();
  await field("同步", "文件夹").fill(" /team/mechbox/ ");
  await field("同步", "保留份数").fill("5");
  await section("同步").locator('[data-slot="field"]', { hasText: "自动推送" }).locator("select").selectOption({ label: "每天" });
  // 保存拖慢、没等它完成就回到主界面：保存期间输入框不可改，保存完成后侧栏仍要跟上
  const slowSent = page.waitForResponse((r) => r.request().postData()?.includes("AKIDE2E"));
  slowSent.catch(() => {});
  const slowSave = async (route) => {
    if (!route.request().postData()?.includes("AKIDE2E")) return route.continue();
    await new Promise((r) => setTimeout(r, 1000));
    await route.continue();
  };
  await page.route("**/wails/runtime", slowSave);
  await btn(section("同步"), "保存").click();
  assert(await field("同步", /^存储桶$/).isDisabled(), "保存期间输入框应不可改");
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await slowSent;
  await page.unroute("**/wails/runtime", slowSave);
  // 开了每天自动推送，保存后立即推一次;服务地址是 zip 服务、不是 S3,推送失败，侧栏改写推送失败
  await sidebarSays("推送失败", "保存晚于回到主界面完成时，侧栏也应跟上：自动推送失败后显示推送失败");
  const stored = config();
  assert.deepStrictEqual(
    Object.fromEntries(Object.entries(stored).filter(([k]) => k === "github_token" || isSyncSetting(k))),
    {
      github_token: "ghp_e2e_token", "sync.endpoint": endpoint, "sync.bucket": "e2e-bucket", "sync.folder": "team/mechbox",
      "sync.access_key_id": "AKIDE2E", "sync.secret_access_key": "e2e-secret", "sync.keep": "5", "sync.auto_push": "daily",
    },
    "令牌与同步设置应存在数据库的 config 表里",
  );

  // 重新载入后仍在;侧栏与同步框认设置页的值，列出备份发到设置页填的服务地址(zip 服务上没有这个存储桶，列出报错)
  await page.reload();
  await page.waitForSelector(".a-list");
  await sidebarSays("推送失败", "重新载入后侧栏应仍显示推送失败");
  await sidebarSync().click();
  assert((await modal().locator('[data-slot="notice"][data-alert]', { hasText: "未配置" }).count()) === 0, "填好同步设置后不应提示未配置");
  await modal().locator('[data-slot="notice"]', { hasText: "推送失败，S3 上没有新备份" }).waitFor({ timeout: 5000 }).catch(() => assert.fail("同步弹窗应写出上一次推送失败的原因"));
  await btn(modal(), "从 S3 拉回…").click();
  await toast("", "error");
  assert(fs.readFileSync(`${ZIP_DIR}/../zip.log`, "utf8").includes("GET /e2e-bucket?list-type=2"), "列出备份应发到设置页填的服务地址");
  await page.keyboard.press("Escape");
  await open();
  assert((await field("GitHub", "个人访问令牌").inputValue()) === "ghp_e2e_token", "重新载入后令牌应仍在");
  assert((await field("同步", /^存储桶$/).inputValue()) === "e2e-bucket", "重新载入后存储桶应仍在");
  assert((await field("同步", "Secret Access Key").inputValue()) === "e2e-secret", "重新载入后密钥应仍在");
  assert((await field("同步", "文件夹").inputValue()) === "team/mechbox", "文件夹应去掉首尾的 / 存下；填过的高级项默认展开");
  // 规整后和存着的一样(只多了首尾的 /):保存后不再显示有改动
  await field("同步", "文件夹").fill("team/mechbox/");
  assert((await pending("同步").count()) === 1, "改了文件夹应提示要保存");
  await btn(section("同步"), "保存").click();
  await toast("已保存同步设置");
  await settle();
  await pending("同步").waitFor({ state: "detached", timeout: 5000 }).catch(() => assert.fail("规整后和存着的一样时，保存后不应再提示要保存"));
  assert((await field("同步", "文件夹").inputValue()) === "team/mechbox", "保存后输入框换成规整后的值");
  assert((await section("同步").getByText(/这台机器的备份放在 team\/mechbox\/.+-[0-9a-f]{6}\//).count()) === 1, "应写出这台机器的设备目录");

  // 全部清空：从数据库删掉，回到未配置
  await field("GitHub", "个人访问令牌").fill("");
  await btn(section("GitHub"), "保存").click();
  await toast("已保存 GitHub 令牌");
  await settle();
  for (const label of ["服务地址", /^存储桶$/, "文件夹", "Access Key ID", "Secret Access Key", "保留份数"]) await field("同步", label).fill("");
  await section("同步").locator('[data-slot="field"]', { hasText: "自动推送" }).locator("select").selectOption({ label: "关闭" });
  await btn(section("同步"), "保存").click();
  await toast("已保存同步设置");
  await settle();
  assert(!Object.keys(config()).some((k) => k === "github_token" || isSyncSetting(k)), "清空后数据库里不应再有令牌与同步设置");
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await sidebarHidesSync("清空后回到未配置，侧栏不再显示同步");
});

await step("设置页 Agent 分区：显示勾选、手填添加(改了出错的那一项报错就不再显示) / 编辑迁移 / 移除 Agent、共用目录卸载", async () => {
  const agents = () => page.locator('.settings [data-slot="card"]', { has: page.locator('[data-slot="card-title"]', { hasText: /^Agent$/ }) });
  const row = (name) => agents().locator(".set-row", { hasText: name });
  const shownSwitch = (name) => row(name).locator('[role="switch"]');
  const open = async () => {
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    await page.locator('.settings [role="switch"]').first().waitFor();
  };
  const back = async () => {
    await page.locator(".titlebar button[title='返回技能库']").click();
    await page.waitForSelector(".a-list");
    await settle();
  };
  // fillAgent 填手填表单:globals 是全局技能目录(第 2 个起点「添加目录」再填)。
  const fillAgent = async (name, globals, project) => {
    await modal().locator('[data-slot="input"]').nth(0).fill(name);
    const global = modal().locator(".agent-directories.global_directories");
    for (const [i, dir] of [globals].flat().entries()) {
      if (i > 0) await global.locator(".add-directory").click();
      await global.locator('[data-slot="input"]').nth(i).fill(dir);
    }
    await modal().locator('.agent-directories.project_directories [data-slot="input"]').first().fill(project);
  };
  const installTo = async (skill, agentName) => {
    await openDrawer(skill);
    await drawer().locator(".install-to select").nth(0).selectOption("0");
    await pickAgents(drawer(), [agentName]);
    await btn(drawer(), "安装").click();
    await toast(`已安装「${skill}」`);
    await settle();
  };
  // slow 把匹配的绑定调用拖慢，模拟慢请求;返回撤销函数。
  const slow = async (match) => {
    const handler = async (route) => {
      if (route.request().postData()?.includes(match)) await new Promise((r) => setTimeout(r, 700));
      await route.continue();
    };
    await page.route("**/wails/runtime", handler);
    return () => page.unroute("**/wails/runtime", handler);
  };
  const groupChip = (name) => page.locator(".gchip", { hasText: name });

  // 新数据库里先添加的 Claude Code、Codex:检测到的不另标，默认勾上，和其他 Agent 一样能编辑、移除。
  await open();
  for (const name of ["Claude Code", "Codex"]) {
    assert((await row(name).locator('[data-slot="badge"]', { hasText: "未检测到" }).count()) === 0, `${name} 检测到了，不应标未检测到`);
    assert((await shownSwitch(name).getAttribute("aria-checked")) === "true", `${name} 默认应显示`);
    assert((await row(name).getByRole("button", { name: "编辑" }).count()) === 1, `${name} 应能编辑`);
  }

  // 显示勾选：连着关掉两个、保存还没完成就返回，主界面也按最后的勾选;存进数据库，重新载入后仍关着。
  let unslow = await slow("agents_shown");
  await shownSwitch("Codex").click();
  await shownSwitch("Claude Code").click();
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await settle();
  await unslow();
  const projB = page.locator(".a-right li", { has: page.locator(".nav-item.proj", { hasText: "proj-b" }) });
  if ((await projB.locator(".nav-item.proj").getAttribute("aria-expanded")) !== "true") await projB.locator(".nav-item.proj .proj-toggle").click();
  for (const name of ["Codex", "Claude Code"]) {
    assert((await projB.locator(".nav-item.sub", { hasText: name }).count()) === 0, `右栏不应列出不显示的 ${name}`);
  }
  await openDrawer("alpha");
  await drawer().locator(".install-to select").nth(0).selectOption({ label: "proj-b" });
  assert(!(await agentOptions(drawer())).some((n) => n.includes("Codex")), "安装到…不应列出 Codex");
  await closeDrawer();
  assert.deepStrictEqual(JSON.parse(appConfig().agents_shown), { codex: false, "claude-code": false });
  await page.reload();
  await page.waitForSelector(".a-list");
  await open();
  assert((await shownSwitch("Codex").getAttribute("aria-checked")) === "false", "重新载入后 Codex 应仍不显示");
  await shownSwitch("Codex").click();
  await shownSwitch("Claude Code").click();
  await settle();

  // 手填添加：名称要填，全局技能目录必须在用户主目录里面。改了出错的那一项，那一项的报错立刻不再显示，别的项的报错还在。
  await addAgentByHand(agents());
  await fillAgent("", "/opt/my-agent/skills", ".my-agent/skills");
  const fieldError = (text, field = modal()) => field.locator('[data-slot="field-error"]', { hasText: text });
  await btn(modal(), "添加").click();
  assert((await fieldError("填写名称").count()) === 1, "没填名称应被拦下");
  assert((await fieldError("用户主目录里面").count()) === 1, "主目录外的全局目录应被拦下");
  await modal().locator('[data-slot="input"]').nth(0).fill("My Agent");
  await fieldError("填写名称").waitFor({ state: "detached" });
  assert((await fieldError("用户主目录里面").count()) === 1, "只改名称，全局目录的报错应还在");
  // 报错写出了 /opt/my-agent/skills 这一行：添加空行、填别的行、去掉别的行都不算改了它，报错还在。
  const globalDirs = modal().locator(".agent-directories.global_directories");
  await globalDirs.locator(".add-directory").click();
  assert((await fieldError("用户主目录里面").count()) === 1, "添加一个空行不应清掉报错");
  await globalDirs.locator('[data-slot="input"]').nth(1).fill("~/.my-agent-extra/skills");
  assert((await fieldError("用户主目录里面").count()) === 1, "改了别的行，写出那一行的报错应还在");
  await globalDirs.locator(".remove-directory").nth(1).click();
  assert((await fieldError("用户主目录里面").count()) === 1, "去掉别的行，写出那一行的报错应还在");
  await globalDirs.locator('[data-slot="input"]').first().fill("~/.my-agent/skills");
  await fieldError("用户主目录里面").waitFor({ state: "detached" });
  // 项目里的技能目录一个在另一个里面：去掉多出来的那一行，报错不再显示。
  const projectDirs = modal().locator(".agent-directories.project_directories");
  await projectDirs.locator(".add-directory").click();
  await projectDirs.locator('[data-slot="input"]').nth(1).fill(".my-agent/skills/more");
  await btn(modal(), "添加").click();
  assert((await fieldError("一个在另一个里面", projectDirs).count()) === 1, "项目里一个目录在另一个里面应被拦下");
  await projectDirs.locator(".remove-directory").nth(1).click();
  await fieldError("一个在另一个里面", projectDirs).waitFor({ state: "detached" });
  // 经符号链接才算同一个的全局目录界面查不出，由技能库按字段报在全局技能目录下面;去掉那一行，报错同样不再显示。
  fs.mkdirSync(`${HOME}/.my-agent/skills`, { recursive: true });
  fs.symlinkSync(`${HOME}/.my-agent`, `${HOME}/.my-agent-link`);
  await globalDirs.locator(".add-directory").click();
  await globalDirs.locator('[data-slot="input"]').nth(1).fill("~/.my-agent-link/skills");
  await btn(modal(), "添加").click();
  await fieldError("一个在另一个里面", globalDirs).waitFor();
  await globalDirs.locator(".remove-directory").nth(1).click();
  await fieldError("一个在另一个里面", globalDirs).waitFor({ state: "detached" });
  fs.rmSync(`${HOME}/.my-agent-link`);
  await btn(modal(), "添加").click();
  await toast("已添加 Agent「My Agent」");
  await settle();
  assert((await row("My Agent").locator('[data-slot="badge"]', { hasText: "未检测到" }).count()) === 0, "手填添加的 Agent 没填检测目录是不检测，不应标未检测到");
  assert((await shownSwitch("My Agent").getAttribute("aria-checked")) === "true", "手填添加的 Agent 默认应显示");
  await back();

  // 装到自定义 Agent。
  await installTo("alpha", "My Agent");
  await installTo("gamma", "My Agent");
  await installTo("delta", "My Agent");
  assert(fs.existsSync(`${HOME}/.my-agent/skills/alpha/SKILL.md`), "alpha 应装进自定义 Agent 的全局目录");
  await closeDrawer();

  // 改目录并迁移：新目录已有同名文件夹的 gamma 不搬、列出来;新目录里同名那一份读不了的 delta 不搬、写明读不了;alpha 原样搬过去。
  fs.mkdirSync(`${HOME}/.my-agent2/skills/gamma`, { recursive: true });
  fs.writeFileSync(`${HOME}/.my-agent2/skills/gamma/note.txt`, "already here");
  fs.mkdirSync(`${HOME}/.my-agent2/skills/delta`, { recursive: true });
  fs.writeFileSync(`${HOME}/.my-agent2/skills/delta/SKILL.md`, "---\nname: delta\n---\n", { mode: 0 });
  await open();
  await btn(row("My Agent"), "编辑").click();
  await modal().locator('[data-slot="input"]').nth(1).fill("~/.my-agent2/skills");
  await btn(modal(), "保存").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "改 Agent「My Agent」的目录" }).waitFor();
  for (const skill of ["alpha", "gamma", "delta"]) {
    assert((await modal().locator('[data-slot="list-row"]', { hasText: `${skill} · 全局` }).count()) === 1, `迁移确认框应列出受影响的 ${skill}`);
  }
  await modal().locator('[data-slot="choice"]', { hasText: "迁移到新目录" }).click();
  await btn(modal(), "保存").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "已保存 Agent「My Agent」" }).waitFor();
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "gamma" }).count()) === 1, "应列出没搬的 gamma");
  assert((await modal().innerText()).includes("迁移了 1 处；2 处没有迁移，这个 Agent 在那里不再算已装。"), "汇总应写 gamma、delta 两处没有迁移、不再算已装");
  const unreadable = modal().locator('[data-slot="list-row"]', { hasText: "delta" });
  assert((await unreadable.count()) === 1 && (await unreadable.innerText()).includes("新目录里的那一份读不了"), "新目录里那一份读不了的 delta 应写明读不了");
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "alpha" }).count()) === 0, "alpha 搬过去了，不应列出");
  await btn(modal(), "知道了").click();
  await settle();
  assert(fs.existsSync(`${HOME}/.my-agent2/skills/alpha/SKILL.md`) && !fs.existsSync(`${HOME}/.my-agent/skills/alpha`), "alpha 应原样搬到新目录");
  assert(fs.existsSync(`${HOME}/.my-agent/skills/gamma/SKILL.md`), "没搬的 gamma 留在旧目录");
  assert(fs.existsSync(`${HOME}/.my-agent/skills/delta/SKILL.md`), "没搬的 delta 留在旧目录");
  fs.rmSync(`${HOME}/.my-agent2/skills/delta`, { recursive: true });
  assert((await row("My Agent").locator(".font-mono", { hasText: "~/.my-agent2/skills" }).count()) === 1, "应显示新目录");
  await back();

  // 只有空组的组安装时改目录，也要问是否迁移;迁移后组安装还在。
  await page.locator(".a-left .nav-sec", { hasText: "组" }).locator("button[title='新建组']").click();
  await modal().locator('[data-slot="input"]').fill("空组");
  await btn(modal(), "创建").click();
  await toast("已创建组「空组」");
  await settle();
  await selectScope("My Agent", "proj-b");
  await groupChip("空组").click();
  await toast("已把「空组」组安装到");
  await settle();
  await clearScope();
  await open();
  await btn(row("My Agent"), "编辑").click();
  await modal().locator('[data-slot="input"]').nth(2).fill(".my-agent-p/skills");
  await btn(modal(), "保存").click();
  await modal().locator('[data-slot="hint"]', { hasText: "有 1 个组安装" }).waitFor();
  await modal().locator('[data-slot="choice"]', { hasText: "迁移到新目录" }).click();
  await btn(modal(), "保存").click();
  await toast("已保存 Agent「My Agent」");
  await settle();

  // 添加时连按两次 Enter 只添加一个。Twin 也读 My Agent 的目录，又多读一个自己的：目录列表不同，各占一行。
  await addAgentByHand(agents());
  await fillAgent("Twin", ["~/.my-agent2/skills", "~/.twin/skills"], ".twin/skills");
  unslow = await slow('"Twin"');
  await modal().locator('[data-slot="input"]').nth(2).press("Enter");
  await modal().locator('[data-slot="input"]').nth(2).press("Enter");
  await toast("已添加 Agent「Twin」");
  await settle();
  await unslow();
  assert((await row("Twin").count()) === 1, "连按 Enter 只应添加一个 Twin");
  await back();
  await selectScope("My Agent", "proj-b");
  assert((await groupChip("空组").getAttribute("aria-pressed")) === "true", "迁移后空组的组安装应还在");
  await clearScope();

  // 共用目录：同一个目录的另一个 Agent 不用再装就算已装;从其中一个卸载时提示还被谁共用，确认后删除文件夹。
  await openDrawer("alpha");
  const tableRow = (label) => drawer().locator(".scope-table tbody tr", { hasText: label });
  assert((await tableRow("Twin · 全局").count()) === 1, "共用目录的 Twin 应算已装");
  await tableRow("Twin · 全局").locator('[role="switch"]').click();
  await modal().locator('[data-slot="notice"]', { hasText: "还被 My Agent 共用" }).waitFor();
  await btn(modal(), "卸载").click();
  await toast("已卸载「alpha」");
  await settle();
  assert(!fs.existsSync(`${HOME}/.my-agent2/skills/alpha`), "卸载后共用的文件夹应删除");
  assert((await tableRow("My Agent · 全局").count()) === 0, "共用的 My Agent 也不再算已装");
  await closeDrawer();

  // 组卸载也一样：只靠这个组安装留着的共用文件夹，卸载前提示还被谁共用。
  await selectScope("Twin");
  await groupChip("空组").click();
  await toast("已把「空组」组安装到");
  await settle();
  await openDrawer("beta");
  await drawer().locator("select.chip-add").selectOption({ label: "空组" });
  await toast("已把「beta」加入「空组」");
  await settle();
  await closeDrawer();
  assert(fs.existsSync(`${HOME}/.my-agent2/skills/beta/SKILL.md`), "beta 应随组装进共用目录");
  await groupChip("空组").click();
  await modal().locator('[data-slot="list-row"]', { hasText: "My Agent 在用" }).waitFor();
  await btn(modal(), "卸载").click();
  await toast("已卸载「空组」");
  await settle();
  assert(!fs.existsSync(`${HOME}/.my-agent2/skills/beta`), "组卸载后共用的文件夹应删除");
  await clearScope();

  // 不显示的 Agent 在已在用的地方选中后，换到别的地方不会仍装到它。
  await installTo("alpha", "Twin");
  await closeDrawer();
  await open();
  await shownSwitch("Twin").click();
  await settle();
  await back();
  await openDrawer("beta");
  await drawer().locator(".install-to select").nth(0).selectOption("0");
  await pickAgents(drawer(), ["Twin"]);
  await drawer().locator(".install-to select").nth(0).selectOption({ label: "proj-b" });
  assert(!(await drawer().locator(".agent-pick").textContent()).includes("Twin"), "换到 proj-b 后不应仍勾着 Twin");
  await pickAgents(drawer(), ["Claude Code"]);
  await btn(drawer(), "安装").click();
  await toast("已安装「beta」到 Claude Code · proj-b");
  await settle();
  await tableRow("Claude Code · proj-b").locator('[role="switch"]').click();
  await toast("已卸载「beta」");
  await settle();
  await closeDrawer();

  // 移除：还有别的 Agent 在读的文件夹即使选了一并删除也保留，确认框里写明;移除后回到候选池。
  await open();
  await btn(row("My Agent"), "移除").click();
  await modal().locator('[data-slot="notice"]', { hasText: "还有别的 Agent 在用" }).waitFor();
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "Twin 在用" }).count()) === 1, "确认框应写明 Twin 还在用");
  await modal().locator('[data-slot="choice"]', { hasText: "同时删除已安装的文件夹" }).click();
  await btn(modal(), "移除").click();
  await toast("已移除 Agent「My Agent」");
  await settle();
  assert((await row("My Agent").count()) === 0, "移除后不再列出");
  assert(fs.existsSync(`${HOME}/.my-agent2/skills/alpha/SKILL.md`), "Twin 还在用的文件夹应保留");
  await btn(agents(), "添加 Agent").click();
  await modal().locator(".pool-agent", { hasText: "My Agent" }).waitFor();
  await btn(modal(), "取消").click();
  // 移除默认保留文件夹(从 Mechbox 移除不等于卸载这个 Agent)。
  await btn(row("Twin"), "移除").click();
  assert(await modal().locator('[data-slot="choice"]', { hasText: "保留已安装的文件夹" }).locator('input[type="radio"]').isChecked(), "移除 Agent 默认应选保留文件夹");
  await btn(modal(), "移除").click();
  await toast("已移除 Agent「Twin」");
  await settle();
  assert(fs.existsSync(`${HOME}/.my-agent2/skills/alpha/SKILL.md`), "移除 Twin 时默认保留文件夹");
  fs.rmSync(`${HOME}/.my-agent2/skills/alpha`, { recursive: true });
  await back();
});

await step("项目里共用一个目录的 Agent 合成一处：右栏、弹层、胶囊、安装表只列一次，叫那几个 Agent 的名字;卸载不再另说共用", async () => {
  const agents = () => section("Agent");
  const open = async () => {
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    await page.locator('.settings [role="switch"]').first().waitFor();
  };
  const back = async () => {
    await page.locator(".titlebar button[title='返回技能库']").click();
    await page.waitForSelector(".a-list");
    await settle();
  };
  const add = async (name, global) => {
    await addAgentByHand(agents());
    const fields = modal().locator('[data-slot="input"]');
    await fields.nth(0).fill(name);
    await fields.nth(1).fill(global);
    await fields.nth(2).fill(".shared-p/skills");
    await btn(modal(), "添加").click();
    await toast(`已添加 Agent「${name}」`);
    await settle();
  };
  // 全局目录各是各的，项目目录相同。
  await open();
  await add("Lefty", "~/.lefty/skills");
  await add("Righty", "~/.righty/skills");
  await back();

  const proj = page.locator(".a-right .nav-item.proj", { hasText: "proj-b" });
  if ((await proj.getAttribute("aria-expanded")) !== "true") await proj.locator(".proj-toggle").click();
  await page.locator('.a-right .nav-item.proj[aria-expanded="true"]', { hasText: "proj-b" }).waitFor({ timeout: 3000 });
  // 手填添加的 Agent 不检测;显示开关没动过时照样显示，折起来时点开"其他 N 个 Agent"。
  const inProj = page.locator(".a-right li", { has: page.locator(".nav-item.proj", { hasText: "proj-b" }) });
  const more = inProj.locator(".nav-item.more", { hasText: "其他" });
  if (await more.count()) await more.click();
  const railRows = (text) => inProj.locator(".nav-item.sub", { hasText: text });
  // 自定义 Agent 的先后不按添加顺序，名字里两个都在就行。
  assert((await railRows("Lefty").count()) === 1 && (await railRows("Righty").count()) === 1, `proj-b 里 Lefty 与 Righty 应合成一行，实际:${(await inProj.innerText()).replace(/\n/g, " / ")}`);
  const merged = (await railRows("Lefty").locator(".truncate").textContent()).trim();
  assert(/^(Lefty、Righty|Righty、Lefty)$/.test(merged), `合成的一行应叫这两个 Agent 的名字，实际:${merged}`);

  // 打开这一处的作用域页，摘要标题叫那几个 Agent 的名字。
  await selectScope(merged, "proj-b");
  assert((await page.locator(".scope-sees").textContent()).startsWith(`${merged} 在 proj-b 的目录里有`), `摘要标题应叫 ${merged} · proj-b`);
  assert((await railRows(merged).getAttribute("data-active")) === "true", "右栏合成的一行应选中");
  await clearScope();

  // "安装到…"里合成一个选项;装一次，安装表只列一行。
  await openDrawer("alpha");
  await drawer().locator(".install-to select").nth(0).selectOption({ label: "proj-b" });
  assert((await agentOptions(drawer())).filter((n) => n.includes("Righty")).length === 1, "安装到…里 Lefty 与 Righty 应合成一个选项");
  await pickAgents(drawer(), [merged]);
  await btn(drawer(), "安装").click();
  await toast(`已安装「alpha」到 ${merged} · proj-b`);
  await settle();
  assert(fs.existsSync(`${HOME}/code/proj-b/.shared-p/skills/alpha/SKILL.md`), "alpha 应装进项目里共用的目录");
  const tableRows = drawer().locator(".scope-table tbody tr", { hasText: "Righty" });
  assert((await tableRows.count()) === 1, "安装表里共用的一处只列一行");

  // 卸载：名字里已写着这几个 Agent,不再弹出共用的提示。
  await tableRows.locator('[role="switch"]').click();
  await toast("已卸载「alpha」");
  await settle();
  assert(!fs.existsSync(`${HOME}/code/proj-b/.shared-p/skills/alpha`), "卸载后共用的文件夹应删除");
  await closeDrawer();

  await open();
  for (const name of ["Lefty", "Righty"]) {
    await btn(agents().locator(".set-row", { hasText: name }), "移除").click();
    await btn(modal(), "移除").click();
    await toast(`已移除 Agent「${name}」`);
    await settle();
  }
  await back();
});

await step("添加 Agent：候选池检测到的置顶、能搜索、勾选添加;独有的目录已有 Agent 在读时标出;全局目录列表相同的合成一行", async () => {
  const agents = () => section("Agent");
  const open = async () => {
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    await page.locator('.settings [role="switch"]').first().waitFor();
  };
  const back = async () => {
    await page.locator(".titlebar button[title='返回技能库']").click();
    await page.waitForSelector(".a-list");
    await settle();
  };
  // 像升级前那样手填过一个读 ~/.cursor/skills、.cursor/skills 的 Agent。
  await open();
  await addAgentByHand(agents());
  const fields = modal().locator('[data-slot="input"]');
  await fields.nth(0).fill("Old Cursor");
  await fields.nth(1).fill("~/.cursor/skills");
  await fields.nth(2).fill(".cursor/skills");
  await btn(modal(), "添加").click();
  await toast("已添加 Agent「Old Cursor」");
  await settle();

  await btn(agents(), "添加 Agent").click();
  const pool = modal().locator(".pool-agent");
  await pool.first().waitFor();
  const detected = await pool.evaluateAll((rows) => rows.map((r) => !!r.querySelector(".pool-detected")));
  assert(detected.indexOf(false) < 0 || detected.slice(detected.indexOf(false)).every((d) => !d), `检测到的应排在前面:${detected}`);
  const search = modal().locator('input[placeholder="按名称或目录搜索"]');
  await search.fill("cursor");
  assert.deepEqual(await pool.locator("b").allTextContents(), ["Cursor"], "按名称搜索只留 Cursor");
  assert((await pool.locator(".pool-already-read").count()) === 1, "Cursor 独有的 .cursor/skills 已有 Old Cursor 在读，应标出");
  await search.fill(".agents/skills");
  const cline = pool.filter({ has: page.locator("b", { hasText: /^Cline$/ }) });
  assert((await cline.count()) === 1, "按目录搜索应找到 Cline");
  assert((await cline.locator(".pool-already-read").count()) === 0, "Cline 只读许多 Agent 都读的 .agents/skills,不标");
  await cline.locator('input[type="checkbox"]').check();
  await btn(modal(), "添加 1 个").click();
  await toast("已添加 Agent「Cline」");
  await settle();
  assert((await agents().locator(".set-row", { hasText: "Cline" }).count()) === 1, "Cline 应出现在已添加的 Agent 里");
  await back();

  // Codex、Cline 全局都只读 ~/.agents/skills:右栏全局合成一行。
  const globalRows = page.locator(".a-right ul").first().locator(".nav-item.sub");
  const names = (await globalRows.allTextContents()).map((x) => x.trim());
  assert(names.some((n) => /^(Cline、Codex|Codex、Cline)/.test(n)), `右栏全局应合成一行「Cline、Codex」,实际:${names.join(" / ")}`);

  await open();
  for (const name of ["Old Cursor", "Cline"]) {
    await btn(agents().locator(".set-row", { hasText: name }), "移除").click();
    await btn(modal(), "移除").click();
    await toast(`已移除 Agent「${name}」`);
    await settle();
  }
  await back();
});

await step("目录输入框能从下拉里选也能自己填(填进去后那组目录的报错不再显示);恢复默认先说清改哪些、移除哪些手填 Agent,确认后收录的换回内置值、手填的移除且不回候选池", async () => {
  const agents = () => section("Agent");
  const row = (name) => agents().locator(".set-row", { hasText: name });
  const menu = () => page.locator(".directory-menu");
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  await page.locator('.settings [role="switch"]').first().waitFor();

  // 编辑 Claude Code:点箭头列出候选，先列它的默认目录(内置的值),再列其他 Agent 用到的;输入时按文字过滤。只改名字。
  await btn(row("Claude Code"), "编辑").click();
  const global = modal().locator(".agent-directories.global_directories");
  await global.locator(".directory-options").first().click();
  await menu().waitFor();
  const groups = await menu().locator('[role="group"]').evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
  assert.deepEqual(groups, ["这个 Agent 的默认目录", "其他 Agent 用到的目录"], `下拉应先列默认目录再列其他 Agent 的:${groups}`);
  assert.deepEqual(await menu().locator('[role="group"]').first().locator(".directory-option").allTextContents(), ["~/.claude/skills"]);
  assert((await menu().locator(".directory-option", { hasText: "~/.cursor/skills" }).count()) === 1, "其他 Agent 用到的目录里应有 ~/.cursor/skills");
  await global.locator('[data-slot="input"]').first().press("Escape");
  await menu().waitFor({ state: "detached" });
  assert((await modal().count()) === 1, "Esc 只收起下拉，不关弹窗");
  await modal().locator('[data-slot="input"]').nth(0).fill("Claude Work");
  await btn(modal(), "保存").click();
  await toast("已保存 Agent「Claude Work」");
  await settle();

  // 手填添加：项目目录从下拉里挑一个;全局目录自己填。
  await addAgentByHand(agents());
  await modal().locator('[data-slot="input"]').nth(0).fill("Hand Agent");
  await modal().locator('.agent-directories.global_directories [data-slot="input"]').first().fill("~/.hand/skills");
  const project = modal().locator(".agent-directories.project_directories");
  // 项目目录没填时点添加报错;从下拉里填进一个，报错不再显示。
  await btn(modal(), "添加").click();
  const projectRequired = project.locator('[data-slot="field-error"]', { hasText: "填写项目里的技能目录" });
  await projectRequired.waitFor();
  await project.locator(".directory-options").first().click();
  await menu().locator(".directory-option").filter({ hasText: /^\.claude\/skills$/ }).dispatchEvent("mousedown");
  await menu().waitFor({ state: "detached" });
  await projectRequired.waitFor({ state: "detached" });
  await project.locator('[data-slot="input"]').first().fill(".clau");
  await menu().waitFor();
  assert.deepEqual(await menu().locator(".directory-option").allTextContents(), [".claude/skills"], "输入时按文字过滤");
  await menu().locator(".directory-option", { hasText: ".claude/skills" }).dispatchEvent("mousedown");
  await menu().waitFor({ state: "detached" });
  assert.equal(await project.locator('[data-slot="input"]').first().inputValue(), ".claude/skills", "选中的候选应填进输入框");
  await project.locator('[data-slot="input"]').first().fill(".hand/skills");
  await btn(modal(), "添加").click();
  await toast("已添加 Agent「Hand Agent」");
  await settle();

  // 恢复默认：确认框写出改哪些 Agent、移除哪些手填 Agent(候选池里手填的一并删掉)。
  await btn(agents(), "恢复默认").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "把 Agent 设置恢复默认" }).waitFor();
  assert((await modal().locator(".reset-changed [data-slot=\"list-row\"]", { hasText: "名称：Claude Work → Claude Code" }).count()) === 1, "应写出 Claude Work 换回 Claude Code");
  assert((await modal().locator(".reset-removed [data-slot=\"list-row\"]", { hasText: "Hand Agent" }).count()) === 1, "应列出要移除的 Hand Agent");
  assert((await modal().locator('[data-slot="hint"]', { hasText: "候选池里手填的" }).count()) === 1, "应说明候选池里手填的也删掉");
  await page.screenshot({ path: path.join(SHOTS, "reset-agents.png") });
  await btn(modal(), "恢复默认").click();
  await toast("已恢复默认");
  await settle();
  assert((await row("Claude Code").count()) === 1 && (await row("Claude Work").count()) === 0, "Claude Code 应换回内置的名字");
  assert((await row("Hand Agent").count()) === 0, "手填的 Hand Agent 应移除");
  await btn(agents(), "添加 Agent").click();
  await modal().locator(".pool-agent").first().waitFor();
  for (const name of ["Hand Agent", "My Agent", "Old Cursor"]) {
    assert((await modal().locator(".pool-agent", { hasText: name }).count()) === 0, `手填的 ${name} 不应回到候选池`);
  }
  await btn(modal(), "取消").click();
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await settle();
});

// ============ 冲突与失败路径 ============
group("failures", ["drag", "settings"]);
await step("占用冲突：同名技能已在该作用域，安装被拦下并说明占用者", async () => {
  const dir = `${HOME}/code/other/gamma`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/SKILL.md`, '---\nname: gamma\ndescription: "another gamma"\n---\n');
  // 库里已有同名的 gamma:候选标出「库里已有同名」、默认不勾，确实要再勾上。
  await previewLocal(`${HOME}/code/other`);
  const candidate = modal().locator('[data-slot="list-row"]', { hasText: "gamma" });
  assert.equal(await candidate.locator(".candidate-same-name").count(), 1, "标出库里已有同名");
  assert(!(await candidate.locator("input[type=checkbox]").isChecked()), "库里已有同名的默认不勾");
  await candidate.locator("input[type=checkbox]").check();
  await btn(modal(), "入库所选").click();
  await toast("已入库 1 个技能");
  await settle();
  await selectScope("Claude Code");
  // 原 gamma 先占住 Claude Code 全局目录里的 gamma 文件夹
  const cards = card("gamma");
  await cards.nth(0).locator('[role="switch"]').click();
  await toast("已安装「gamma」");
  await settle();
  await cards.nth(1).locator('[role="switch"]').click();
  await toast("来自 ~/code/my-skills 的同名技能已装在", "error");
  // toast 上能点开占着文件夹的那个 gamma;toast 还在时切到了设置页，点它也回到主界面打开详情。
  await closeDrawer();
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  await page.locator(".settings").waitFor();
  await btn(page.locator('[data-slot="toast"][data-state="open"]'), "打开占用的技能").click();
  await drawer().waitFor();
  assert.equal(await page.locator(".settings").count(), 0, "离开了设置页");
  const occupierOpened = async () =>
    assert((await drawer().locator(".same-name-twin").textContent()).includes("~/code/other"), "打开的是来自 ~/code/my-skills 的那个，它的同名技能来自 ~/code/other");
  await occupierOpened();
  await closeDrawer();
  await clearScope();

  // 两个 gamma 一起装到 proj-b 的 Codex(那里还空着):计划里都能装，先装的那个占上以后，后一个装不上，结果里照样能点开占着的那个。
  const bar = page.locator(".pick-bar");
  for (const i of [0, 1]) await cards.nth(i).locator(".pick-box").click();
  await btn(bar, "安装到…").click();
  await modal().locator(".install-picked select").nth(0).selectOption({ label: "proj-b" });
  await pickAgents(modal(), ["codex"]);
  await btn(modal(), "安装").click();
  await modal().getByText("装上 1 个，1 个没装上").waitFor();
  await btn(modal(), "打开占用的技能").click();
  await drawer().waitFor();
  await occupierOpened();
  await closeDrawer();
  await selectScope("Codex", "proj-b");
  await card("gamma").locator('[role="switch"][aria-checked="true"]').click();
  await toast("已卸载「gamma」");
  await settle();
  await clearScope();
});

await step("组安装遇到外来文件夹：选择跳过，结果列出被跳过的成员", async () => {
  await selectScope("Codex");
  const dir = await scopeDir();
  fs.mkdirSync(path.join(dir, "delta"), { recursive: true });
  fs.writeFileSync(path.join(dir, "delta", "x.txt"), "hand made");
  await page.locator(".gchip", { hasText: "前端调试" }).click();
  await modal().locator('[data-slot="notice"][data-alert]', { hasText: "delta" }).waitFor();
  await modal().locator('[data-slot="choice"]', { hasText: "跳过这些成员" }).click();
  await btn(modal(), "安装").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "组安装「前端调试」" }).waitFor();
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "delta" }).locator('[data-slot="badge"]', { hasText: "已跳过" }).count()) === 1, "delta 应被跳过");
  const reason = await modal().locator('[data-slot="list-row"]', { hasText: "delta" }).textContent();
  assert(reason.includes("已存在，但不是从技能库装的") && reason.includes("~/") && !reason.includes("target already exists"), `跳过原因应是中文说明、路径缩写成 ~:${reason}`);
  await btn(modal(), "知道了").click();
  assert(fs.existsSync(path.join(dir, "delta", "x.txt")), "外来文件夹应保持原样");
  await page.locator(".gchip", { hasText: "前端调试" }).click(); // 卸载组安装，恢复
  await btn(modal(), "卸载").click();
  await settle();
  await clearScope();
});

await step("检查更新失败：来源读不到，列出没读成的来源", async () => {
  fs.renameSync(`${ZIP_DIR}/delta.zip`, `${ZIP_DIR}/delta.zip.bak`);
  try {
    await page.locator(".titlebar .tb-check").click();
    await modal().locator('[data-slot="dialog-title"]', { hasText: "检查更新" }).waitFor();
    assert((await modal().locator('[data-slot="list-row"]', { hasText: "delta.zip" }).locator('[data-slot="badge"]', { hasText: "检查失败" }).count()) === 1, "delta.zip 应检查失败");
    await btn(modal(), "知道了").click();
    await settle();
  } finally {
    fs.renameSync(`${ZIP_DIR}/delta.zip.bak`, `${ZIP_DIR}/delta.zip`);
  }
});

// ============ 移除 ============
group("remove", ["failures"]);
await step("移除技能(保留已安装的文件夹)", async () => {
  await openDrawer("delta");
  await btn(drawer(), "移除技能").click();
  await modal().locator('[data-slot="choice"]', { hasText: "保留已安装的文件夹" }).click();
  await btn(modal(), "移除").click();
  await toast("已移除");
  await settle();
  assert((await card("delta").count()) === 0, "卡片应消失");
  await drawer().waitFor({ state: "detached" });
  assert(fs.existsSync(path.join(claudeGlobal, "delta")), "保留时磁盘上的 delta 应还在");
});

await step("移除技能(同时删除已安装的文件夹)", async () => {
  await openDrawer("alpha");
  await btn(drawer(), "移除技能").click();
  await btn(modal(), "移除").click();
  await toast("已移除");
  await settle();
  assert(!fs.existsSync(path.join(claudeGlobal, "alpha")), "磁盘上的 alpha 应被删除");
});

await step("项目目录被移走 → 标记不在这台机器上 → 在项目页改项目位置", async () => {
  fs.renameSync(`${HOME}/code/proj-b`, `${HOME}/code/proj-b-moved`);
  await refocus();
  await settle();
  const row = page.locator(".a-right .nav-item.proj", { hasText: "proj-b" });
  // 作用域栏很窄：只画「严重」一级的图标，「不在这台机器上」留在 DOM 里、写在悬停提示里。
  await row.locator('.proj-missing[data-tone="critical"]', { hasText: "不在这台机器上" }).waitFor();
  // 进项目页就看得到项目不在这台机器上，从这里就能改项目位置。
  await row.click();
  const notice = page.locator(".project-missing");
  await notice.waitFor();
  assert((await notice.textContent()).includes("项目不在这台机器上"), "项目页说明项目不在这台机器上");
  await notice.locator(".relocate-project").click();
  await modal().locator('[data-slot="input"]').fill(`${HOME}/code/proj-b-moved`);
  await btn(modal(), "改位置").click();
  await toast("已把项目「proj-b-moved」指到");
  await settle();
  const moved = page.locator(".a-right .nav-item.proj", { hasText: "proj-b-moved" });
  assert((await moved.count()) === 1, "项目名应随新位置变化");
  assert((await moved.locator(".proj-missing").count()) === 0, "改位置后不应再标不在这台机器上");
  assert.equal(await page.locator(".project-missing").count(), 0, "改位置后项目页不再提醒");
});

await step("注销项目(删除项目里已安装的文件夹)", async () => {
  const row = page.locator(".a-right .nav-item.proj", { hasText: "proj-a" });
  await row.hover();
  await row.locator(".row-actions button[title='注销项目']").click();
  await btn(modal(), "注销").click();
  await toast("已注销项目");
  await settle();
  assert((await page.locator(".a-right .nav-item.proj", { hasText: "proj-a" }).count()) === 0, "项目应消失");
  // delta 已经"移除技能(保留已安装的文件夹)",库不再管它的文件夹，注销项目时也不删。
  const left = fs
    .readdirSync(`${HOME}/code/proj-a`, { recursive: true })
    .filter((f) => String(f).endsWith("SKILL.md") && !String(f).includes("delta/"));
  assert(left.length === 0, `项目里已安装的文件夹应被删除，剩余:${left}`);
});

// ============ 市场与 GitHub(需要网络) ============
group("network", ["remove"]);
await step("[网络] 填上 E2E_GITHUB_TOKEN 给的 GitHub 令牌", async () => {
  if (!GITHUB_TOKEN) return;
  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  const field = section("GitHub").locator('[data-slot="field"]', { hasText: "个人访问令牌" }).locator("input");
  await field.fill(GITHUB_TOKEN);
  await btn(section("GitHub"), "保存").click();
  await toast("已保存 GitHub 令牌");
  await settle();
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
});
await step("[网络] 技能市场搜索 → 入库", async () => {
  await page.locator(".titlebar .tb-market").click();
  await modal().locator("input").fill("frontend design");
  await btn(modal(), "搜索").click();
  await modal().locator('[data-slot="list-row"]').first().waitFor({ timeout: 30000 });
  await modal().locator('[data-slot="list-row"]').first().getByRole("button", { name: "入库", exact: true }).click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 90000 });
  await btn(modal(), "入库所选").click();
  await toast("已入库", undefined);
  await settle();
});

// previewSource 在入库对话框里填来源做入库预览，等到结果页出现;给了 ref 时先等下拉选中它。
async function previewSource(input, { ref = "" } = {}) {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill(input);
  if (ref) await waitRefs(ref);
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 90000 });
}
// expectSource 核对结果页的识别结果，以及限流提醒与 skills.sh 审计只在 GitHub 仓库出现。
async function expectSource(kind, label, ref) {
  const source = modal().locator(".fetch-source");
  assert((await source.locator('[data-slot="badge"]', { hasText: new RegExp(`^${kind}$`) }).count()) === 1, `应识别为${kind}`);
  assert((await source.getByText(label, { exact: true }).count()) === 1, `展示名称应为 ${label}`);
  if (ref) assert((await source.getByText(`分支 ${ref}`).count()) === 1, `应显示分支 ${ref}`);
  const github = kind === "GitHub 仓库";
  const tokenless = !GITHUB_TOKEN;
  assert.equal((await modal().getByText("匿名访问 GitHub API").count()) === 1, github && tokenless, "限流提醒只在没有令牌的 GitHub 仓库显示");
  assert.equal((await modal().getByRole("button", { name: "查看审计" }).count()) > 0, github, "只有 GitHub 仓库能查看审计");
}
await step("[网络] GitHub 仓库：下拉列出分支和 tag,默认分支已选中", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill("mattpocock/skills");
  await waitRefs("main");
  await refsTrigger().click();
  const branches = await refItems("分支");
  assert(branches.length > 1 && branches.includes("main"), `分支组应列出全部分支，实际 ${branches.length} 个`);
  assert((await refItems("Tag")).length > 0, "Tag 组应列出 tag");
  assert.equal(
    await refsMenu().locator('[data-slot="command-item"]', { hasText: "默认分支" }).locator(".font-mono").textContent(),
    "main",
    "默认分支应是 main",
  );
  await page.keyboard.press("Escape");
  await modal().getByRole("button", { name: "取消" }).click();
});

await step("[网络] GitHub tree 链接：下拉选中链接里的分支，目录由技能库解析", async () => {
  await previewSource("github.com/anthropics/skills/tree/main/skills/pdf", { ref: "main" });
  await expectSource("GitHub 仓库", "anthropics/skills", "main");
  assert.deepEqual(await candidateNames(), ["pdf"], "只应列仓库内目录下的技能");
  await page.keyboard.press("Escape");
});

// switchTreeRef 在 tree 链接上改选一个带斜杠的其他分支(分支随仓库变化，运行时从列表里挑),核对请求里只换掉了分支、
// 输入框里的文字没变;那个分支里可能没有链接里的目录，所以结果页与技能库给出的错误都算入库预览走通。
async function switchTreeRef(link, from) {
  await openFetch();
  const input = modal().locator('[data-slot="input"]').first();
  await input.fill(link);
  await waitRefs(from);
  assert.equal(await refsTrigger().getAttribute("disabled"), null, "输入里带了分支时下拉也可选");
  await refsTrigger().click();
  const branches = await refItems("分支");
  await page.keyboard.press("Escape");
  const to = branches.find((b) => b !== from && b.includes("/")) ?? branches.find((b) => b !== from);
  assert(to, "仓库里应有别的分支");
  await chooseRef(to);
  await btn(modal(), "入库预览").click();
  const review = modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" });
  const failure = modal().locator(".fetch-failure");
  await review.or(failure).waitFor({ timeout: 90000 });
  assert.deepEqual(previewRequests.at(-1), { input: link.replace(`/tree/${from}/`, `/tree/${to}/`), ref: to }, `应把链接里的 ${from} 换成 ${to}`);
  if (await failure.count()) {
    console.log(`    ${to} 里没有链接里的目录：`, await failure.textContent());
  } else {
    assert.equal(await modal().locator(".fetch-source").getByText(`分支 ${to}`).count(), 1, `结果页应显示分支 ${to}`);
    await btn(modal(), "返回").click();
  }
  await waitRefs(to);
  assert.equal(await input.inputValue(), link, "输入框里的文字不应改变");
  await page.keyboard.press("Escape");
}
await step("[网络] GitHub tree 链接：改选别的分支，只在请求里换掉链接里的分支", async () => {
  await switchTreeRef("github.com/anthropics/skills/tree/main/skills/pdf", "main");
});
await step("[网络] GitLab tree 链接：改选别的分支，只在请求里换掉链接里的分支", async () => {
  await switchTreeRef("https://gitlab.com/gitlab-org/ai/skills/-/tree/main/skills/adr-create", "main");
});

await step("[网络] GitHub raw SKILL.md 链接识别为直接下载", async () => {
  const link = "https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md";
  await previewSource(link);
  await expectSource("直接下载", link);
  assert.deepEqual(await candidateNames(), ["pdf"], "候选应为 pdf");
  await page.keyboard.press("Escape");
});

await step("[网络] GitLab tree 链接：识别为 Git 仓库，下拉选中链接里的分支，从链接里拆出仓库内目录", async () => {
  await previewSource("https://gitlab.com/gitlab-org/ai/skills/-/tree/main/skills/adr-create", { ref: "main" });
  await expectSource("Git 仓库", "gitlab.com/gitlab-org/ai/skills", "main");
  assert.deepEqual(await candidateNames(), ["adr-create"], "只应列链接里目录下的技能");
  await page.keyboard.press("Escape");
});

await step("[网络] GitLab raw SKILL.md 链接识别为直接下载", async () => {
  const link = "https://gitlab.com/gitlab-org/ai/skills/-/raw/main/skills/adr-create/SKILL.md";
  await previewSource(link);
  await expectSource("直接下载", link);
  assert.deepEqual(await candidateNames(), ["adr-create"], "候选应为 adr-create");
  await page.keyboard.press("Escape");
});

await step("[网络] GitHub 入库(owner/repo@技能名)", async () => {
  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill("anthropics/skills@pdf");
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 90000 });
  assert((await modal().locator(".fetch-source", { hasText: "GitHub 仓库" }).count()) === 1, "应识别为 GitHub 仓库");
  assert((await modal().locator(".fetch-source", { hasText: "anthropics/skills" }).count()) === 1, "展示名称应为 owner/repo");
  assert((await modal().getByRole("button", { name: "查看审计" }).count()) >= 1, "GitHub 仓库应能查看审计");
  if (!GITHUB_TOKEN) {
    await modal().getByText("匿名访问 GitHub API").waitFor({ timeout: 5000 });
  }
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "pdf" }).count()) >= 1, "候选里应有 pdf");
  await btn(modal(), "入库所选").click();
  await toast("已入库");
  await settle();
  assert((await page.locator(".a-left .nav-item", { hasText: "anthropics/skills" }).count()) === 1, "集合名应为 owner/repo");
  await openDrawer("pdf");
  assert((await drawer().locator(".meta dd", { hasText: "anthropics/skills" }).count()) === 1, "详情里集合应为 owner/repo");
  assert((await drawer().getByRole("button", { name: "在 GitHub 查看" }).count()) === 1, "GitHub 来源应有查看链接");
  // 打开详情就查 skills.sh 的审计;anthropics/skills 的 pdf 在 skills.sh 上有合作方的结论。
  await drawer().locator(".skill-audit tr").first().waitFor({ timeout: 30000 });
  await closeDrawer();
  await page.locator(".titlebar .tb-check").click();
  await toast("没有要处理的更新");
  await settle();
});

// ============ 安装到…一次装到几个 Agent ============
group("install-many", []);
await step("安装到…一次装到几个 Agent：详情里一个技能装到全局的两个 Agent;操作栏里两个技能装到两个 Agent,同名文件夹合成一次询问", async () => {
  for (const name of ["im-one", "im-two", "im-three"]) {
    fs.mkdirSync(`${HOME}/code/install-many/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/install-many/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/install-many`);
  await toast("已入库 3 个技能");
  await settle();

  await openDrawer("im-one");
  await drawer().locator(".install-to select").nth(0).selectOption("0");
  await pickAgents(drawer(), ["claude-code", "codex"]);
  assert((await drawer().locator(".agent-pick").textContent()).includes("Claude Code、Codex"), "收起时写出勾上的全部 Agent");
  await btn(drawer(), "安装").click();
  await toast("已安装「im-one」到 Claude Code、Codex · 全局");
  await settle();
  const claudeSkills = path.dirname(await folderOf("Claude Code · 全局"));
  const codexSkills = path.dirname(await folderOf("Codex · 全局"));
  for (const dir of [claudeSkills, codexSkills]) assert(fs.existsSync(path.join(dir, "im-one", "SKILL.md")), `磁盘上应有 ${dir}/im-one`);
  // 装上以后两个 Agent 都已装，列表里不能再勾(全局没有别的能选的 Agent 时不摆列表)。
  if (await drawer().locator(".agent-pick").count()) {
    await drawer().locator(".agent-pick").click();
    for (const code of ["claude-code", "codex"]) {
      assert(await page.locator(`.agent-menu .agent-option[data-agent="${code}"] input`).isDisabled(), `已装的 ${code} 不能再勾`);
    }
    await drawer().locator(".agent-pick").click();
    await page.locator(".agent-menu").waitFor({ state: "detached" });
  }
  await closeDrawer();

  // 默认勾上全局在用、还没装的 Agent:两个都已在全局用着。Codex 里已有一个不是库装的 im-three。
  fs.mkdirSync(path.join(codexSkills, "im-three"), { recursive: true });
  fs.writeFileSync(path.join(codexSkills, "im-three", "SKILL.md"), '---\nname: im-three\ndescription: "mine"\n---\n');
  const bar = page.locator(".pick-bar");
  await card("im-two").locator(".pick-box").click();
  await card("im-three").locator(".pick-box").click();
  await bar.locator("span", { hasText: "已选 2 个" }).waitFor();
  await btn(bar, "安装到…").click();
  await modal().locator(".install-picked select").nth(0).selectOption("0");
  const names = await modal().locator(".agent-pick").textContent();
  assert(names.includes("Claude Code") && names.includes("Codex"), `默认应勾上全局在用的两个 Agent:${names}`);
  await pickAgents(modal(), ["claude-code", "codex"]);
  await btn(modal(), "安装").click();
  await modal().locator('[data-slot="notice"]', { hasText: "1 处已有不是从技能库装的同名文件夹：im-three · Codex · 全局" }).waitFor();
  await modal().locator("label", { hasText: "覆盖这些文件夹" }).click();
  await btn(modal(), "安装").click();
  await toast("已把 2 个技能装到 Claude Code、Codex · 全局");
  await settle();
  for (const dir of [claudeSkills, codexSkills]) {
    for (const name of ["im-two", "im-three"]) assert(fs.existsSync(path.join(dir, name, "SKILL.md")), `磁盘上应有 ${dir}/${name}`);
  }
  assert(fs.readFileSync(path.join(codexSkills, "im-three", "SKILL.md"), "utf8").includes('"im-three"'), "覆盖后 Codex 的 im-three 应是库里的版本");
  await page.keyboard.press("Escape");
});

// ============ 入库完成后直接装出去 ============
group("install-fetched", []);
await step("入库完成后直接装出去：提示里的「装到…」打开安装到…，刚入库的两个技能装到全局的两个 Agent", async () => {
  for (const name of ["if-one", "if-two"]) {
    fs.mkdirSync(`${HOME}/code/install-fetched/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/install-fetched/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/install-fetched`);
  await toast("已入库 2 个技能");
  await page.locator('[data-slot="toast"][data-state="open"] button', { hasText: "装到…" }).click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "把 2 个技能装到…" }).waitFor();
  await modal().locator(".install-picked select").nth(0).selectOption("0");
  await pickAgents(modal(), ["claude-code", "codex"]);
  await btn(modal(), "安装").click();
  await toast("已把 2 个技能装到 Claude Code、Codex · 全局");
  await settle();

  await openDrawer("if-one");
  const claudeSkills = path.dirname(await folderOf("Claude Code · 全局"));
  const codexSkills = path.dirname(await folderOf("Codex · 全局"));
  await closeDrawer();
  for (const dir of [claudeSkills, codexSkills]) {
    for (const name of ["if-one", "if-two"]) assert(fs.existsSync(path.join(dir, name, "SKILL.md")), `磁盘上应有 ${dir}/${name}`);
  }
});

// ============ 照着另一个 Agent 装 ============
group("copy-agent", []);
await step("照着另一个 Agent 装：全局和项目里的一次装上，组安装仍是组安装，有同名文件夹的默认不覆盖，改过的与未纳管的说出来", async () => {
  // 自己造出 Claude Code 在用的技能：全局直接安装 cp-kappa、cp-nu，组安装「照装组」(成员 cp-mu);项目 proj-copy 里直接安装 cp-lambda。
  for (const name of ["cp-kappa", "cp-lambda", "cp-mu", "cp-nu"]) {
    fs.mkdirSync(`${HOME}/code/copy-src/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/copy-src/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/copy-src`);
  await toast("已入库 4 个技能");
  await settle();
  fs.mkdirSync(`${HOME}/code/proj-copy`, { recursive: true });
  await page.locator(".a-right .nav-sec button[title='登记项目']").click();
  await modal().locator('[data-slot="input"]').fill(`${HOME}/code/proj-copy`);
  await btn(modal(), "登记").click();
  await toast("已登记项目");
  await settle();
  await page.locator(".a-left .nav-sec", { hasText: "组" }).locator("button[title='新建组']").click();
  await modal().locator('[data-slot="input"]').fill("照装组");
  await btn(modal(), "创建").click();
  await toast("已创建组「照装组」");
  await settle();
  await clearScope();
  await openDrawer("cp-mu");
  await drawer().locator("select.chip-add").selectOption({ label: "照装组" });
  await toast("已把「cp-mu」加入「照装组」");
  await settle();
  await closeDrawer();
  await selectScope("Claude Code");
  for (const name of ["cp-kappa", "cp-nu"]) {
    await card(name).locator('[role="switch"]').click();
    await toast(`已安装「${name}」`);
    await settle();
  }
  await page.locator(".gchip", { hasText: "照装组" }).click();
  await toast("已把「照装组」组安装到");
  await settle();
  await selectScope("Claude Code", "proj-copy");
  await card("cp-lambda").locator('[role="switch"]').click();
  await toast("已安装「cp-lambda」");
  await settle();
  // Claude Code 里改过的 cp-kappa、不是库装的 hand-copy;新 Agent 里已有一个不是库装的 cp-nu 文件夹。
  const claudeSkills = `${HOME}/.claude/skills`;
  fs.appendFileSync(`${claudeSkills}/cp-kappa/SKILL.md`, "\nedited by hand\n");
  fs.mkdirSync(`${claudeSkills}/hand-copy`, { recursive: true });
  fs.writeFileSync(`${claudeSkills}/hand-copy/SKILL.md`, '---\nname: hand-copy\ndescription: "mine"\n---\n');
  const target = `${HOME}/.copy-target/skills`;
  fs.mkdirSync(`${target}/cp-nu`, { recursive: true });
  fs.writeFileSync(`${target}/cp-nu/note.txt`, "hand made");

  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  const agents = page.locator('.settings [data-slot="card"]', { has: page.locator('[data-slot="card-title"]', { hasText: /^Agent$/ }) });
  await addAgentByHand(agents);
  const fields = modal().locator('[data-slot="input"]');
  await fields.nth(0).fill("Copy Target");
  await fields.nth(1).fill("~/.copy-target/skills");
  await fields.nth(2).fill(".copy-target/skills");
  await btn(modal(), "添加").click();
  await toast("已添加 Agent「Copy Target」");
  await page.locator(".titlebar button[title='返回技能库']").click();
  await page.waitForSelector(".a-list");
  await refocus();
  await settle();

  await selectScope("Copy Target");
  await page.locator(".copy-agent-open").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "照着其他 Agent 装到 Copy Target" }).waitFor();
  await modal().locator(".copy-from").selectOption({ label: "Claude Code" });
  await modal().locator(".copy-skill").first().waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-slot="dialog-content"]')?.textContent.includes("正在查看安装计划"));
  const globalPlace = modal().locator('.copy-place[data-place="0"]');
  const projectPlace = modal().locator(".copy-place", { hasText: "proj-copy" });
  const row = (place, cls, name) => place.locator(`.${cls}[data-name="${name}"]`);
  const checked = (r) => r.locator('input[type="checkbox"]').isChecked();
  assert(await checked(row(globalPlace, "copy-skill", "cp-kappa")), "全局直接安装的 cp-kappa 默认勾上");
  assert(await checked(row(globalPlace, "copy-group", "照装组")), "全局的组安装默认勾上");
  assert(await checked(row(projectPlace, "copy-skill", "cp-lambda")), "项目里的 cp-lambda 列在同一个项目下");
  const nuRow = row(globalPlace, "copy-skill", "cp-nu");
  assert(!(await checked(nuRow)), "有不是库装的同名文件夹的 cp-nu 默认不勾");
  assert((await nuRow.locator('[data-slot="badge"]', { hasText: "勾上会覆盖同名文件夹" }).count()) === 1, "cp-nu 应写明勾上会覆盖同名文件夹");
  assert((await row(globalPlace, "copy-skill", "cp-mu").count()) === 0, "只随组安装的 cp-mu 不单列成直接安装");
  assert((await modal().locator(".copy-edited").textContent()).includes("「cp-kappa」"), "改过的 cp-kappa 应单列说明");
  assert((await modal().locator(".copy-unmanaged").textContent()).includes("未纳管技能"), "应说出未纳管技能带不过来");
  await page.screenshot({ path: path.join(SHOTS, "copy-agent.png") });
  await modal().locator(".copy-confirm").click();
  // 前面的场景组留下的项目可能不在这台机器上，那时列出结果而不是只提示。
  const done = page.locator('[data-slot="toast"][data-state="open"]', { hasText: "已照着 Claude Code 在 Copy Target 装上" });
  const results = page.locator('[data-slot="dialog-content"]', { has: page.locator('[data-slot="dialog-title"]', { hasText: "照着 Claude Code 装到 Copy Target" }) });
  await done.or(results).first().waitFor();
  if (await results.count()) {
    assert((await results.locator('[data-slot="badge"]', { hasText: "失败" }).count()) === 0, "不应有装失败的");
    await btn(results, "知道了").click();
  }
  await settle();

  assert(fs.existsSync(`${target}/cp-kappa/SKILL.md`) && !fs.readFileSync(`${target}/cp-kappa/SKILL.md`, "utf8").includes("edited by hand"), "cp-kappa 装的是库里的版本");
  assert(fs.readFileSync(`${claudeSkills}/cp-kappa/SKILL.md`, "utf8").includes("edited by hand"), "Claude Code 里改过的 cp-kappa 不动");
  assert(fs.existsSync(`${target}/cp-mu/SKILL.md`), "组员 cp-mu 随组安装装上");
  assert(fs.existsSync(`${target}/cp-nu/note.txt`) && !fs.existsSync(`${target}/cp-nu/SKILL.md`), "没勾的 cp-nu 不覆盖");
  assert(fs.existsSync(`${HOME}/code/proj-copy/.copy-target/skills/cp-lambda/SKILL.md`), "cp-lambda 装到同一个项目里");
  assert(!fs.existsSync(`${target}/hand-copy`), "未纳管技能带不过来");
  assert((await page.locator('.gchip[data-state="on"]', { hasText: "照装组" }).count()) === 1, "新 Agent 里是同一个组的组安装");
  assert((await card("cp-kappa").locator('[role="switch"][aria-checked="true"]').count()) === 1, "cp-kappa 是直接安装");
});

await step("照着另一个 Agent 装：从项目的作用域页打开时默认只装这个项目，全局列出但不勾;归项目仓库管的单独说明", async () => {
  // Claude Code 在全局直接安装 cp-xi,在 proj-copy 里直接安装 cp-omicron;proj-copy 的仓库里还提交了一个不是库装的 team-copy。
  for (const name of ["cp-xi", "cp-omicron"]) {
    fs.mkdirSync(`${HOME}/code/copy-src2/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/copy-src2/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/copy-src2`);
  await toast("已入库 2 个技能");
  await settle();
  const install = async (place, name) => {
    await selectScope("Claude Code", place);
    await card(name).locator('[role="switch"]').click();
    await toast(`已安装「${name}」`);
    await settle();
  };
  await install("全局", "cp-xi");
  await install("proj-copy", "cp-omicron");
  const project = `${HOME}/code/proj-copy`;
  fs.mkdirSync(`${project}/.claude/skills/team-copy`, { recursive: true });
  fs.writeFileSync(`${project}/.claude/skills/team-copy/SKILL.md`, '---\nname: team-copy\ndescription: "team"\n---\n');
  const git = (...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "-C", project, ...args]);
  git("init", "-q", "-b", "main");
  git("add", "-f", ".claude/skills/team-copy");
  git("commit", "-qm", "team");
  await refocus();
  await settle();

  await selectScope("Copy Target", "proj-copy");
  await page.locator(".copy-agent-open").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "照着其他 Agent 装到 Copy Target" }).waitFor();
  await modal().locator(".copy-skill").first().waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-slot="dialog-content"]')?.textContent.includes("正在查看安装计划"));
  assert.equal(await modal().locator(".copy-from").inputValue(), "claude-code", "默认照着在这个项目里可以照着装的最多的 Claude Code");
  const globalPlace = modal().locator('.copy-place[data-place="0"]');
  const projectPlace = modal().locator(".copy-place", { hasText: "proj-copy" });
  assert((await modal().locator(".copy-place").first().textContent()).includes("proj-copy"), "这个项目排在最前");
  const xi = globalPlace.locator('.copy-skill[data-name="cp-xi"] input[type="checkbox"]');
  assert(await projectPlace.locator('.copy-skill[data-name="cp-omicron"] input[type="checkbox"]').isChecked(), "这个项目里的 cp-omicron 默认勾上");
  assert(!(await xi.isChecked()), "全局的 cp-xi 列出但默认不勾");
  assert.equal(await modal().locator(".copy-skill input:checked, .copy-group input:checked").count(), 1, "默认只勾这个项目里的一项");
  const hint = await modal().textContent();
  assert(hint.includes("再照着装一次，只会列出新多出来的") && !hint.includes("用组安装"), "提示说明再照着装一次，不让用户用组安装");
  // 前面的场景组留下的项目里可能也有归项目仓库管的，只核对单独说明了。
  assert(/\d+ 个技能归项目仓库管/.test(await modal().locator(".copy-repo").textContent()), "提交在仓库里的 team-copy 单独说明随项目仓库走");
  // 点全局那一处的标题按默认规则整处勾上，再点一次取消。
  await globalPlace.locator(".copy-place-toggle").click();
  assert(await xi.isChecked(), "点全局的标题后 cp-xi 勾上");
  await globalPlace.locator(".copy-place-toggle").click();
  assert(!(await xi.isChecked()), "再点一次取消");
  await page.screenshot({ path: path.join(SHOTS, "copy-agent-project.png") });
  assert.equal((await modal().locator(".copy-confirm").textContent()).trim(), "安装 1 个技能", "直接确认只装这个项目里的一个");
  await modal().locator(".copy-confirm").click();
  // 前面的场景组留下的项目可能不在这台机器上;没勾的地方不算没装上，只提示装了几个。
  await toast("已照着 Claude Code 在 Copy Target 装上 1 个技能");
  await settle();

  assert(fs.existsSync(`${project}/.copy-target/skills/cp-omicron/SKILL.md`), "cp-omicron 装到这个项目里");
  assert(!fs.existsSync(`${HOME}/.copy-target/skills/cp-xi`), "全局没有变");
  assert(!fs.existsSync(`${project}/.copy-target/skills/team-copy`), "归项目仓库管的 team-copy 带不过来");
});

// ============ 照着另一个项目装 ============
group("copy-project", []);
await step("照着另一个项目装：在项目页照着它，各 Agent 装到这个项目里的同一个 Agent，组安装仍是组安装，已经装了的不列出，未纳管的按口径说出来", async () => {
  // 项目 cq-from 里:Claude Code 直接安装 cq-alpha、cq-delta;Codex 直接安装 cq-beta,组安装「照项目组」(成员 cq-gamma)。
  // 项目 cq-to 里 Claude Code 已经装了 cq-delta。
  for (const name of ["cq-alpha", "cq-beta", "cq-gamma", "cq-delta"]) {
    fs.mkdirSync(`${HOME}/code/copyq-src/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/copyq-src/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/copyq-src`);
  await toast("已入库 4 个技能");
  await settle();
  const from = `${HOME}/code/cq-from`;
  const to = `${HOME}/code/cq-to`;
  for (const dir of [from, to]) {
    fs.mkdirSync(dir, { recursive: true });
    await page.locator(".a-right .nav-sec button[title='登记项目']").click();
    await modal().locator('[data-slot="input"]').fill(dir);
    await btn(modal(), "登记").click();
    await toast("已登记项目");
    await settle();
  }
  await page.locator(".a-left .nav-sec", { hasText: "组" }).locator("button[title='新建组']").click();
  await modal().locator('[data-slot="input"]').fill("照项目组");
  await btn(modal(), "创建").click();
  await toast("已创建组「照项目组」");
  await settle();
  await clearScope();
  await openDrawer("cq-gamma");
  await drawer().locator("select.chip-add").selectOption({ label: "照项目组" });
  await toast("已把「cq-gamma」加入「照项目组」");
  await settle();
  await closeDrawer();
  const install = async (agent, place, name) => {
    await selectScope(agent, place);
    await card(name).locator('[role="switch"]').click();
    await toast(`已安装「${name}」`);
    await settle();
  };
  await install("Claude Code", "cq-from", "cq-alpha");
  await install("Claude Code", "cq-from", "cq-delta");
  await install("Claude Code", "cq-to", "cq-delta");
  await install("Codex", "cq-from", "cq-beta");
  await page.locator(".gchip", { hasText: "照项目组" }).click();
  await toast("已把「照项目组」组安装到");
  await settle();
  // cq-from 里还有两个不是库装的技能：自己拷进来的 hand-mine,和提交在项目仓库里的 team-only。
  for (const name of ["hand-mine", "team-only"]) {
    fs.mkdirSync(`${from}/.claude/skills/${name}`, { recursive: true });
    fs.writeFileSync(`${from}/.claude/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  const git = (...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "-C", from, ...args]);
  git("init", "-q", "-b", "main");
  git("add", "-f", ".claude/skills/team-only");
  git("commit", "-qm", "team");
  await refocus();
  await settle();

  await page.locator(".a-right .nav-item.proj", { hasText: "cq-to" }).click();
  await page.locator('.a-list[data-page="project"]').waitFor();
  await page.locator(".copy-project-open").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "照着其他项目装到 cq-to" }).waitFor();
  await modal().locator(".copy-from").selectOption({ label: "cq-from" });
  await modal().locator(".copy-skill").first().waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-slot="dialog-content"]')?.textContent.includes("正在查看安装计划"));
  const claudePart = modal().locator('.copy-place[data-agent="claude-code"]');
  const codexPart = modal().locator('.copy-place[data-agent="codex"]');
  const row = (part, cls, name) => part.locator(`.${cls}[data-name="${name}"]`);
  const checked = (r) => r.locator('input[type="checkbox"]').isChecked();
  assert(await checked(row(claudePart, "copy-skill", "cq-alpha")), "Claude Code 的 cq-alpha 列在 Claude Code 一节、默认勾上");
  assert((await row(claudePart, "copy-skill", "cq-delta").count()) === 0, "cq-to 里已经装了的 cq-delta 不列出");
  assert(await checked(row(codexPart, "copy-skill", "cq-beta")), "Codex 的 cq-beta 列在 Codex 一节、默认勾上");
  assert(await checked(row(codexPart, "copy-group", "照项目组")), "Codex 的组安装默认勾上");
  assert((await row(codexPart, "copy-skill", "cq-gamma").count()) === 0, "只随组安装的 cq-gamma 不单列成直接安装");
  assert((await modal().textContent()).includes("「加入组…」"), "说明想长期一致时怎样用组安装");
  assert((await modal().locator(".copy-unmanaged").textContent()).includes("1 个未纳管技能"), "只数还没交给 app 管的 hand-mine");
  assert((await modal().locator(".copy-repo").textContent()).includes("1 个技能归项目仓库管"), "提交在仓库里的 team-only 单独说明");
  await page.screenshot({ path: path.join(SHOTS, "copy-project.png") });
  await modal().locator(".copy-confirm").click();
  await toast("已照着 cq-from 在 cq-to 装上 3 个技能，记下 1 个组安装");
  await settle();

  assert(fs.existsSync(`${to}/.claude/skills/cq-alpha/SKILL.md`), "cq-alpha 装到 cq-to 的 Claude Code");
  assert(fs.existsSync(`${to}/.agents/skills/cq-beta/SKILL.md`), "cq-beta 装到 cq-to 的 Codex");
  assert(fs.existsSync(`${to}/.agents/skills/cq-gamma/SKILL.md`), "组员 cq-gamma 随组安装装到 cq-to 的 Codex");
  assert(!fs.existsSync(`${to}/.claude/skills/hand-mine`) && !fs.existsSync(`${to}/.claude/skills/team-only`), "未纳管技能带不过来");
  assert(!fs.existsSync(`${HOME}/.claude/skills/cq-alpha`), "全局不变");
  await selectScope("Codex", "cq-to");
  assert((await page.locator('.gchip[data-state="on"]', { hasText: "照项目组" }).count()) === 1, "cq-to 的 Codex 是同一个组的组安装");
  assert((await card("cq-beta").locator('[role="switch"][aria-checked="true"]').count()) === 1, "cq-beta 是直接安装");
});

// ============ 卸载会丢掉的修改 ============
group("uninstall-edited", []);
// justEdited 等技能库删之前核对出确认之后才被改过的文件夹、再问一次的弹窗，核对它列出的技能(按顺序)。
async function justEdited(names, what) {
  const dialog = modal().filter({ has: page.locator('[data-slot="dialog-title"]', { hasText: "有技能文件夹刚被改过" }) });
  await dialog.waitFor({ timeout: 5000 }).catch(async () => assert.fail(`${what}:删之前应核对出刚被改过的文件夹再问一次`));
  const rows = await dialog.locator(".just-edited").allTextContents();
  assert.deepEqual(rows.map((r) => r.split(" · ")[0]), names, `${what}:再问时列出刚被改过的几处:${rows}`);
  return dialog;
}

await step("卸载被手动改过的文件夹：单个卸载、勾选几个一起卸载、整组卸载，确认框按界面上已有的状态弹出;确认之后才被改过的，删之前核对出来再问一次，不同意就一个都不删", async () => {
  for (const name of ["ue-a", "ue-b", "ue-c", "ue-d"]) {
    fs.mkdirSync(`${HOME}/code/uninstall-edited/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/uninstall-edited/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/uninstall-edited`);
  await toast("已入库 4 个技能");
  await settle();
  await page.locator(".a-left .nav-sec", { hasText: "组" }).locator("button[title='新建组']").click();
  await modal().locator('[data-slot="input"]').fill("改过的组");
  await btn(modal(), "创建").click();
  await toast("已创建组「改过的组」");
  await settle();
  await openDrawer("ue-c");
  await drawer().locator("select.chip-add").selectOption({ label: "改过的组" });
  await toast("已把「ue-c」加入「改过的组」");
  await settle();
  await closeDrawer();
  await selectScope("Claude Code");
  for (const name of ["ue-a", "ue-b", "ue-d"]) {
    await card(name).locator('[role="switch"]').click();
    await toast(`已安装「${name}」`);
    await settle();
  }
  await page.locator(".gchip", { hasText: "改过的组" }).click();
  await toast("已把「改过的组」组安装到");
  await settle();
  // 窗口一直在前台时在磁盘上改：快照里还是当前版本，确认框照快照写，删之前由技能库核对出来。
  // 每次核对之后界面会重读，所以每一处都在要删它之前才改。
  const skillsDir = `${HOME}/.claude/skills`;
  const edit = (name) => fs.appendFileSync(`${skillsDir}/${name}/SKILL.md`, "\nedited by hand\n");
  const kept = (name) => assert(fs.readFileSync(`${skillsDir}/${name}/SKILL.md`, "utf8").includes("edited by hand"), `不同意后被改过的 ${name} 应原样留着`);

  // 单个卸载：快照里没有要说的，不弹确认直接卸载;技能库核对出被改过，再问一次。不同意就不删。
  edit("ue-a");
  assert.equal(await card("ue-a").getByText("被手动改过").count(), 0, "快照里还没看到修改");
  await card("ue-a").locator('[role="switch"]').click();
  await btn(await justEdited(["ue-a"], "单个卸载"), "取消").click();
  await settle();
  kept("ue-a");
  assert.equal(await card("ue-a").locator('[role="switch"][aria-checked="true"]').count(), 1, "不同意后 ue-a 还装着");
  // 刚才那次核对之后界面已经重读，再卸载时确认框里就写出这一处被改过，确认后直接删。
  await card("ue-a").locator('[role="switch"]').click();
  await modal().locator(".lost-edits", { hasText: "ue-a · Claude Code · 全局" }).waitFor();
  await btn(modal(), "卸载").click();
  await toast("已卸载「ue-a」");
  await settle();
  assert(!fs.existsSync(`${skillsDir}/ue-a`), "确认后才删掉 ue-a");

  // 勾选几个一起卸载：没被改过的 ue-d 也一起留着，一个都不删。
  const bar = page.locator(".pick-bar");
  edit("ue-b");
  await card("ue-b").locator(".pick-box").click();
  await card("ue-d").locator(".pick-box").click();
  await bar.locator("span", { hasText: "已选 2 个" }).waitFor();
  await btn(bar, "从这里卸载").click();
  assert.equal(await modal().locator(".lost-edits").count(), 0, "确认框照快照写，不先现查磁盘");
  await btn(modal(), "卸载").click();
  await btn(await justEdited(["ue-b"], "勾选卸载"), "取消").click();
  await modal().waitFor({ state: "detached" });
  await settle();
  await page.keyboard.press("Escape");
  kept("ue-b");
  assert(fs.existsSync(`${skillsDir}/ue-d/SKILL.md`), "不同意后没被改过的 ue-d 也留着");

  // 整组卸载：再问时同意丢掉修改，照常删。
  edit("ue-c");
  await page.locator(".gchip", { hasText: "改过的组" }).click();
  assert.equal(await modal().locator(".lost-edits").count(), 0, "确认框照快照写，不先现查磁盘");
  await btn(modal(), "卸载").click();
  const again = await justEdited(["ue-c"], "整组卸载");
  assert(fs.existsSync(`${skillsDir}/ue-c/SKILL.md`), "再问之前不删");
  await btn(again, "仍然删掉").click();
  await toast("已卸载「改过的组」");
  await settle();
  assert(!fs.existsSync(`${skillsDir}/ue-c`), "同意后才删掉 ue-c");
  await clearScope();
});

await step("删掉被手动改过的文件夹：移除技能、勾选几个移除、注销项目、移除 Agent,确认框按界面上已有的状态弹出;确认之后才被改过的，删之前核对出来再问一次，不同意就不动", async () => {
  for (const name of ["re-a", "re-b", "re-c", "re-d"]) {
    fs.mkdirSync(`${HOME}/code/remove-edited/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/remove-edited/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  const proj = `${HOME}/code/re-proj`;
  fs.mkdirSync(proj, { recursive: true });
  await clearScope();
  await fetchLocal(`${HOME}/code/remove-edited`);
  await toast("已入库 4 个技能");
  await settle();
  await page.locator(".a-right .nav-sec button[title='登记项目']").click();
  await modal().locator('[data-slot="input"]').fill(proj);
  await btn(modal(), "登记").click();
  await toast("已登记项目");
  await settle();
  const agents = () => section("Agent");
  const agentRow = () => agents().locator(".set-row", { hasText: "Edited Agent" });
  const openSettings = async () => {
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    await page.locator('.settings [role="switch"]').first().waitFor();
  };
  const back = async () => {
    await page.locator(".titlebar button[title='返回技能库']").click();
    await page.waitForSelector(".a-list");
    await settle();
  };
  await openSettings();
  await addAgentByHand(agents());
  const fields = modal().locator('[data-slot="input"]');
  await fields.nth(0).fill("Edited Agent");
  await fields.nth(1).fill("~/.re-agent/skills");
  await fields.nth(2).fill(".re-agent/skills");
  await btn(modal(), "添加").click();
  await toast("已添加 Agent「Edited Agent」");
  await settle();
  await back();
  // re-a、re-b 装在 Claude Code 全局，re-c 装在项目里，re-d 装在自定义 Agent 的全局目录。
  const installs = [
    ["re-a", "0", "Claude Code"],
    ["re-b", "0", "Claude Code"],
    ["re-c", { label: "re-proj" }, "Claude Code"],
    ["re-d", "0", "Edited Agent"],
  ];
  for (const [name, where, agent] of installs) {
    await openDrawer(name);
    await drawer().locator(".install-to select").nth(0).selectOption(where);
    await pickAgents(drawer(), [agent]);
    await btn(drawer(), "安装").click();
    await toast(`已安装「${name}」`);
    await settle();
  }
  const folders = {
    "re-a": `${HOME}/.claude/skills/re-a`,
    "re-b": `${HOME}/.claude/skills/re-b`,
    "re-c": `${proj}/.claude/skills/re-c`,
    "re-d": `${HOME}/.re-agent/skills/re-d`,
  };
  for (const dir of Object.values(folders)) assert(fs.existsSync(`${dir}/SKILL.md`), `应已装到 ${dir}`);
  // 窗口一直在前台时在磁盘上改：快照里还是当前版本，确认框照快照写，删之前由技能库核对出来再问一次。
  // 每次核对之后界面会重读，所以每一处都在要删它之前才改。
  const edit = (name) => fs.appendFileSync(`${folders[name]}/SKILL.md`, "\nedited by hand\n");
  const kept = (name) => assert(fs.readFileSync(`${folders[name]}/SKILL.md`, "utf8").includes("edited by hand"), `不同意后被改过的 ${name} 应原样留着`);
  const saidEdited = () => modal().locator('[data-slot="choice"]', { hasText: "处被改过，改动会丢掉" }).count();
  const lostOne = async (what) => {
    await modal().locator('[data-slot="choice"]', { hasText: "其中 1 处被改过，改动会丢掉" }).waitFor({ timeout: 5000 }).catch(async () => assert.fail(`${what}，确认里应写出 1 处被改过:${await modal().textContent()}`));
  };

  // 技能详情里的「移除技能」:详情先开着，再在磁盘上改。
  await openDrawer("re-a");
  edit("re-a");
  await btn(drawer(), "移除技能").click();
  assert.equal(await saidEdited(), 0, "移除技能：确认框照快照写，不先现查磁盘");
  await btn(modal(), "移除").click();
  await btn(await justEdited(["re-a"], "移除技能"), "取消").click();
  await modal().waitFor({ state: "detached" });
  await settle();
  kept("re-a");
  await closeDrawer();

  // 勾选后操作栏上的「移除技能」
  edit("re-b");
  const bar = page.locator(".pick-bar");
  await card("re-b").locator(".pick-box").click();
  await bar.locator("span", { hasText: "已选 1 个" }).waitFor();
  await btn(bar, "移除技能").click();
  assert.equal(await saidEdited(), 0, "勾选移除技能：确认框照快照写，不先现查磁盘");
  await btn(modal(), "移除").click();
  await btn(await justEdited(["re-b"], "勾选移除技能"), "取消").click();
  await modal().waitFor({ state: "detached" });
  await settle();
  await page.keyboard.press("Escape");
  kept("re-b");

  // 注销项目
  edit("re-c");
  const projRow = page.locator(".a-right .nav-item.proj", { hasText: "re-proj" });
  await projRow.hover();
  await projRow.locator(".row-actions button[title='注销项目']").click();
  assert.equal(await saidEdited(), 0, "注销项目：确认框照快照写，不先现查磁盘");
  await btn(modal(), "注销").click();
  await btn(await justEdited(["re-c"], "注销项目"), "取消").click();
  await modal().waitFor({ state: "detached" });
  await settle();
  kept("re-c");
  assert.equal(await projRow.count(), 1, "不同意后项目还登记着");

  // 移除 Agent 并删除文件夹：设置页先开着，再在磁盘上改;再问时同意丢掉修改，照常删。
  await openSettings();
  edit("re-d");
  await btn(agentRow(), "移除").click();
  await modal().locator('[data-slot="choice"]', { hasText: "同时删除已安装的文件夹" }).click();
  assert.equal(await saidEdited(), 0, "移除 Agent:确认框照快照写，不先现查磁盘");
  await btn(modal(), "移除").click();
  const again = await justEdited(["re-d"], "移除 Agent");
  assert(fs.existsSync(`${folders["re-d"]}/SKILL.md`), "再问之前不删");
  await btn(again, "仍然删掉").click();
  await toast("已移除 Agent「Edited Agent」");
  await settle();
  assert(!fs.existsSync(folders["re-d"]), "同意后才删掉 re-d");
  await back();

  // 收尾：前面每次核对之后界面都重读过，确认框里写出被改过的几处，确认后直接删。
  await projRow.hover();
  await projRow.locator(".row-actions button[title='注销项目']").click();
  await lostOne("注销项目");
  await btn(modal(), "注销").click();
  await toast("已注销项目");
  await settle();
  assert(!fs.existsSync(folders["re-c"]), "确认注销后才删掉 re-c");
  await clearScope();
  for (const name of ["re-a", "re-b", "re-c", "re-d"]) await card(name).locator(".pick-box").click();
  await bar.locator("span", { hasText: "已选 4 个" }).waitFor();
  await btn(bar, "移除技能").click();
  await btn(modal(), "移除").click();
  await toast("已移除 4 个技能");
  await settle();
  assert(!fs.existsSync(folders["re-a"]) && !fs.existsSync(folders["re-b"]), "确认移除后才删掉 re-a、re-b");
});

// ============ 晚返回的请求 ============
group("late-replies", []);
await step("备注保存得慢：切到别的技能再切回来重新写，前一次保存返回时不关掉新的这次", async () => {
  for (const name of ["nb-a", "nb-b"]) {
    fs.mkdirSync(`${HOME}/code/late-notes/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/late-notes/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/late-notes`);
  await toast("已入库 2 个技能");
  await settle();
  await openDrawer("nb-a");
  const hold = await holdCall(methodID("SetSkillNote"));
  try {
    await btn(drawer(), "添加备注").click();
    await drawer().locator("textarea").fill("第一次写的备注");
    await btn(drawer(), "保存").click();
    await hold.requested();
    await card("nb-b").click();
    await drawer().locator('[data-slot="sheet-title"]', { hasText: /^nb-b$/ }).waitFor();
    await card("nb-a").click();
    await drawer().locator('[data-slot="sheet-title"]', { hasText: /^nb-a$/ }).waitFor();
    assert.equal(await drawer().locator("textarea").count(), 0, "切回来时上一次的编辑已经结束");
    await btn(drawer(), "添加备注").click();
    await drawer().locator("textarea").fill("后来写的草稿");
    await hold.release();
  } finally {
    await hold.close();
  }
  await settle();
  assert.equal(await drawer().locator("textarea").count(), 1, "前一次保存返回后，后来开始的编辑还开着");
  assert.equal(await drawer().locator("textarea").inputValue(), "后来写的草稿", "后来写的草稿还在");
  await btn(drawer(), "取消").click();
  await closeDrawer();
});

await step("「查看文件」:点了收起以后，晚返回的读取不再展开;先点的版本晚返回时，仍显示最后点的那个", async () => {
  const dir = `${HOME}/code/late-versions/vr`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/SKILL.md`, '---\nname: vr\ndescription: "vr"\n---\n');
  await clearScope();
  await fetchLocal(`${HOME}/code/late-versions`);
  await toast("已入库 1 个技能");
  await settle();
  await openDrawer("vr");
  const rows = drawer().locator(".versions li");
  for (const n of [2, 3]) {
    fs.writeFileSync(`${dir}/SKILL.md`, `---\nname: vr\ndescription: "vr"\n---\nversion ${n}\n`);
    await btn(drawer(), "重新读取").click();
    await toast("已重新读取「vr」");
    await settle();
    await until(async () => (await rows.count()) === n, `重新读取后有 ${n} 个版本`);
  }
  const view = (n) => btn(rows.filter({ hasText: `版本 ${n}` }), "查看文件").click();
  const shown = drawer().locator("b", { hasText: /^版本 \d+ 的文件$/ });

  // 版本 1、2 当过当前版本，文件列表已在缓存里;重新载入后只有打开详情时读的版本 3 在缓存里。
  await page.reload();
  await page.waitForSelector(".a-list");
  await clearScope();
  await openDrawer("vr");
  let hold = await holdCall(methodID("ListVersionFiles"));
  try {
    await view(1);
    await hold.requested();
    await btn(drawer(), "收起").click();
    await hold.release();
  } finally {
    await hold.close();
  }
  assert.equal(await shown.count(), 0, "点了收起以后，晚返回的读取不再展开文件列表");

  hold = await holdCall(methodID("ListVersionFiles"));
  try {
    await view(2);
    await hold.requested();
    await view(3);
    await drawer().locator("b", { hasText: "版本 3 的文件" }).waitFor();
    await hold.release();
  } finally {
    await hold.close();
  }
  assert.deepStrictEqual(await shown.allTextContents(), ["版本 3 的文件"], "先点的版本 2 晚返回时，仍显示最后点的版本 3");
  await closeDrawer();
});

// ============ 批量安装全部失败 ============
group("install-failed", []);
await step("几个技能一起装到已登记、但目录被删掉的项目：一处都没装上，顶栏画叉，和结果列表一致", async () => {
  for (const name of ["if-a", "if-b"]) {
    fs.mkdirSync(`${HOME}/code/install-failed/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/install-failed/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await clearScope();
  await fetchLocal(`${HOME}/code/install-failed`);
  await toast("已入库 2 个技能");
  await settle();
  const project = `${HOME}/code/proj-gone`;
  fs.mkdirSync(project, { recursive: true });
  await page.locator(".a-right .nav-sec button[title='登记项目']").click();
  await modal().locator('[data-slot="input"]').fill(project);
  await btn(modal(), "登记").click();
  await toast("已登记项目");
  await settle();
  fs.rmSync(project, { recursive: true });
  await refocus();
  await settle();
  const bar = page.locator(".pick-bar");
  for (const name of ["if-a", "if-b"]) await card(name).locator(".pick-box").click();
  await bar.locator("span", { hasText: "已选 2 个" }).waitFor();
  await btn(bar, "安装到…").click();
  await modal().locator(".install-picked select").nth(0).selectOption({ label: "proj-gone" });
  await pickAgents(modal(), ["claude-code"]);
  await btn(modal(), "安装").click();
  await modal().locator('[data-slot="list-row"]', { hasText: "if-a" }).waitFor();
  const mark = (status) => page.locator(`.tb-crumb [data-slot="status-mark"][data-status="${status}"]`);
  await mark("failed").waitFor({ timeout: 1000 }).catch(() => assert.fail("一处都没装上时顶栏应画叉"));
  assert.equal(await mark("done").count(), 0, "一处都没装上时顶栏不画对勾");
  assert.equal(await modal().locator('[data-slot="list-row"]', { hasText: "失败" }).count(), 2, "结果列表里两处都失败");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  assert(!fs.existsSync(project), "项目目录仍不存在");
});

// ============ 拉回整库 ============
// s3Server 是进程内的 S3 替身(路径风格，只认列出、读、写、删，不验签名):对象放在 objects 里，测试可以直接放进别的机器推送的备份。
function s3Server() {
  const objects = new Map();
  const etagOf = (data) => `"${createHash("md5").update(data).digest("hex")}"`;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new globalThis.URL(req.url, "http://s3");
    const [, bucket, ...rest] = url.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    const xml = (status, text) => res.writeHead(status, { "Content-Type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?>${text}`);
    if (bucket !== "pull-bucket") return xml(404, "<Error><Code>NoSuchBucket</Code></Error>");
    if (!key && req.method === "GET") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const contents = [...objects].filter(([k]) => k.startsWith(prefix)).map(([k, o]) => `<Contents><Key>${k}</Key><ETag>${o.etag}</ETag></Contents>`);
      return xml(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`);
    }
    const object = objects.get(key);
    if (req.method === "PUT") {
      if (object && req.headers["if-none-match"] === "*") return xml(412, "<Error><Code>PreconditionFailed</Code></Error>");
      const etag = etagOf(body);
      objects.set(key, { data: body, etag, sha256: req.headers["x-amz-meta-sha256"] ?? "" });
      return res.writeHead(200, { ETag: etag }).end();
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      return res.writeHead(204).end();
    }
    if (!object) return xml(404, "<Error><Code>NoSuchKey</Code></Error>");
    if (req.headers["if-match"] && req.headers["if-match"] !== object.etag) return xml(412, "<Error><Code>PreconditionFailed</Code></Error>");
    res.writeHead(200, { ETag: object.etag, "x-amz-meta-sha256": object.sha256, "Content-Length": object.data.length });
    res.end(req.method === "HEAD" ? undefined : object.data);
  });
  return {
    objects,
    put: (key, data) => objects.set(key, { data, etag: etagOf(data), sha256: "" }),
    start: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`))),
    stop: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

group("pull", []);
await step("拉回另一台机器的库：技能详情关上，没保存的备注不会存到新库里同一个编号的技能上;版本的文件列表重新读取，不显示旧库的", async () => {
  const s3 = s3Server();
  const endpoint = await s3.start();
  try {
    const dir = `${HOME}/code/pull/pl-one`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/SKILL.md`, '---\nname: pl-one\ndescription: "pl-one"\n---\n');
    await clearScope();
    await fetchLocal(`${HOME}/code/pull`);
    await toast("已入库 1 个技能");
    await settle();

    // 设置页填好同步设置，推送一次。
    const field = (label) => section("同步").locator('[data-slot="field"]', { hasText: label }).locator("input");
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    await field("服务地址").fill(endpoint);
    await field(/^存储桶$/).fill("pull-bucket");
    await field("Access Key ID").fill("AKIDPULL");
    await field("Secret Access Key").fill("pull-secret");
    await btn(section("同步"), "保存").click();
    await toast("已保存同步设置");
    await settle();
    await page.locator(".titlebar button[title='返回技能库']").click();
    await page.waitForSelector(".a-list");
    const sync = page.locator(".a-left .nav-item", { hasText: "同步" });
    await sync.click();
    await btn(modal(), "推送到 S3").click();
    await toast("已推送到 S3");
    await idle();
    await page.keyboard.press("Escape");
    await modal().waitFor({ state: "detached" });
    assert.equal(s3.objects.size, 1, "推送后 S3 上有一份备份");

    // 另一台机器的库：同一个编号的技能叫 pl-other、带着自己的备注，当前版本里多一个文件。
    const [pushed] = s3.objects.values();
    const copy = path.join(HOME, "other-library.db");
    fs.writeFileSync(copy, pushed.data);
    const other = new DatabaseSync(copy);
    const { id, version } = other.prepare("SELECT id, current_version_id AS version FROM skills WHERE name = 'pl-one'").get();
    other.prepare("UPDATE skills SET name = 'pl-other', note = '另一台机器的备注' WHERE id = ?").run(id);
    other
      .prepare("INSERT INTO version_files (version_id, path, fingerprint, mode) SELECT version_id, 'only-in-other.md', fingerprint, mode FROM version_files WHERE version_id = ? AND path = 'SKILL.md'")
      .run(version);
    other.close();
    s3.put("other-device-abc123/library-20260101T000000.000Z.db", fs.readFileSync(copy));

    // 本机：详情开着，文件列表已读过一次，备注写了一半没保存。
    await openDrawer("pl-one");
    await drawer().locator(".file-row", { hasText: "SKILL.md" }).waitFor();
    await btn(drawer(), "添加备注").click();
    await drawer().locator("textarea").fill("没保存的草稿");

    await sync.click();
    await btn(modal(), "从 S3 拉回…").click();
    await modal().locator(".sync-backup", { hasText: "other-device-abc123" }).waitFor();
    const pull = btn(modal(), "拉回并替换本机的库");
    await until(async () => await pull.isEnabled(), "同步计划读完，可以拉回");
    // 拉回进行中关不掉弹窗：盖着的旧库界面点不到，不会按旧库的编号打开详情、弹出确认或写备注。
    const hold = await holdCall(methodID("SyncPull"));
    try {
      await pull.click();
      await hold.requested();
      await page.keyboard.press("Escape");
      assert.equal(await modal().locator('[data-slot="dialog-title"]', { hasText: "同步" }).count(), 1, "拉回进行中按 Esc 不关同步弹窗");
      await hold.release();
    } finally {
      await hold.close();
    }
    await toast("已从 S3 拉回并替换本机的技能库");
    await idle();
    await page.keyboard.press("Escape");
    await modal().waitFor({ state: "detached" });

    await drawer().waitFor({ state: "detached", timeout: 5000 }).catch(() => assert.fail("拉回整库后技能详情应关上"));
    assert.equal(await page.locator("textarea").count(), 0, "没保存的备注草稿不再能保存");
    const db = new DatabaseSync(LIBRARY, { readOnly: true });
    try {
      assert.deepStrictEqual({ ...db.prepare("SELECT name, note FROM skills WHERE id = ?").get(id) }, { name: "pl-other", note: "另一台机器的备注" }, "新库里同一个编号的技能保持拉回的样子");
    } finally {
      db.close();
    }

    await openDrawer("pl-other");
    await drawer().locator(".file-row", { hasText: "only-in-other.md" }).waitFor({ timeout: 5000 }).catch(() => assert.fail("文件列表应重新读取，显示新库里这个版本的文件"));
    await closeDrawer();

    // 恢复：清空同步设置，免得后面的步骤去连这个已经关掉的服务。
    await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
    for (const label of ["服务地址", /^存储桶$/, "Access Key ID", "Secret Access Key"]) await field(label).fill("");
    await btn(section("同步"), "保存").click();
    await toast("已保存同步设置");
    await settle();
    await page.locator(".titlebar button[title='返回技能库']").click();
    await page.waitForSelector(".a-list");
  } finally {
    await s3.stop();
  }
});

// ============ 手动来源路径展开与入库预览接上已有技能 ============
group("source-path-and-adopt", []);
await step("手动填来源支持 ~ 本地目录并拦截 ./ 相对路径，入库预览接上已安装无来源技能不误报未安装", async () => {
  const claudeGlobal = path.join(HOME, ".claude", "skills");
  for (const [dir, name] of [
    ["spa-src", "spa-unmanaged"],
    ["spa-src", "spa-attach"],
    ["spa-adopt-src", "spa-adopt"],
  ]) {
    const content = `---\nname: ${name}\ndescription: "${name} fixture"\n---\n# ${name}\n`;
    fs.mkdirSync(path.join(HOME, "code", dir, name), { recursive: true });
    fs.writeFileSync(path.join(HOME, "code", dir, name, "SKILL.md"), content);
    fs.mkdirSync(path.join(claudeGlobal, name), { recursive: true });
    fs.writeFileSync(path.join(claudeGlobal, name, "SKILL.md"), content);
  }
  const unmanaged = (name) => page.locator(".unmanaged-row", { has: page.locator(".unmanaged-name", { hasText: new RegExp(`^${name}$`) }) });
  await refocus();
  await settle();
  await selectScope("Claude Code");

  // 1. 单条未纳管入库：./ 相对路径被拦下，~/ 展开为本地目录并入库。
  await btn(unmanaged("spa-unmanaged"), "入库").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「spa-unmanaged」" }).waitFor();
  await modal().locator(".unmanaged-source").fill("./code/spa-src");
  assert((await modal().locator('[data-slot="field-error"]').count()) === 1, "未纳管入库填相对路径应提示");
  assert(await btn(modal(), "入库").isDisabled(), "未纳管入库填相对路径时不能提交");
  await modal().locator(".unmanaged-source").fill("~/code/spa-src");
  assert((await modal().locator('[data-slot="field-error"]').count()) === 0, "未纳管入库填 ~ 路径不应提示");
  await btn(modal(), "入库").click();
  await toast("已入库「spa-unmanaged」，跟着");
  await settle();

  // 2. 查找来源 / 更换来源：./ 相对路径被拦下，~/ 展开为本地目录，且允许更换回自身原来源。
  await btn(unmanaged("spa-attach"), "入库").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「spa-attach」" }).waitFor();
  await modal().locator(".unmanaged-source").fill("");
  await btn(modal(), "入库").click();
  await toast("已入库「spa-attach」，文件夹原样没动");
  await settle();

  await openDrawer("spa-attach");
  await btn(drawer(), "查找来源").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "为「spa-attach」查找来源" }).waitFor();
  await modal().locator(".find-source-manual").fill("./code/spa-src");
  assert((await modal().locator('[data-slot="field-error"]').count()) === 1, "查找来源填相对路径应提示");
  assert(await btn(modal(), "接上来源").isDisabled(), "查找来源填相对路径时不能提交");
  await modal().locator(".find-source-manual").fill("~/code/spa-src");
  assert((await modal().locator('[data-slot="field-error"]').count()) === 0, "查找来源填 ~ 路径不应提示");
  await btn(modal(), "接上来源").click();
  await toast("「spa-attach」已接上 ~/code/spa-src");
  await settle();

  await btn(drawer(), "更换来源").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "为「spa-attach」更换来源" }).waitFor();
  await modal().locator(".find-source-manual").fill("~/code/spa-src");
  await btn(modal(), "接上来源").click();
  await toast("「spa-attach」已接上 ~/code/spa-src");
  await settle();
  await closeDrawer();

  // 3. 入库预览接上已安装的无来源技能：提示写明为已有技能接上来源，不误报「还没装到任何 Agent」。
  await btn(unmanaged("spa-adopt"), "入库").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库「spa-adopt」" }).waitFor();
  await modal().locator(".unmanaged-source").fill("");
  await btn(modal(), "入库").click();
  await toast("已入库「spa-adopt」，文件夹原样没动");
  await settle();

  await openFetch();
  await modal().locator('[data-slot="input"]').first().fill("~/code/spa-adopt-src");
  await btn(modal(), "入库预览").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "入库预览" }).waitFor({ timeout: 20000 });
  assert((await modal().locator(".candidate-matches-skill", { hasText: "接上已有技能" }).count()) === 1, "应标记接上已有技能");
  await btn(modal(), "入库所选").click();
  await toast("已为 1 个已有技能接上来源：spa-adopt，在「技能库」里");
  const adoptedToast = (await page.locator('[data-slot="toast"][data-state="open"]').textContent()) ?? "";
  assert(!adoptedToast.includes("还没装到任何 Agent"), `已安装的无来源技能不应提示未安装:${adoptedToast}`);
  assert.equal(await page.locator('[data-slot="toast"][data-state="open"] button', { hasText: "装到别处…" }).count(), 1, "已装技能提示按钮应为装到别处…");
  await settle();
  await clearScope();
});

// ============ 卸载 Mechbox(最后一步：卸载后 server 退出) ============
group("uninstall", []);
await step("卸载 Mechbox：现查被改过的几处，移走其余的，退出后删除数据库", async () => {
  const appDir = path.dirname(LIBRARY);
  for (const name of ["omicron", "sigma"]) {
    fs.mkdirSync(`${HOME}/code/last/${name}`, { recursive: true });
    fs.writeFileSync(`${HOME}/code/last/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "${name}"\n---\n`);
  }
  await fetchLocal(`${HOME}/code/last`);
  await toast("已入库 2 个技能");
  await settle();
  await selectScope("Claude Code");
  for (const name of ["omicron", "sigma"]) {
    await card(name).locator('[role="switch"]').click();
    await toast(`已安装「${name}」`);
    await settle();
  }
  await clearScope();
  const skillsDir = `${HOME}/.claude/skills`;
  // 装好之后才手动改，快照里还是没改过：弹窗打开时要现查出来。
  fs.appendFileSync(`${skillsDir}/sigma/SKILL.md`, "\nedited by hand\n");
  // 不是库装的技能文件夹，卸载不碰它。
  fs.mkdirSync(`${skillsDir}/hand-made`, { recursive: true });
  fs.writeFileSync(`${skillsDir}/hand-made/SKILL.md`, '---\nname: hand-made\ndescription: "mine"\n---\n');

  await page.locator(".a-left .nav-item", { hasText: "设置" }).click();
  await btn(section("关于"), "卸载 Mechbox…").click();
  await modal().locator('[data-slot="dialog-title"]', { hasText: "卸载 Mechbox" }).waitFor();
  await modal().locator('[data-slot="choice"]', { hasText: "保留已安装的文件夹" }).waitFor();
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "sigma · Claude Code · 全局" }).count()) === 1, "被改过的 sigma 应列出来");
  assert((await modal().locator('[data-slot="list-row"]', { hasText: "omicron" }).count()) === 0, "没改过的 omicron 不应列为被改过");
  await modal().locator('[data-slot="choice"]', { hasText: "移到废纸篓，但保留被改过的" }).click();
  await btn(modal(), "卸载并退出").click();
  // server 关掉以后才删数据库。
  const gone = async () => {
    for (let i = 0; i < 40; i++) {
      const up = await fetch(URL, { signal: AbortSignal.timeout(1000) }).then((r) => (r.body?.cancel(), true), () => false);
      if (!up && !fs.existsSync(appDir)) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  };
  assert(await gone(), "卸载后 server 应退出，应用目录应被删除");
  // server 模式没有废纸篓，移走即删除。
  assert(!fs.existsSync(`${skillsDir}/omicron`), "没改过的 omicron 应被移走");
  assert(fs.readFileSync(`${skillsDir}/sigma/SKILL.md`, "utf8").includes("edited by hand"), "被改过的 sigma 应原样保留");
  assert(fs.existsSync(`${skillsDir}/hand-made/SKILL.md`), "不是库装的 hand-made 不应受影响");
});

const selected = plan(steps, process.argv.slice(2), NETWORK);
if (selected.list || process.env.E2E_PLAN_ONLY === "1") {
  if (selected.list) for (const s of selected.steps) console.log(`${s.group}\t${s.name}`);
  else console.log(`运行 ${selected.steps.length} 步，其中 ${selected.steps.length - selected.selected.size} 步为前置步骤`);
} else {
  if (!HOME || !URL || !ZIP_URL || !ZIP_DIR || !SHOTS || !LIBRARY) throw new Error("缺少 E2E 环境变量，请用 run.sh 运行");
  fs.mkdirSync(SHOTS, { recursive: true });
  const results = [];
  const status = new Map();
  let stopped = false;
  const started = performance.now();
  const timeout = Number(process.env.E2E_TIMEOUT_MS ?? 600000);
  const stepTimeout = Number(process.env.E2E_STEP_TIMEOUT_MS ?? 120000);
  if (![timeout, stepTimeout].every((n) => Number.isFinite(n) && n > 0)) throw new Error("E2E 超时必须是正数毫秒");
  try {
    await deadline(async () => {
      browser = await chromium.launch({ channel: "chrome", headless: true, timeout: 15000 });
      if (stopped) {
        await browser.close();
        return;
      }
      page = await browser.newPage({ viewport: { width: 1400, height: 880 } });
      if (stopped) {
        await browser.close();
        return;
      }
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(15000);
      await page.context().tracing.start({ screenshots: true, snapshots: true });
      page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
      page.on("console", (m) => m.type() === "error" && problems.push("console: " + m.text()));
      page.on("response", async (r) => {
        if (r.status() < 400) return;
        const body = await r.text().catch(() => "");
        problems.push(`http ${r.status()} ${r.url()} ${body.slice(0, 160)}`);
      });
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url().includes("/wails/runtime")) pendingCalls.add(r);
      });
      page.on("requestfinished", (r) => pendingCalls.delete(r));
      page.on("requestfailed", (r) => pendingCalls.delete(r));
      page.on("request", (r) => {
        if (r.method() !== "POST" || !r.url().includes("/wails/runtime")) return;
        const body = JSON.parse(r.postData() ?? "{}");
        // Wails 的取消请求:object 10(CancelCall),args 里是被取消调用的 call-id
        if (body.object === 10) cancelled.add(body.args?.["call-id"]);
        if (body.args?.methodID === Number(previewMethodID)) {
          previewCalls++;
          previewRequests.push(body.args.args[0]);
        }
        if (body.args?.methodID === Number(refsMethodID)) {
          refsCalls++;
          refsCallIDs.push(body.args["call-id"]);
        }
      });

      await page.goto(URL);
      await page.waitForSelector(".a-list");
      // 左栏「设置」那一行悬停写出数据库位置(发布版的左栏不常驻它)。
      const settingsTitle = await page.locator(".a-left .nav-item", { hasText: "设置" }).getAttribute("title");
      assert.equal(settingsTitle, `数据库：${LIBRARY}`, "应用必须打开本次运行的临时数据库");
      assert(fs.realpathSync(LIBRARY).startsWith(fs.realpathSync(HOME) + path.sep), "数据库必须位于临时 HOME 内");
      if (!selected.steps.some((s) => s.group === "first-open")) {
        await btn(modal(), "先不入库").click();
        await modal().waitFor({ state: "detached" });
        clearFirstFolders();
        await refocus();
        await settle();
      }
      for (const s of selected.steps) {
        if (stopped) break;
        const blocked = selected.dependencies.get(s).find((d) => status.get(d) !== "PASS");
        if (blocked) {
          status.set(s, "SKIP");
          results.push({ group: s.group, name: s.name, status: "SKIP", reason: `前置步骤未通过：${blocked.name}` });
          console.log("SKIP", s.name, `（前置步骤未通过：${blocked.name}）`);
          continue;
        }
        const start = performance.now();
        try {
          await deadline(s.fn, stepTimeout, `步骤超时：${s.name}`);
          if (stopped) break;
          status.set(s, "PASS");
          results.push({ group: s.group, name: s.name, status: "PASS", ms: Math.round(performance.now() - start) });
          console.log("PASS", s.name, `${results.at(-1).ms} ms`);
        } catch (e) {
          if (stopped) break;
          status.set(s, "FAIL");
          results.push({ group: s.group, name: s.name, status: "FAIL", ms: Math.round(performance.now() - start), error: e.stack ?? String(e) });
          console.log("FAIL", s.name, "—", e.stack ?? e);
          await page.screenshot({ path: path.join(SHOTS, `fail-${s.index + 1}.png`) }).catch(() => {});
          if (e.name === "DeadlineError") throw e;
          await page.unrouteAll({ behavior: "ignoreErrors" });
          await page.goto(URL).then(() => page.waitForSelector(".a-list")).catch(() => {});
        }
      }
      await page.screenshot({ path: path.join(SHOTS, "final.png") });
    }, timeout, "整套 E2E 运行超时");
  } catch (e) {
    stopped = true;
    if (!results.some((r) => r.error === e.stack)) {
      console.error(e.stack ?? e);
      results.push({ status: "FAIL", name: "测试运行器", error: e.stack ?? String(e) });
    }
  } finally {
    const failed = stopped || results.some((r) => r.status === "FAIL") || problems.some((p) => p.startsWith("pageerror"));
    if (page) await deadline(() => page.context().tracing.stop(failed ? { path: path.join(SHOTS, "trace.zip") } : {}), 5000, "保存 trace 超时").catch((e) => console.error(e.message));
    if (browser) await deadline(() => browser.close(), 5000, "关闭浏览器超时").catch((e) => console.error(e.message));
    fs.writeFileSync(path.join(SHOTS, "results.json"), JSON.stringify({ ms: Math.round(performance.now() - started), results, problems }, null, 2));
    console.log(`\n${results.filter((r) => r.status === "PASS").length} 通过，${results.filter((r) => r.status === "FAIL").length} 失败，${results.filter((r) => r.status === "SKIP").length} 跳过`);
    console.log("页面错误 / 失败请求:");
    for (const p of problems.filter((p) => !p.startsWith("console: Failed to load resource"))) console.log("  ", p);
    process.exitCode = failed ? 1 : 0;
    if (stopped) process.exit(1);
  }
}
