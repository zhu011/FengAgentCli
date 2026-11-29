/**
 * @fengagent/server — 运行历史保留 / 手动清理 API（P3-3）测试
 *
 * 覆盖：
 * 1. `GET /api/agents/:id/runs/retention` 回 TTL / 自动清理开关 / cut-off；
 * 2. `POST .../cleanup` 缺省按 TTL 算 cut-off，`dryRun` 只数不删，真删后行没了；
 * 3. `FENG_RUN_HISTORY_TTL_DAYS=0`（永久保留）时不传 `before` → 400 `ttl_disabled`；
 * 4. `kinds` 非法 → 400。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry, RunIndex, RunRetention } from "@fengagent/agent";
import { resolveRunHistoryPolicy } from "@fengagent/shared";
import { createAgentRoutes } from "../routes/agents.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

interface Fixture {
  dir: string;
  app: ReturnType<typeof createAgentRoutes>;
  retention: RunRetention;
}

function makeFixture(options: { env?: Record<string, string | undefined> } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "feng-runs-cleanup-api-"));
  const registry = new AgentRegistry({ dataRoot: dir, workdir: dir });
  registry.create({ id: "coder", runtime: "fake" });

  const tasks = new Database(join(dir, "agent-tasks.db"));
  tasks.exec(`
    CREATE TABLE agent_tasks (
      id TEXT PRIMARY KEY, agent_id TEXT, runtime TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL, created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE agent_task_events (task_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL, detail TEXT);
    INSERT INTO agent_tasks (id, agent_id, runtime, status, created_at, finished_at)
      VALUES ('t_old', 'coder', 'fake', 'replied', ${NOW - 40 * DAY}, ${NOW - 39 * DAY});
    INSERT INTO agent_tasks (id, agent_id, runtime, status, created_at, finished_at)
      VALUES ('t_new', 'coder', 'fake', 'replied', ${NOW - 1 * DAY}, ${NOW - 1 * DAY});
    INSERT INTO agent_task_events (task_id, seq, at, type) VALUES ('t_old', 1, ${NOW - 40 * DAY}, 'task/created');
  `);
  tasks.close();

  const sessions = new Database(join(dir, "sessions.db"));
  sessions.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT, status TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    INSERT INTO sessions (id, agent_id, status, created_at, updated_at) VALUES ('s_old', 'coder', 'idle', ${NOW - 40 * DAY}, ${NOW - 40 * DAY});
    INSERT INTO sessions (id, agent_id, status, created_at, updated_at) VALUES ('s_new', 'coder', 'idle', ${NOW - 1 * DAY}, ${NOW - 1 * DAY});
    INSERT INTO messages (id, session_id, role, content, created_at) VALUES ('m1', 's_old', 'user', '{}', ${NOW - 40 * DAY});
  `);
  sessions.close();

  const retention = new RunRetention({ dataRoot: dir, now: () => NOW });
  const policy = resolveRunHistoryPolicy({
    FENG_RUN_HISTORY_TTL_DAYS: options.env?.FENG_RUN_HISTORY_TTL_DAYS,
    FENG_RUN_HISTORY_AUTO_CLEAN: options.env?.FENG_RUN_HISTORY_AUTO_CLEAN,
  });
  const app = createAgentRoutes({
    registry,
    runIndex: new RunIndex({ dataRoot: dir }),
    runRetention: retention,
    runHistoryPolicy: policy,
    now: () => NOW,
  });
  return { dir, app, retention };
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 偶发占用
    }
  }
});

/** 当前库里的行数 */
function count(dir: string, file: string, table: string): number {
  const db = new Database(join(dir, file));
  const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  db.close();
  return row.n;
}

describe("运行历史清理 API — P3-3", () => {
  test("retention 回策略；dryRun 只数不删；真删后行没了", async () => {
    const f = makeFixture({ env: { FENG_RUN_HISTORY_TTL_DAYS: "7" } });
    dirs.push(f.dir);

    const policyRes = await f.app.request("/coder/runs/retention");
    expect(policyRes.status).toBe(200);
    const policy = (await policyRes.json()) as {
      ttlDays: number;
      keepForever: boolean;
      autoClean: boolean;
      cutoff: string;
    };
    expect(policy.ttlDays).toBe(7);
    expect(policy.keepForever).toBe(false);
    expect(policy.autoClean).toBe(true);
    expect(policy.cutoff).toBe(new Date(NOW - 7 * DAY).toISOString());

    const previewRes = await f.app.request("/coder/runs/cleanup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      counts: { dispatch: number; events: number; session: number; messages: number };
      skipped: { dispatch: number; session: number };
    };
    expect(preview.ok).toBe(true);
    expect(preview.dryRun).toBe(true);
    expect(preview.counts.dispatch).toBe(1);
    expect(preview.counts.events).toBe(1);
    expect(preview.counts.session).toBe(1);
    expect(preview.counts.messages).toBe(1);
    // 预演不动库
    expect(count(f.dir, "agent-tasks.db", "agent_tasks")).toBe(2);
    expect(count(f.dir, "sessions.db", "sessions")).toBe(2);

    const realRes = await f.app.request("/coder/runs/cleanup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(realRes.status).toBe(200);
    const real = (await realRes.json()) as { dryRun: boolean; counts: typeof preview.counts };
    expect(real.dryRun).toBe(false);
    expect(real.counts).toEqual(preview.counts);
    expect(count(f.dir, "agent-tasks.db", "agent_tasks")).toBe(1);
    expect(count(f.dir, "agent-tasks.db", "agent_task_events")).toBe(0);
    expect(count(f.dir, "sessions.db", "sessions")).toBe(1);
    expect(count(f.dir, "sessions.db", "messages")).toBe(0);
  });

  test("TTL=0（永久保留）不传 before → 400 ttl_disabled；传 before 可手动清", async () => {
    const f = makeFixture({ env: { FENG_RUN_HISTORY_TTL_DAYS: "0" } });
    dirs.push(f.dir);

    const res = await f.app.request("/coder/runs/cleanup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ttl_disabled");

    const manual = await f.app.request("/coder/runs/cleanup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ before: NOW - 30 * DAY }),
    });
    expect(manual.status).toBe(200);
    expect(count(f.dir, "agent-tasks.db", "agent_tasks")).toBe(1);
  });

  test("kinds 非法 → 400", async () => {
    const f = makeFixture({ env: { FENG_RUN_HISTORY_TTL_DAYS: "7" } });
    dirs.push(f.dir);
    const res = await f.app.request("/coder/runs/cleanup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kinds: ["nope"] }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_request");
  });
});
