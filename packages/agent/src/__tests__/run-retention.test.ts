/**
 * @fengagent/agent — 运行历史保留 / 清理（P3-3）测试
 *
 * 覆盖 TTL 清理的四条口径：
 * 1. 只删**终态**派单 + 早于 cut-off 的（在跑的、新的都不动）；
 * 2. 会话：跳过 `status=running`，连同 `messages` 一起删；
 * 3. 群消息默认不清（群是共同历史），显式 `kinds:["group"]` 才清；
 * 4. 按 agent 隔离 + `dryRun` 只数不删。
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRetention } from "../run-retention.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

interface Fixture {
  dir: string;
  tasksDb: string;
  sessionsDb: string;
  groupsDb: string;
}

/** 建三个库的最小可用表结构（与真实仓同名列） */
function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "feng-run-retention-"));
  const tasksDb = join(dir, "agent-tasks.db");
  const sessionsDb = join(dir, "sessions.db");
  const groupsDb = join(dir, "groups.db");

  const tasks = new Database(tasksDb);
  tasks.exec(`
    CREATE TABLE agent_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      runtime TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE TABLE agent_task_events (
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      at INTEGER NOT NULL,
      type TEXT NOT NULL,
      detail TEXT
    );
  `);
  tasks.close();

  const sessions = new Database(sessionsDb);
  sessions.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      status TEXT,
      created_at INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      role TEXT,
      content TEXT,
      created_at INTEGER
    );
  `);
  sessions.close();

  const groups = new Database(groupsDb);
  groups.exec(`
    CREATE TABLE group_messages (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      from_kind TEXT NOT NULL,
      from_name TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  groups.close();

  return { dir, tasksDb, sessionsDb, groupsDb };
}

/** 插一条派单 + 一条事件 */
function addTask(
  fixture: Fixture,
  task: { id: string; agentId: string | null; status: string; createdAt: number; finishedAt?: number },
): void {
  const db = new Database(fixture.tasksDb);
  db.query(
    "INSERT INTO agent_tasks (id, agent_id, runtime, status, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(task.id, task.agentId, "fake", task.status, task.createdAt, task.finishedAt ?? null);
  db.query(
    "INSERT INTO agent_task_events (task_id, seq, at, type) VALUES (?, 1, ?, 'task/created')",
  ).run(task.id, task.createdAt);
  db.close();
}

/** 插一条会话 + 两条消息 */
function addSession(
  fixture: Fixture,
  session: { id: string; agentId: string; status: string; at: number },
): void {
  const db = new Database(fixture.sessionsDb);
  db.query(
    "INSERT INTO sessions (id, agent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(session.id, session.agentId, session.status, session.at, session.at);
  for (let index = 0; index < 2; index += 1) {
    db.query(
      "INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'user', '{}', ?)",
    ).run(`${session.id}-m${index}`, session.id, session.at);
  }
  db.close();
}

/** 插一条群发言 */
function addGroupMessage(
  fixture: Fixture,
  message: { id: string; fromName: string; at: number },
): void {
  const db = new Database(fixture.groupsDb);
  db.query(
    "INSERT INTO group_messages (id, group_id, seq, from_kind, from_name, content, created_at) VALUES (?, 'g1', 1, 'runtime', ?, 'hi', ?)",
  ).run(message.id, message.fromName, message.at);
  db.close();
}

/** 某表剩余行数 */
function count(dbPath: string, table: string): number {
  const db = new Database(dbPath);
  const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  db.close();
  return row.n;
}

describe("RunRetention — 运行历史清理", () => {
  test("只删终态且早于 cut-off 的派单（在跑的 / 新的 / 别人的都不动）", () => {
    const fixture = makeFixture();
    try {
      addTask(fixture, { id: "old-done", agentId: "coder", status: "replied", createdAt: NOW - 40 * DAY, finishedAt: NOW - 39 * DAY });
      addTask(fixture, { id: "old-failed", agentId: "coder", status: "failed", createdAt: NOW - 40 * DAY, finishedAt: NOW - 38 * DAY });
      addTask(fixture, { id: "old-running", agentId: "coder", status: "running", createdAt: NOW - 40 * DAY });
      addTask(fixture, { id: "new-done", agentId: "coder", status: "replied", createdAt: NOW - 2 * DAY, finishedAt: NOW - 1 * DAY });
      addTask(fixture, { id: "other-agent", agentId: "writer", status: "replied", createdAt: NOW - 40 * DAY, finishedAt: NOW - 39 * DAY });

      const retention = new RunRetention({
        dataRoot: fixture.dir,
        now: () => NOW,
      });
      const result = retention.cleanup({ agentId: "coder", before: NOW - 30 * DAY });

      expect(result.counts.dispatch).toBe(2);
      expect(result.counts.events).toBe(2);
      expect(result.skipped.dispatch).toBe(1); // old-running
      expect(count(fixture.tasksDb, "agent_tasks")).toBe(3); // running + new + other
      expect(count(fixture.tasksDb, "agent_task_events")).toBe(3);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test("无可删终态记录时 skipped 仍报告（非终态早于 cut-off 的可见性）", () => {
    const fixture = makeFixture();
    try {
      // 只有在跑的记录（早于 cut-off）：counts=0，但 skipped 不能因此漏报
      addTask(fixture, { id: "only-running", agentId: "coder", status: "running", createdAt: NOW - 40 * DAY });
      addTask(fixture, { id: "only-claimed", agentId: "coder", status: "claimed", createdAt: NOW - 35 * DAY });

      const retention = new RunRetention({
        dataRoot: fixture.dir,
        now: () => NOW,
      });
      const result = retention.cleanup({ agentId: "coder", before: NOW - 30 * DAY });

      expect(result.counts.dispatch).toBe(0);
      expect(result.skipped.dispatch).toBe(2); // running + claimed 都要可见
      expect(count(fixture.tasksDb, "agent_tasks")).toBe(2); // 什么都没删
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test("会话与消息一起删；running 会话跳过", () => {
    const fixture = makeFixture();
    try {
      addSession(fixture, { id: "old-idle", agentId: "coder", status: "idle", at: NOW - 40 * DAY });
      addSession(fixture, { id: "old-running", agentId: "coder", status: "running", at: NOW - 40 * DAY });
      addSession(fixture, { id: "new-idle", agentId: "coder", status: "idle", at: NOW - 1 * DAY });

      const retention = new RunRetention({ dataRoot: fixture.dir, now: () => NOW });
      const result = retention.cleanup({ agentId: "coder", before: NOW - 30 * DAY });

      expect(result.counts.session).toBe(1);
      expect(result.counts.messages).toBe(2);
      expect(result.skipped.session).toBe(1);
      expect(count(fixture.sessionsDb, "sessions")).toBe(2);
      expect(count(fixture.sessionsDb, "messages")).toBe(4);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test("群消息默认不清；显式 kinds=['group'] 才清", () => {
    const fixture = makeFixture();
    try {
      addGroupMessage(fixture, { id: "g-old", fromName: "coder", at: NOW - 40 * DAY });
      addGroupMessage(fixture, { id: "g-new", fromName: "coder", at: NOW - 1 * DAY });

      const retention = new RunRetention({ dataRoot: fixture.dir, now: () => NOW });
      const byDefault = retention.cleanup({ agentId: "coder", before: NOW - 30 * DAY });
      expect(byDefault.counts.group).toBe(0);
      expect(count(fixture.groupsDb, "group_messages")).toBe(2);

      const explicit = retention.cleanup({
        agentId: "coder",
        before: NOW - 30 * DAY,
        kinds: ["group"],
      });
      expect(explicit.kinds).toEqual(["group"]);
      expect(explicit.counts.group).toBe(1);
      expect(count(fixture.groupsDb, "group_messages")).toBe(1);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test("dryRun 只数不删（预演与真删同口径）", () => {
    const fixture = makeFixture();
    try {
      addTask(fixture, { id: "old-done", agentId: "coder", status: "replied", createdAt: NOW - 40 * DAY, finishedAt: NOW - 39 * DAY });
      addSession(fixture, { id: "old-idle", agentId: "coder", status: "idle", at: NOW - 40 * DAY });

      const retention = new RunRetention({ dataRoot: fixture.dir, now: () => NOW });
      const preview = retention.cleanup({ agentId: "coder", before: NOW - 30 * DAY, dryRun: true });

      expect(preview.dryRun).toBe(true);
      expect(preview.counts.dispatch).toBe(1);
      expect(preview.counts.events).toBe(1);
      expect(preview.counts.session).toBe(1);
      expect(preview.counts.messages).toBe(2);
      expect(count(fixture.tasksDb, "agent_tasks")).toBe(1);
      expect(count(fixture.sessionsDb, "sessions")).toBe(1);

      const real = retention.cleanup({ agentId: "coder", before: NOW - 30 * DAY });
      expect(real.counts).toEqual(preview.counts);
      expect(count(fixture.tasksDb, "agent_tasks")).toBe(0);
      expect(count(fixture.sessionsDb, "sessions")).toBe(0);
      expect(count(fixture.sessionsDb, "messages")).toBe(0);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

