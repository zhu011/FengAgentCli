/**
 * @fengagent/web-ui — 集成子视图（外部平台入站触发 P1）
 *
 * 团队页「集成」子视图：配置区（集成卡列表 + 添加/启停/测试/手动轮询/删除）
 * + 事件日志区（倒序：来源/摘要/建任务跳转/审批状态）。
 * 契约对齐 packages/server/src/integrations/routes/integrations.ts。
 */

import { useCallback, useEffect, useState } from "react";
import { Loader2, Plug, RefreshCw, Trash2, Zap } from "lucide-react";
import type { ApiClient } from "../api/client.ts";
import type { IntegrationDto, IntegrationEventDto } from "../api/types.ts";

/** 状态徽标文案 */
const INTEGRATION_STATUS: Record<string, string> = {
  running: "运行中",
  stopped: "已停用",
  error: "错误",
};

/** 平台显示名 */
const PLATFORM_LABEL: Record<string, string> = {
  github: "GitHub 轮询",
  feishu: "飞书 WS",
};

/** 事件状态徽标色 */
function eventStatusBadgeClass(status: string): string {
  if (status === "dispatched" || status === "handled") return "permission-grants__badge--allow";
  if (status === "skipped" || status === "rate_limited" || status === "duplicate") return "permission-grants__badge--muted";
  if (status === "rejected" || status === "error") return "permission-grants__badge--ask";
  return "permission-grants__badge--muted";
}

/** 事件状态文案 */
function eventStatusLabel(e: IntegrationEventDto): string {
  const base: Record<string, string> = {
    dispatched: "已建任务",
    handled: "已处理",
    skipped: "未命中规则",
    rate_limited: "超频跳过",
    duplicate: "幂等去重",
    rejected: "拒绝",
    error: "错误",
  };
  const s = base[e.status] ?? e.status;
  return e.approvalStatus === "pending" ? `${s} · 待审批` : e.approvalStatus === "approved" ? `${s} · 已批准` : e.approvalStatus === "denied" ? `${s} · 已拒绝` : s;
}

export function IntegrationsView({ client }: { client: ApiClient }) {
  const [integrations, setIntegrations] = useState<IntegrationDto[] | null>(null);
  const [events, setEvents] = useState<IntegrationEventDto[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** 添加表单 */
  const [formOpen, setFormOpen] = useState(false);
  const [fName, setFName] = useState("");
  const [fPlatform, setFPlatform] = useState<"github" | "feishu">("github");
  const [fRepos, setFRepos] = useState("");
  const [fAgent, setFAgent] = useState("");
  const [fWhitelist, setFWhitelist] = useState("");

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, evts] = await Promise.all([
        client.listIntegrations(),
        client.listIntegrationEvents({ limit: 50 }),
      ]);
      setIntegrations(list);
      setEvents(evts);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setIntegrations(null);
      setEvents(null);
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 周期刷新事件日志（新事件进来能看到；不做 SSE 轮询加重）
  useEffect(() => {
    const timer = setInterval(() => {
      void client.listIntegrationEvents({ limit: 50 }).then(setEvents).catch(() => {});
    }, 5_000);
    return () => clearInterval(timer);
  }, [client]);

  async function run(label: string, fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(label);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(null);
    }
  }

  async function add() {
    const name = fName.trim();
    if (name === "") {
      setError("名称必填");
      return;
    }
    // 规则按后端契约（match / action / limit 三段；repos 进 config 不进规则）
    const match: Record<string, unknown> =
      fPlatform === "github"
        ? { events: ["issues.opened", "issues.labeled"], senderIn: fWhitelist.trim() === "" ? [] : fWhitelist.trim().split(/[\s,]+/) }
        : { events: ["im.message.receive_v1"], senderIn: fWhitelist.trim() === "" ? [] : fWhitelist.trim().split(/[\s,]+/) };
    const rules = [
      {
        match,
        action: { agent: fAgent.trim() === "" ? "assistant" : fAgent.trim() },
        limit: { maxTasksPerHour: 10 },
      },
    ];
    const config =
      fPlatform === "github" && fRepos.trim() !== ""
        ? { repos: fRepos.trim().split(/[\s,]+/).filter(Boolean) }
        : {};
    await run(`已添加集成「${name}」`, () =>
      client.upsertIntegration({ name, platform: fPlatform, enabled: true, config, rules }),
    );
    setFName(""); setFRepos(""); setFAgent(""); setFWhitelist("");
    setFormOpen(false);
  }

  async function test(id: string) {
    if (busy) return;
    setBusy(`test:${id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await client.testIntegration(id);
      setNotice(result.ok ? "连通性测试通过" : `测试失败：${result.message ?? "未知原因"}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "测试失败");
    } finally {
      setBusy(null);
    }
  }

  async function poll(id: string) {
    if (busy) return;
    setBusy(`poll:${id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await client.pollIntegration(id);
      setNotice(`手动轮询完成：收到 ${result.polled} 条事件，命中 ${result.matched} 条`);
      await client.listIntegrationEvents({ limit: 50 }).then(setEvents).catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "轮询失败");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="ag-section">
      <div className="tm-libhead">
        <h2 className="ag-section__title">
          <Plug size={14} aria-hidden="true" /> 集成（外部平台入站触发）
        </h2>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="ag-btn ag-btn--primary" onClick={() => setFormOpen((v) => !v)}>
            <Zap size={14} aria-hidden="true" /> 添加集成
          </button>
          <button type="button" className="ag-btn" onClick={() => void reload()}>
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {error && <div className="ag-page__hint ag-page__hint--error">{error}</div>}
      {notice && <div className="ag-page__hint">{notice}</div>}

      {/* 添加表单 */}
      {formOpen && (
        <div data-testid="integration-add-form" style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
          <div className="permission-add">
            <input
              className="permission-add__input"
              placeholder="名称（如 我的 GitHub 仓库）"
              value={fName}
              onChange={(e) => setFName(e.target.value)}
              aria-label="集成名称"
            />
            <select
              className="permission-add__select"
              value={fPlatform}
              onChange={(e) => setFPlatform(e.target.value as "github" | "feishu")}
              aria-label="集成平台"
            >
              <option value="github">GitHub 轮询</option>
              <option value="feishu">飞书 WS</option>
            </select>
          </div>
          {fPlatform === "github" && (
            <input
              className="ag-form__select"
              placeholder="监控仓库（owner/repo，逗号分隔；空 = 全部）"
              value={fRepos}
              onChange={(e) => setFRepos(e.target.value)}
              aria-label="监控仓库"
            />
          )}
          <input
            className="ag-form__select"
            placeholder="目标智能体 id（可选；不填走审批）"
            value={fAgent}
            onChange={(e) => setFAgent(e.target.value)}
            aria-label="目标智能体"
          />
          <input
            className="ag-form__select"
            placeholder="发送者白名单（逗号分隔；白名单直接建任务，非白名单走审批）"
            value={fWhitelist}
            onChange={(e) => setFWhitelist(e.target.value)}
            aria-label="发送者白名单"
          />
          <div className="permission-add">
            <button
              type="button"
              className="permission-add__btn"
              disabled={busy !== null}
              onClick={() => void add()}
            >
              {busy ? <Loader2 className="ag-page__spin" size={12} aria-hidden="true" /> : null} 添加
            </button>
          </div>
          <div className="ag-page__hint">
            凭据（GitHub Token / 飞书 App 凭据）以 <code>secret://</code> 引用写在服务端 secrets，界面永不显示真值；
            详细规则（labels/事件类型/限额）建好后用「测试」与「手动轮询」验证。
          </div>
        </div>
      )}

      {/* 集成列表 */}
      {loading ? (
        <div className="ag-page__empty">
          <Loader2 className="ag-page__spin" size={16} aria-hidden="true" /> 加载中…
        </div>
      ) : integrations === null ? (
        <div className="ag-page__empty">集成服务未就绪（503：未装配或后端未升级）</div>
      ) : integrations.length === 0 ? (
        <div className="ag-page__empty" data-testid="integration-empty">
          未配置集成 —— 用上方「添加集成」接入 GitHub 轮询 / 飞书 WS（事件到达自动触发 agent 建任务）
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {integrations.map((it) => (
            <div key={it.id} className="permission-grants__item" data-testid="integration-card" data-integration-id={it.id} style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="permission-grants__tool">{it.name}</span>
                <span className={`permission-grants__badge ${it.status === "running" ? "permission-grants__badge--allow" : it.status === "error" ? "permission-grants__badge--ask" : "permission-grants__badge--muted"}`} title={it.lastError ?? undefined}>
                  {PLATFORM_LABEL[it.platform] ?? it.platform} · {INTEGRATION_STATUS[it.status] ?? it.status}
                </span>
                <span className="ag-runtime-card__meta" style={{ marginLeft: "auto", opacity: 0.7 }}>
                  规则 {it.ruleCount}{it.lastEventAt ? ` · 最后事件 ${new Date(it.lastEventAt).toLocaleString()}` : ""}
                </span>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="permission-grants__revoke"
                  disabled={busy !== null}
                  title="真连一次（GitHub API / 飞书凭据校验）"
                  onClick={() => void test(it.id)}
                >
                  {busy === `test:${it.id}` ? "测试中…" : "测试"}
                </button>
                {it.type === "github-poll" && (
                  <button
                    type="button"
                    className="permission-grants__revoke"
                    disabled={busy !== null}
                    title="手动轮询一次（演示/排障用）"
                    onClick={() => void poll(it.id)}
                  >
                    {busy === `poll:${it.id}` ? "轮询中…" : "轮询"}
                  </button>
                )}
                <button
                  type="button"
                  className="permission-grants__revoke"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(it.enabled ? `已停用 ${it.name}` : `已启用 ${it.name}`, () =>
                      client.setIntegrationEnabled(it.id, !it.enabled))
                  }
                >
                  {it.enabled ? "停用" : "启用"}
                </button>
                <button
                  type="button"
                  className="permission-grants__revoke"
                  disabled={busy !== null}
                  title="删除集成定义（事件日志保留）"
                  onClick={() => void run(`已删除 ${it.name}`, () => client.deleteIntegration(it.id))}
                >
                  <Trash2 size={12} aria-hidden="true" /> 删除
                </button>
              </div>
              {it.lastError && (
                <div className="ag-runtime-card__meta" style={{ color: "var(--error, #e06c75)" }} title={it.lastError}>
                  {it.lastError.length > 90 ? `${it.lastError.slice(0, 90)}…` : it.lastError}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 事件日志 */}
      <div className="tm-libhead" style={{ marginTop: 16 }}>
        <h3 className="ag-section__title" style={{ opacity: 0.85 }}>事件日志（倒序，最多 50 条）</h3>
      </div>
      {events === null ? (
        <div className="ag-page__empty">事件日志不可用</div>
      ) : events.length === 0 ? (
        <div className="ag-page__empty" data-testid="integration-events-empty">暂无事件 —— 集成跑起来后，平台事件会出现在这里</div>
      ) : (
        <div className="ag-page__table-wrap" style={{ maxHeight: 420 }} data-testid="integration-events">
          <table className="ag-page__table">
            <thead>
              <tr>
                <th>时间</th>
                <th>集成</th>
                <th>类型</th>
                <th>摘要</th>
                <th>发送者</th>
                <th>结果</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td>{new Date(e.createdAt).toLocaleString()}</td>
                  <td>{e.integrationName}</td>
                  <td>{e.type}</td>
                  <td title={e.summary}>{e.summary.length > 60 ? `${e.summary.slice(0, 60)}…` : e.summary}</td>
                  <td>{e.sender}</td>
                  <td>
                    <span className={`permission-grants__badge ${eventStatusBadgeClass(e.status)}`}>
                      {eventStatusLabel(e)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
