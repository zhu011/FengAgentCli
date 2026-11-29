/**
 * @fengagent/web-ui — 任务池视图（P3-1：opt-in 任务池认领）
 *
 * 挂小队详情页「任务池」区。契约对齐 DSH P3-1 后端（5fbe133）：
 * - claimable 列表（GET /api/agent-tasks?claimable=1&squad=…）；
 * - 原子认领（POST /:id/claim {agent}——输家 409 原样展示）；
 * - 池视图（GET /api/agent-tasks?pool=1&squad=…）：已被认领/租约态
 *   （claimedBy / leaseExpiresAt / leaseExpired——后端给结论，前端不算时间）；
 * - 认领策略：assigned 点名派发为默认不变，pool 才进池（opt-in）。
 */

import { useCallback, useEffect, useState } from "react";
import { Hand, Loader2, RefreshCw } from "lucide-react";
import type { ApiClient } from "../api/client.ts";
import type { ClaimableTask, PoolTask } from "../api/types.ts";

/** 任务池（小队详情页签） */
export function TaskPoolPane({ client, squadId }: { client: ApiClient; squadId: string }) {
  const [claimable, setClaimable] = useState<ClaimableTask[]>([]);
  const [pool, setPool] = useState<PoolTask[]>([]);
  const [agents, setAgents] = useState<Array<{ id: string; displayName: string }>>([]);
  const [claimAgent, setClaimAgent] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [claim, poolView] = await Promise.all([
        client.listClaimableTasks(squadId),
        client.listPoolTasks(squadId),
      ]);
      setClaimable(claim);
      setPool(poolView);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, squadId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    void (async () => {
      try {
        const list = await client.listAgents();
        setAgents(list.map((a) => ({ id: a.id, displayName: a.displayName })));
      } catch {
        setAgents([]);
      }
    })();
  }, [client]);

  async function claim(taskId: string) {
    const agentId = claimAgent.trim();
    if (!agentId) {
      setError("请先选择认领的智能体");
      return;
    }
    if (busy) return;
    setBusy(taskId);
    setError(null);
    setNotice(null);
    try {
      const result = await client.claimTask(taskId, agentId);
      setNotice(
        `已认领「${taskId.slice(0, 24)}…」（租约至 ${new Date(result.leaseExpiresAt).toLocaleTimeString()}；过期自动回池）`,
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "认领失败（可能已被抢走）");
      await reload();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="ag-form" data-testid="squad-task-pool">
      <div className="tm-libhead">
        <h3 className="ag-section__title">
          <Hand size={14} aria-hidden="true" /> 任务池（开放抢单 · opt-in）
        </h3>
        <button type="button" className="ag-btn" onClick={() => void reload()}>
          <RefreshCw size={14} aria-hidden="true" /> 刷新
        </button>
      </div>
      {error && <div className="ag-page__hint ag-page__hint--error">{error}</div>}
      {notice && <div className="ag-page__hint">{notice}</div>}

      <div className="ag-form__row">
        <label className="ag-form__label">
          说明：claim_policy=pool 的任务进池（默认 assigned 点名派发不变）；池内成员先到先得——
          原子认领，输家 409 原样展示；认领后持租约（过期自动 requeue 回池，不判死）。
        </label>
      </div>

      {/* 认领人选择 */}
      <div className="permission-add" style={{ marginBottom: 8 }}>
        <select
          className="permission-add__select"
          aria-label="认领智能体"
          value={claimAgent}
          onChange={(e) => setClaimAgent(e.target.value)}
        >
          <option value="">谁去认领？选择智能体…</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>{a.displayName}（{a.id}）</option>
          ))}
        </select>
      </div>

      {/* 可认领列表 */}
      {loading ? (
        <div className="ag-page__empty">
          <Loader2 className="ag-page__spin" size={16} aria-hidden="true" /> 加载中…
        </div>
      ) : claimable.length === 0 ? (
        <div className="ag-page__empty" data-testid="pool-empty">池内暂无可认领任务</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {claimable.map((t) => (
            <div key={t.id} className="permission-grants__item" data-claimable-id={t.id} style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="permission-grants__tool">{t.content.slice(0, 60)}</span>
                {t.skillTags?.map((tag) => (
                  <span key={tag} className="permission-grants__badge permission-grants__badge--muted">{tag}</span>
                ))}
              </div>
              <div className="ag-runtime-card__meta" style={{ opacity: 0.6 }}>
                {t.id} · 池范围 {t.poolScope || "全局"}
              </div>
              <div className="permission-add" style={{ marginTop: 0 }}>
                <button
                  type="button"
                  className="permission-add__btn"
                  disabled={busy === t.id || claimAgent === ""}
                  title="原子认领（条件 UPDATE；已被抢走则 409）"
                  onClick={() => void claim(t.id)}
                >
                  <Hand size={12} aria-hidden="true" /> {busy === t.id ? "认领中…" : "认领"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 已被认领/租约态（池视图） */}
      <div className="ag-form__row" style={{ marginTop: 12 }}>
        <label className="ag-form__label">已被认领 / 租约态（{pool.filter((t) => t.claimedBy).length}）</label>
        {pool.filter((t) => t.claimedBy).length === 0 ? (
          <span className="ag-runtime-card__meta" style={{ opacity: 0.7 }}>（暂无认领中任务）</span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {pool.filter((t) => t.claimedBy).map((t) => (
              <div key={t.id} className="permission-grants__item" data-claimed-task-id={t.id}>
                <span className="permission-grants__tool">{t.content.slice(0, 40)}</span>
                <span className={`permission-grants__badge ${t.leaseExpired ? "permission-grants__badge--deny" : "permission-grants__badge--running"}`}>
                  {t.leaseExpired ? "租约过期 · 待回收" : `${t.claimedBy} 持有`}
                </span>
                {!t.leaseExpired && t.leaseExpiresAt && (
                  <span className="ag-runtime-card__meta" style={{ opacity: 0.6 }}>
                    至 {new Date(t.leaseExpiresAt).toLocaleTimeString()}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
