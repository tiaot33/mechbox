CREATE TABLE new_update_history (
    id INTEGER PRIMARY KEY,                             -- 记录主键,由 SQLite 分配;按 id 升序即先后顺序
    source_id INTEGER REFERENCES sources(id),           -- 所在集合(来源);NULL = 没有来源的技能的记录(用目录里的修改更新与回滚它)
    kind TEXT NOT NULL CHECK(kind IN ('update', 'skip', 'rollback')), -- update = 更新,skip = 跳过,rollback = 回滚
    revision TEXT NOT NULL DEFAULT '',                  -- 当时来源的来源版本:GitHub 为 commit,URL 为压缩包内容哈希,本地目录与用 Agent 目录里的修改更新时为空;回滚记被回滚那次的
    whole_revision INTEGER NOT NULL DEFAULT 0 CHECK(whole_revision IN (0, 1)), -- 跳过时:1 = 跳过整个来源版本(更新计划里有变化的技能全部跳过),0 = 跳过选中的几个技能
    commits TEXT NOT NULL DEFAULT '',                   -- 更新时:这段时间的提交说明,JSON 数组 [{sha, message, author, time}];只有 GitHub 来源有,其他为空
    rolls_back INTEGER REFERENCES update_history(id),   -- 回滚时:回滚的是哪一次更新;其他为 NULL
    from_agent TEXT NOT NULL DEFAULT '',                -- 用 Agent 目录里的修改更新时:取内容的那一处的 Agent 代码;从来源更新与其他记录为空
    from_project_id INTEGER,                            -- 用 Agent 目录里的修改更新时:取内容的那一处的项目 ID,NULL 为全局
    source_writeback_path TEXT NOT NULL DEFAULT '',     -- 用 Agent 目录修改更新本地目录来源时,同步写回的来源文件夹路径;为空表示未写回
    source_writeback_outcome TEXT NOT NULL DEFAULT '',  -- 本地来源文件夹写回或回滚的结果(更新为 library.ReinstallOutcome,回滚为 library.RollbackOutcome)
    source_writeback_error TEXT NOT NULL DEFAULT '',    -- 本地来源文件夹写回或回滚失败时的错误码(library.ErrorCode);其他为空
    created_at TEXT NOT NULL DEFAULT ''                 -- 记录时间,RFC3339Nano
);

INSERT INTO new_update_history ("id", "source_id", "kind", "revision", "whole_revision", "commits", "rolls_back", "from_agent", "from_project_id", "created_at")
SELECT "id", "source_id", "kind", "revision", "whole_revision", "commits", "rolls_back", "from_agent", "from_project_id", "created_at" FROM update_history;

DROP TABLE update_history;
ALTER TABLE new_update_history RENAME TO update_history;

CREATE UNIQUE INDEX update_history_rolls_back ON update_history(rolls_back) WHERE rolls_back IS NOT NULL;
