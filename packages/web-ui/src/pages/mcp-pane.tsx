/**
 * @fengagent/web-ui — MCP 配置面板（P3-2）
 *
 * 挂 agent 详情「配置」页（skill 挂载区旁）。契约对齐 DSH P3-2 后端：
 * - 列表（GET /api/agents/:id/mcp）：名称 / 类型（stdio/sse）/ 目标 /
 *   env key 数（值不泄漏）/ 启用与挂载状态 / 更新时间；
 * - 增删改：stdio（command/args/env）/ sse（url/headers）双形态表单；
 *   PATCH 的 "****" 约定（沿用旧敏感值）在 UI 提示；
 * - 启停开关（PATCH enabled）+ 测试连接（POST probe：真连一次，
 *   回工具数与清单，失败原因原样展示）。
 */

import { useCallback, useEffect, useState } from "react";
import { Loader2, Plug, RefreshCw } from "lucide-react";
import type { ApiClient } from "../api/client.ts";
import type { AgentMcpServerView, McpProbeResult } from "../api/types.ts";

export function McpPane({ client, agentId }: { client: ApiClient; agentId: string }) {
  const [servers, setServers] = useState<AgentMcpServerView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** 添加表单 */
  const [addOpen, setAddOpen] = useState(false);
  const [fName, setFName] = useState("");
  const [fType, setFType] = useState<"stdio" | "sse">("stdio");
  const [fCommand, setFCommand] = useState("");
  const [fUrl, setFUrl] = useState("");
  const [fArgs, setFArgs] = useState("");
  const [fEnv, setFEnv] = useState("");
  const [fDesc, setFDesc] = useState("");
  const [probe, setProbe] = useState<McpProbeResult | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setServers(await client.listMcpServers(agentId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "MCP 列表加载失败");
    } finally {
      setLoading(false);
    }
  }, [client, agentId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** 返回是否成功（失败保留表单与已填值，改名即可重交） */
  async function run(label: string, fn: () => Promise<AgentMcpServerView[]>): Promise<boolean> {
    if (busy) return false;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      setServers(await fn());
      setNotice(label);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function add() {
    const name = fName.trim();
    if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      setError("名称必填（字母/数字/连字符，作 JSON key）");
      return;
    }
    const env: Record<string, string> = {};
    for (const line of fEnv.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      env[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    const args = fArgs.trim() === "" ? [] : fArgs.trim().split(/\s+/);
    const config =
      fType === "stdio"
        ? { type: "stdio" as const, command: fCommand.trim(), args, ...(Object.keys(env).length ? { env } : {}) }
        : { type: "sse" as const, url: fUrl.trim() };
    if (fType === "stdio" && fCommand.trim() === "") {
      setError("stdio 类型必填 command");
      return;
    }
    if (fType === "sse" && fUrl.trim() === "") {
      setError("sse 类型必填 URL");
      return;
    }
    const ok = await run(`已添加 ${name}`, () => client.addMcpServer(agentId, name, config));
    if (ok) {
      setFName(""); setFCommand(""); setFUrl(""); setFArgs(""); setFEnv(""); setFDesc("");
      setAddOpen(false);
    }
  }

  async function doProbe(name: string) {
    if (busy) return;
    setBusy(`probe:${name}`);
    setError(null);
    setProbe(null);
    try {
      setProbe(await client.probeMcpServer(agentId, name));
    } catch (err) {
      setError(err instanceof Error ? err.message : "探测失败");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="ag-form" data-testid="agent-mcp">
      <div className="tm-libhead">
        <h3 className="ag-section__title">
          <Plug size={14} aria-hidden="true" /> MCP servers（派单时按此配置注入 MCP 工具）
        </h3>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="ag-btn" onClick={() => setAddOpen((v) => !v)}>
            {addOpen ? "收起表单" : "添加 server"}
          </button>
          <button type="button" className="ag-btn" onClick={() => void reload()}>
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      {error && <div className="ag-page__hint ag-page__hint--error">{error}</div>}
      {notice && <div className="ag-page__hint">{notice}</div>}
      {probe && (
        <div className={`ag-page__hint ${probe.status === "connected" ? "" : "ag-page__hint--error"}`} data-testid="mcp-probe-result">
          {probe.status === "connected"
            ? `✓ ${probe.name} 连接成功：${probe.toolCount} 个工具（${probe.tools.slice(0, 6).join("、")}${probe.toolCount > 6 ? "…" : ""}）`
            : `✗ ${probe.name} 连接失败：${probe.error ?? "未知原因"}`}
        </div>
      )}

      {/* 添加表单 */}
      {addOpen && (
        <div data-testid="mcp-add-form" style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
          <div className="permission-add">
            <input
              className="permission-add__input"
              placeholder="名称（如 context7）"
              value={fName}
              onChange={(e) => setFName(e.target.value)}
              aria-label="MCP 名称"
            />
            <select
              className="permission-add__select"
              value={fType}
              onChange={(e) => setFType(e.target.value as "stdio" | "sse")}
              aria-label="MCP 类型"
            >
              <option value="stdio">stdio（子进程）</option>
              <option value="sse">sse（HTTP 流）</option>
            </select>
          </div>
          {fType === "stdio" ? (
            <>
              <div className="permission-add">
                <input
                  className="permission-add__input"
                  placeholder="command（如 npx / node）"
                  value={fCommand}
                  onChange={(e) => setFCommand(e.target.value)}
                  aria-label="MCP command"
                />
                <input
                  className="permission-add__input"
                  placeholder="args（空格分隔）"
                  value={fArgs}
                  onChange={(e) => setFArgs(e.target.value)}
                  aria-label="MCP args"
                />
              </div>
              <textarea
                className="ag-form__select"
                rows={2}
                placeholder="env（逐行 KEY=VALUE；敏感值落盘、界面只回掩码）"
                value={fEnv}
                onChange={(e) => setFEnv(e.target.value)}
              />
            </>
          ) : (
            <input
              className="ag-form__select"
              placeholder="URL（https://…）"
              value={fUrl}
              onChange={(e) => setFUrl(e.target.value)}
              aria-label="MCP URL"
            />
          )}
          <input
            className="ag-form__select"
            placeholder="备注（可选）"
            value={fDesc}
            onChange={(e) => setFDesc(e.target.value)}
            aria-label="MCP 备注"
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
        </div>
      )}

      {/* 列表 */}
      {loading ? (
        <div className="ag-page__empty">
          <Loader2 className="ag-page__spin" size={16} aria-hidden="true" /> 加载中…
        </div>
      ) : servers.length === 0 ? (
        <div className="ag-page__empty" data-testid="mcp-empty">未配置 MCP server（可选功能——配了派单时注入 MCP 工具）</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {servers.map((s) => (
            <div key={s.name} className="permission-grants__item" data-mcp-name={s.name} style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="permission-grants__tool">{s.name}</span>
                <span className={`permission-grants__badge ${s.mounted ? "permission-grants__badge--allow" : "permission-grants__badge--muted"}`}>
                  {s.type}{s.mounted ? " · 已挂载" : " · 未启用"}
                </span>
                <span className="ag-runtime-card__meta" style={{ marginLeft: "auto", opacity: 0.6 }}>
                  {s.target} {s.envKeys.length > 0 ? `· env ${s.envKeys.length}` : ""}
                </span>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="permission-grants__revoke"
                  disabled={busy !== null}
                  title="测试连接：真连一次，回工具数与清单"
                  onClick={() => void doProbe(s.name)}
                >
                  {busy === `probe:${s.name}` ? "探测中…" : "测试连接"}
                </button>
                <button
                  type="button"
                  className="permission-grants__revoke"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(s.mounted ? `已停用 ${s.name}` : `已启用 ${s.name}`, () =>
                      client.updateMcpServer(agentId, s.name, { enabled: !s.mounted } as Partial<import("../api/types.ts").McpServerInput>),
                    )
                  }
                >
                  {s.mounted ? "停用" : "启用"}
                </button>
                <button
                  type="button"
                  className="permission-grants__revoke"
                  disabled={busy !== null}
                  title="删除定义并摘掉启用名单"
                  onClick={() => void run(`已删除 ${s.name}`, () => client.deleteMcpServer(agentId, s.name))}
                >
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
