// 列表的分节：技能库页按集合或按组分节;作用域页上面按存在方式分节(已组安装的组、直接安装、不是 app 装的、不在技能库里、来自全局),
// 下面没装在这里的按集合或按组分节。
// 节标题可以收起;技能库页集合与组的节标题可以拖到右栏作用域(集合 = 把它的技能逐个直接安装，组 = 组安装),
// 拖到同类的节标题上调整先后;组的节标题也接受技能与集合(加入该组)。
// 节标题上只常驻名字、统计和要处理的事(集合的更新、来源里的新技能，组安装于哪些作用域);关系图、看来源里的其他技能、历史、
// 组的重命名与删除这类不常用的收在标题右边的「⋯」里，右键节标题是同一个菜单。
// 节标题和技能行对齐：标题的图标在行首勾选框那一列(鼠标移上去或勾了技能以后换成这一节的勾选框),标题的名字和行里的技能名在同一条线上;
// 名字和后面的数字说明按基线对齐;收起箭头在最右边，和行尾右对齐。
import type { Collection, Group, Skill, SkillID } from "@bindings/internal/library";
import { useEffect } from "react";
import { useT } from "@/lib/i18n";
import { useSnapshot } from "@/lib/library";
import { sourceChanges } from "@/lib/source-state";
import { collectionSkills, isLocal, revisionSummary, revisionText, sourceLabel } from "@/lib/source";
import { parseScope, placeOf, scopeKey, type ScopeKey } from "@/lib/scope";
import { scopeLabel } from "@/lib/places";
import { groupInstallIn, skillScopesOf } from "@/lib/installs";
import { wslTitle } from "@/lib/paths";
import { cn } from "@/lib/utils";
import { toggleSection, toggleUnfolded, useView } from "@/lib/view";
import { notInterested, previewNewSkills } from "@/features/fetch/preview";
import { installGroup, uninstallGroup } from "@/features/install/install";
import { openUpdate } from "@/features/update/update-dialog";
import { rereadDirectory } from "@/features/update/update";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { ContextMenuEntries, MoreMenu, useCollectionMenu, useGroupMenu, type MenuEntry } from "@/components/app/menus";
import { useCollectionDrop, useDnD, useGroupDrop } from "@/components/app/dnd";
import { Icon } from "@/components/ui/icon";
import { SourceIcon } from "@/components/app/icons";
import { Chip, PlaceAgentMark, WSLBadge } from "@/components/app/parts";
import { SectionPick } from "./pick";
import { nameIndent, pickColumn } from "./rows";

// Section 是一节：标题 + 一块行。标题左边留一列和行首的勾选框对齐(gutter;更新页的行不能勾选，不留),
// 给了 pick 时这一列是勾选框，一次勾上这一节的这些技能;actions 是标题右边常驻的(要处理的事),menu 是收起来的不常用的动作。
// defaultCollapsed 的节(项目里来自全局的)默认收起，点一下展开;收起状态记在界面状态里，按 id 存与默认相反的那些。搜索时都展开，搜到的行都看得见。
export function Section({
  id,
  icon,
  head,
  actions,
  menu,
  sub,
  defaultCollapsed = false,
  gutter = true,
  className,
  headProps,
  pick,
  children,
}: {
  id: string;
  icon?: React.ReactNode; // 画在勾选框那一列;没有这一列(gutter 为 false)时不画
  head: React.ReactNode;
  actions?: React.ReactNode;
  menu?: MenuEntry[];
  sub?: React.ReactNode; // 标题下面的一行(集合里来源新发布的技能)
  defaultCollapsed?: boolean;
  gutter?: boolean;
  className?: string;
  headProps?: React.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, unknown>;
  pick?: SkillID[];
  children: React.ReactNode;
}) {
  const flipped = useView((v) => v.flipped.has(id));
  const searching = useView((v) => !!v.search.trim());
  const collapsed = !searching && defaultCollapsed !== flipped;
  const picking = useView((v) => v.picked.size > 0);
  const pickable = !!pick?.length;
  const t = useT().list;
  const bar = (
    <div
      {...headProps}
      className={cn(
        // 吸顶时底下的行滚过去，标题用内容区的不透明底色挡住。
        "section-head group/head sticky top-0 z-[1] flex min-h-9 min-w-0 items-center gap-2 border-b border-border px-3 py-0.5 text-body bg-tile",
        headProps?.className,
      )}
    >
      {gutter && (
        <span className={cn("relative mr-[calc(var(--name-indent)-34px)] flex h-3.5 shrink-0 items-center justify-end", pickColumn)}>
          {icon && (
            <span className={cn("section-icon flex shrink-0", pickable && (picking ? "invisible" : "group-hover/head:invisible group-focus-within/head:invisible"))}>
              {icon}
            </span>
          )}
          {pick && (
            <span className="absolute inset-0 flex items-center justify-center">
              <SectionPick ids={pick} />
            </span>
          )}
        </span>
      )}
      <span className="flex min-w-0 grow items-baseline gap-2.5">{head}</span>
      {actions && <span className="flex shrink-0 items-center gap-1">{actions}</span>}
      {menu && <SectionMenu entries={menu} />}
      <button
        type="button"
        className="sec-toggle -mr-[5px] grid size-5 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-fill hover:text-foreground"
        aria-expanded={!collapsed}
        title={collapsed ? t.expandSection : t.collapseSection}
        onClick={() => toggleSection(id)}
      >
        <Icon name="down" className={cn("size-2.5 transition-transform", collapsed && "-rotate-90")} />
      </button>
    </div>
  );
  return (
    <section className={cn("list-section mt-4 first:mt-0", className)} data-section={id}>
      {menu ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>{bar}</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuEntries entries={menu} />
          </ContextMenuContent>
        </ContextMenu>
      ) : (
        bar
      )}
      {sub}
      {!collapsed && <div className="section-rows">{children}</div>}
    </section>
  );
}

// SectionMenu 是节标题右边的「⋯」:点开是这一节不常用的动作，和右键节标题的菜单一样。
function SectionMenu({ entries }: { entries: MenuEntry[] }) {
  const t = useT().list;
  return <MoreMenu entries={entries} label={t.sectionMore} className="section-more" />;
}

// Counts 是节标题上淡色的数字说明。
function Counts({ children }: { children: React.ReactNode }) {
  // 放不下时比名字先截短(名字是认出这一节的依据)，比后面的来源版本晚截。
  return <span className="min-w-0 shrink-[30] truncate text-caption text-muted-foreground">{children}</span>;
}

// inUse 是一节里算作在用的技能：装在至少一个地方的。技能库页节标题的个数和行的先后都按它。
const inUse = (s: ReturnType<typeof useSnapshot>, skills: Skill[]) => skills.filter((x) => skillScopesOf(s, x.id).length > 0);

// UseCounts 是技能库页节标题上的"在用 N · 共 M"。
function UseCounts({ skills }: { skills: Skill[] }) {
  const s = useSnapshot();
  const t = useT().list;
  return <Counts>{t.inUse(inUse(s, skills).length, skills.length)}</Counts>;
}

// CollectionSection 是技能库页集合的一节。标题：来源、在用几个、来源版本与有变化的个数，有更新时右边是「更新」,
// 本地目录来源的目录里有改过的技能时右边是「重新读取」;
// 「⋯」里是关系图、看来源里的其他技能与历史。标题可以整个拖到作用域，也接受拖来的集合(调整先后);标题下面是来源里新发布的技能。
export function CollectionSection({
  id,
  collection,
  pick,
  children,
}: {
  id: string;
  collection: Collection;
  pick: SkillID[];
  children: React.ReactNode;
}) {
  const s = useSnapshot();
  const dnd = useDnD();
  const drop = useCollectionDrop(collection.id);
  const t = useT();
  const skills = collectionSkills(s, collection);
  // 标题上的数字和行上的标记、更新页、计数是同一回事：「有变化」是有新版本或推测出改名、没跳过的(回滚掉的也算跳过);
  // 来源里已删除、用户没选继续保留的另写一项。都没有时不写，也没有「更新」。
  const found = sourceChanges(skills);
  const changed = found.changed.length;
  const deleted = found.deleted.length;
  const local = isLocal(collection.source);
  // 本地目录来源：目录里改过的技能(读目录时比出来的),右边是「重新读取」,一次读进整个目录的修改。
  const edited = found.localChanged.length;
  const label = sourceLabel(s, collection.source);
  const facts = [
    revisionText(revisionSummary(skills)),
    changed ? t.drawer.changedCount(changed) : "",
    deleted ? t.drawer.deletedCount(deleted) : "",
    edited ? t.list.localChangedCount(edited) : "",
  ].filter(Boolean);
  const menu = useCollectionMenu(collection, { graph: true });
  const head = (
    <>
      <span
        className="collection-handle flex min-w-0 cursor-grab items-baseline gap-2 active:cursor-grabbing"
        draggable
        onDragStart={(e) => dnd.start(e, { kind: "collection", id: collection.id }, t.list.collectionDrag(label, skills.length))}
        onDragEnd={dnd.end}
        title={t.list.collectionDragTitle(skills.length)}
      >
        <b className="section-name truncate text-heading" title={wslTitle(local ? collection.source.label : undefined)}>
          {label}
        </b>
        {local && <WSLBadge path={collection.source.label} />}
      </span>
      <UseCounts skills={skills} />
      <span className="min-w-0 grow shrink-[100] truncate text-caption text-muted-foreground" title={facts.join(" · ")}>
        {facts.join(" · ")}
      </span>
    </>
  );
  const actions = local
    ? edited > 0 && (
        <Button variant="pill" className="reread-directory" title={t.list.rereadDirectoryTitle} onClick={() => void rereadDirectory(collection.id)}>
          {t.list.reread}
        </Button>
      )
    : changed > 0 && (
        <Button variant="pill" onClick={() => openUpdate(collection.id)}>
          {t.list.update}
        </Button>
      );
  return (
    <Section
      id={id}
      icon={<SourceIcon type={collection.source.type} className="size-3.5 shrink-0 text-muted-foreground" />}
      pick={pick}
      head={head}
      actions={actions || undefined}
      menu={menu}
      sub={<CollectionNews collection={collection} />}
      headProps={drop}
    >
      {children}
    </Section>
  );
}

// CollectionNews 是集合节标题下的一行：来源里新发布的技能，去入库或不感兴趣。和技能名对齐。
function CollectionNews({ collection }: { collection: Collection }) {
  const s = useSnapshot();
  const t = useT();
  const fresh = collection.new_skills ?? [];
  if (!fresh.length) return null;
  return (
    <div className={cn("collection-new flex h-7 min-w-0 items-center gap-3 border-b border-row-line pr-3 text-caption text-muted-foreground", nameIndent)}>
      <span className="min-w-0 grow truncate">{t.drawer.newSkills(sourceLabel(s, collection.source), fresh)}</span>
      <Button variant="link" className="text-caption" onClick={() => previewNewSkills(collection.id)}>
        {t.drawer.goFetch}
      </Button>
      <Button variant="ghost" size="inline" className="text-caption" onClick={() => notInterested(collection.id, fresh)}>
        {t.drawer.notInterested}
      </Button>
    </div>
  );
}

// GroupSection 是技能库页组的一节。标题：组名、几个技能、组安装于哪些作用域(可以卸载);
// 「⋯」里是关系图、重命名与删除。标题可以整组拖到作用域(组安装),也接受技能与集合(加入该组)、拖来的组(调整先后)。
export function GroupSection({
  id,
  group,
  pick,
  children,
}: {
  id: string;
  group: Group;
  pick: SkillID[];
  children: React.ReactNode;
}) {
  const s = useSnapshot();
  const dnd = useDnD();
  const drop = useGroupDrop(group.id);
  const t = useT();
  const scopes = s.groupInstalls.filter((a) => a.group_id === group.id).map((a) => a.scope);
  const size = group.members?.length ?? 0;
  const menu = useGroupMenu(group, { graph: true });
  const head = (
    <>
      <span
        className="group-handle flex min-w-0 cursor-grab items-baseline gap-2 active:cursor-grabbing"
        draggable
        onDragStart={(e) => dnd.start(e, { kind: "group", id: group.id }, t.list.groupDrag(group.name, size))}
        onDragEnd={dnd.end}
        title={t.list.groupDragTitle(size)}
      >
        <b className="section-name truncate text-heading">{group.name}</b>
      </span>
      <Counts>{t.list.skillCount(size)}</Counts>
      <span className="inline-flex min-w-0 grow shrink-[100] items-center gap-1 self-center overflow-hidden text-caption whitespace-nowrap text-muted-foreground">
        {scopes.length ? (
          <>
            {t.list.groupInstalledIn}
            {scopes.map((sc) => (
              // 写全哪个 Agent 的哪一处(和作用域页的标题一样);× 卸载这一处的整组安装，总是先确认。
              <Chip key={scopeKey(sc)} small removeTitle={t.list.uninstallGroupHere} onRemove={() => uninstallGroup(group.id, sc)}>
                <PlaceAgentMark code={sc.agent} place={placeOf(sc)} />
                {scopeLabel(s, sc)}
              </Chip>
            ))}
          </>
        ) : (
          <span className="text-muted-foreground">{t.list.notGroupInstalled}</span>
        )}
      </span>
    </>
  );
  return (
    <Section id={id} icon={<Icon name="layers" className="size-3.5 shrink-0 text-muted-foreground" />} pick={pick} head={head} menu={menu} headProps={drop}>
      {children}
    </Section>
  );
}

// ScopeGroupSection 是作用域页里「已组安装的组」的一节：只关注这个作用域本身——写明组名、在这个作用域的组安装成员数，
// 右边直接提供卸载这个作用域的组安装(有成员没装上且项目在本机时也提供补齐成员);节标题同样接受拖来的技能与集合(加入该组并自动装到这里)。
export function ScopeGroupSection({
  id,
  group,
  scope,
  installed,
  pick,
  missingProject = false,
  children,
}: {
  id: string;
  group: Group;
  scope: ScopeKey;
  installed: number;
  pick: SkillID[];
  missingProject?: boolean;
  children: React.ReactNode;
}) {
  const s = useSnapshot();
  const drop = useGroupDrop(group.id);
  const t = useT().list;
  const sc = parseScope(scope);
  const target = groupInstallIn(s, group, scope) ?? sc;
  const size = group.members?.length ?? 0;
  const head = (
    <>
      <b className="section-name truncate text-heading">{group.name}</b>
      <Counts>{t.groupInstalledHere(installed, size)}</Counts>
    </>
  );
  const actions = (
    <>
      {installed < size && !missingProject && (
        <Button variant="ghost" className="scope-group-fill shrink-0" title={t.scopeGroupInstallMissingTitle} onClick={() => void installGroup(group.id, target)}>
          {t.scopeGroupInstallMissing}
        </Button>
      )}
      <Button
        variant="ghost"
        className="scope-group-uninstall shrink-0"
        title={t.uninstallGroupHere}
        onClick={() => void uninstallGroup(group.id, target)}
      >
        {t.scopeGroupUninstall}
      </Button>
    </>
  );
  return (
    <Section
      id={id}
      icon={<Icon name="layers" className="size-3.5 shrink-0 text-muted-foreground" />}
      pick={pick}
      head={head}
      actions={actions}
      headProps={drop}
    >
      {children}
    </Section>
  );
}

// PlainHead 是不能拖的节标题：没有来源、没有归组、作用域页的直接安装/不是 app 装的/未纳管技能/来自全局、作用域页下面那块(没装在这里的)的各节、项目页的各个 Agent。
// 图标交给 Section 的 icon,画在勾选框那一列。
export function PlainHead({ name, count, title }: { name: string; count: React.ReactNode; title?: string }) {
  return (
    <span className="flex min-w-0 grow items-baseline gap-2.5" title={title}>
      <b className="section-name truncate text-heading">{name}</b>
      <Counts>{count}</Counts>
    </span>
  );
}

// SkillRows 列出技能库页一节里的技能：装在至少一个地方的在前;没装的默认折成一行，点开再列出。
// 搜索时、或这一节一个都没装时(刚入库的集合)直接全部列出。
export function SkillRows({ id, skills, render }: { id: string; skills: Skill[]; render: (skill: Skill) => React.ReactNode }) {
  const s = useSnapshot();
  const t = useT().list;
  const searching = useView((v) => !!v.search.trim());
  const unfolded = useView((v) => v.unfolded.has(id));
  const used = inUse(s, skills);
  const idle = skills.filter((x) => !used.includes(x));
  // 刚入库的技能还没装，折在「没装的」里：展开，好让它们闪出来。
  const fresh = useView((v) => idle.some((x) => v.fresh?.ids.has(x.id)));
  useEffect(() => {
    if (fresh && !unfolded) toggleUnfolded(id);
  }, [fresh, unfolded, id]);
  const foldable = !searching && used.length > 0 && idle.length > 0;
  const label = unfolded ? t.hideNotInstalled : t.notInstalledFold(idle.map((x) => x.name));
  const shown = foldable && !unfolded ? used : [...used, ...idle];
  return (
    <>
      {shown.map(render)}
      {foldable && (
        <button
          type="button"
          className="not-installed-fold flex h-8 w-full min-w-0 items-center gap-4 px-3 text-left text-caption text-muted-foreground hover:bg-fill hover:text-foreground"
          aria-expanded={unfolded}
          onClick={() => toggleUnfolded(id)}
        >
          {/* 箭头在勾选框那一列，文字和技能名对齐。 */}
          <span className={cn("flex shrink-0 justify-center", pickColumn)}>
            <Icon name="chev" className={cn("size-2.5 transition-transform", unfolded && "rotate-90")} />
          </span>
          <span className="ml-[calc(var(--name-indent)-42px)] truncate">{label}</span>
        </button>
      )}
    </>
  );
}
