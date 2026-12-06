# 设计决策记录

每篇只记录一个长期不变的工程底座或产品底线，以及做这个决定的原因。产品交互与业务规则放在 [docs/product/](../product/positioning.md)，术语以 [CONTEXT.md](../../CONTEXT.md) 为准，具体行为以 `internal/library` 的 doc comment（`go doc -all ./internal/library`）和测试为准。决定不再成立时直接修改或删除，历史交给 git。

## 底线

- [0010 产品承诺：用户没有点头，Agent 用的技能就不变](0010-product-promises.md)

## 库与数据

- [0001 库的数据集中存在一个数据库里](0001-library-data-in-one-database.md)
- [0002 每个版本完整保存，相同内容的文件只存一份](0002-versions-store-each-file-once.md)
- [0003 数据库从 schema 版本 27 起逐版升级，升级 SQL 由命令生成](0003-database-upgrades-step-by-step.md)

## 来源与安装

- [0004 来源分类型，集合由来源推导](0004-sources-are-typed.md)
- [0005 作用域按 Agent 和层级记录，不按路径](0005-scope-is-agent-and-level-not-path.md)
- [0006 组安装是一个持续的选择](0006-group-install-is-a-standing-choice.md)

## 接口与应用

- [0007 错误码按界面要做的动作划分](0007-error-codes-follow-ui-actions.md)
- [0008 桌面端用 Wails v3，与库在同一个进程里](0008-desktop-is-wails-v3-in-process.md)
- [0011 设置都存在数据库里，不读环境变量](0011-settings-live-in-the-database.md)
- [0013 同步按机器存多份备份：推送可以自动，拉回始终手动](0013-sync-keeps-backups-per-machine.md)
