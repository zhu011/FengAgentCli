/**
 * @fengagent/server — GitHub 轮询连接器（P1，零公网、零暴露）
 *
 * 纯出站 fetch：
 * - `GET /repos/{repo}/issues?state=all&sort=updated&direction=desc&since=…`
 * - `GET /repos/{repo}/issues/comments?sort=updated&direction=desc&since=…`
 *
 * 游标按仓库分开持久化（`integrations.json` 的 `cursor.repos`），ETag 走
 * `If-None-Match`：304 不返回正文，也**不占 REST 限额**（认证 5000/h）。
 *
 * 首次轮询不重放历史：没有游标时只回看 `bootstrapWindowMinutes`（默认 30 分钟），
 * 否则一启用集成就会把仓库里所有老 issue 变成任务。
 */

import type {
  ConnectorContext,
  GithubConnectorConfig,
  GithubRepoCursor,
  IntegrationConnector,
  IntegrationCursor,
  NormalizedEvent,
} from "../types.ts";
import { redactSecrets, summarize as makeSummary } from "../rules.ts";

/** GitHub API 默认地址 */
const DEFAULT_BASE_URL = "https://api.github.com";

/** 默认轮询间隔（GitHub 建议 >= 60s；低于 15s 会快速耗限额） */
const DEFAULT_INTERVAL_MS = 60_000;

/** 首次回看窗口（分钟） */
const DEFAULT_BOOTSTRAP_MINUTES = 30;

/** 每页条数（最大 100） */
const PER_PAGE = 100;

/** 游标重叠（秒）：避免同一秒内多条更新因边界被漏掉 */
const OVERLAP_SECONDS = 60;

/** GitHub 连接器选项 */
export interface GithubConnectorOptions extends ConnectorContext {
  /** 注入 fetch（测试 mock / 企业代理） */
  fetchImpl?: typeof fetch;
}

/** GitHub 单条 issue 的最小形状（只声明用到的字段） */
interface GithubIssue {
  id: number;
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  user?: { login?: string } | null;
  labels?: Array<{ name?: string } | string>;
  pull_request?: unknown;
}

/** GitHub 单条 comment 的最小形状 */
interface GithubComment {
  id: number;
  body?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  issue_url?: string;
  user?: { login?: string } | null;
}

/** 请求结果 */
type GithubResponse<T> =
  | { notModified: true }
  | { notModified: false; data: T; etag?: string };

/**
 * 解析仓库列表：`repos` 数组优先，`repo` 单值兜底，去重。
 *
 * @param config - 连接器配置
 * @returns 仓库列表
 */
export function resolveRepos(config: GithubConnectorConfig): string[] {
  const list = [
    ...(Array.isArray(config.repos) ? config.repos : []),
    ...(typeof config.repo === "string" ? [config.repo] : []),
  ]
    .map((repo) => repo.trim())
    .filter((repo) => repo !== "");
  return [...new Set(list)];
}

/** 取较晚的 ISO 时间 */
function maxIso(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** ISO 减秒 */
function minusSeconds(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) - seconds * 1000).toISOString();
}

/** label 归一为字符串数组 */
function labelNames(labels: GithubIssue["labels"]): string[] {
  if (!Array.isArray(labels)) return [];
  return labels
    .map((label) => (typeof label === "string" ? label : label.name ?? ""))
    .filter((name) => name !== "");
}

/** 从 issue_url 里取 issue number（`.../issues/12`） */
function issueNumberFromUrl(url: string | undefined): string {
  if (url === undefined) return "";
  const matched = /\/(\d+)$/.exec(url);
  return matched?.[1] ?? "";
}

/**
 * GitHub 轮询连接器。
 */
export class GithubPollConnector implements IntegrationConnector {
  private readonly context: ConnectorContext;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly intervalMs: number;
  private readonly bootstrapMs: number;
  private cursor: IntegrationCursor;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private polling: Promise<void> | undefined;

  constructor(options: GithubConnectorOptions) {
    this.context = options;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new Error("当前运行时没有 fetch（需要 Bun 或 Node 18+）");
    }
    this.fetchImpl = fetchImpl;
    const config = options.integration.config;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.intervalMs = Math.max(15_000, config.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.bootstrapMs = Math.max(1, config.bootstrapWindowMinutes ?? DEFAULT_BOOTSTRAP_MINUTES) * 60_000;
    this.cursor = {
      repos: { ...(options.integration.cursor?.repos ?? {}) },
    };
  }

  /** 起轮询（先立即跑一次，再按间隔） */
  async start(): Promise<void> {
    this.stopped = false;
    await this.pollNow();
    this.timer = setInterval(() => {
      void this.pollNow().catch(() => undefined);
    }, this.intervalMs);
    // 不拖住进程退出（同 leaseTimer / runHistorySweeper 口径）
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** 停轮询（幂等） */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.polling?.catch(() => undefined);
  }

  /** 立即轮询一次（测试/手动触发） */
  async pollNow(): Promise<void> {
    if (this.stopped) return;
    // 串行化：上一轮没跑完就跳过本轮，避免游标互相覆盖
    if (this.polling !== undefined) return this.polling;
    this.polling = this.runPoll().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  /** 一轮完整轮询 */
  private async runPoll(): Promise<void> {
    const repos = resolveRepos(this.context.integration.config);
    if (repos.length === 0) {
      throw new Error("GitHub 集成没有配置 repos（至少一个 owner/name）");
    }
    const token = this.context.resolveSecret(
      this.context.integration.credentials["token"] ?? "secret://GITHUB_TOKEN",
    );
    if (token === undefined || token === "") {
      // 公开仓库可以匿名轮询（60 次/小时），私有仓库必须配 token。
      // 不在这里硬失败：让「public repo 演示」零凭据可跑，限额错误由 403 明确报出。
      this.context.log("warn", "GitHub token 未配置，按匿名访问（公开仓库 60 次/小时）");
    }
    let firstError: unknown;
    for (const repo of repos) {
      try {
        await this.pollRepo(repo, token);
      } catch (err) {
        firstError ??= err;
        this.context.log(
          "warn",
          `GitHub 轮询 ${repo} 失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.context.saveCursor(this.cursor);
    if (firstError !== undefined) throw firstError;
    this.context.report({ status: "running", error: null });
  }

  /** 单仓库：issues + comments */
  private async pollRepo(repo: string, token: string | undefined): Promise<void> {
    const state = (this.cursor.repos ?? {})[repo] ?? {};
    const bootstrapped = state.issuesSince !== undefined || state.commentsSince !== undefined;
    const nowIso = new Date(this.context.now()).toISOString();
    const defaultSince = new Date(this.context.now() - this.bootstrapMs).toISOString();
    let next: GithubRepoCursor = { ...state };

    // 1) issues
    const issuesSince = state.issuesSince ?? (bootstrapped ? undefined : defaultSince);
    const issuesUrl = this.buildUrl(repo, "/issues", issuesSince);
    const issuesResult = await this.request<GithubIssue[]>(issuesUrl, state.issuesEtag, token);
    if (!issuesResult.notModified) {
      let newest: string | undefined;
      for (const issue of issuesResult.data) {
        // P1 只做 issue；PR 走同接口但带 pull_request 字段，留给 P2
        if (issue.pull_request !== undefined) continue;
        const updatedAt = issue.updated_at ?? issue.created_at;
        if (updatedAt === undefined) continue;
        newest = maxIso(newest, updatedAt);
        const eventType = this.issueEventType(issue, issuesSince);
        if (eventType === undefined) continue;
        const sender = issue.user?.login ?? "unknown";
        const summary = makeSummary(
          `#${issue.number} ${issue.title ?? ""} [${issue.state ?? "open"}] by ${sender}`,
        );
        const event: NormalizedEvent = {
          platform: "github",
          eventType,
          deliveryId: `issue-${issue.id}-${updatedAt}`,
          sender,
          summary,
          occurredAt: updatedAt,
          repo,
          labels: labelNames(issue.labels),
          payload: {
            repo,
            number: issue.number,
            title: issue.title ?? "",
            body: redactSecrets(issue.body ?? ""),
            url: issue.html_url ?? "",
            state: issue.state ?? "open",
            author: sender,
            labels: labelNames(issue.labels),
          },
        };
        await this.context.emit(event);
      }
      next.issuesSince = this.nextSince(issuesSince, newest ?? nowIso);
      next.issuesEtag = issuesResult.etag;
    }

    // 2) issue comments
    const commentsSince = state.commentsSince ?? (bootstrapped ? undefined : defaultSince);
    const commentsUrl = this.buildUrl(repo, "/issues/comments", commentsSince);
    const commentsResult = await this.request<GithubComment[]>(commentsUrl, state.commentsEtag, token);
    if (!commentsResult.notModified) {
      let newest: string | undefined;
      for (const comment of commentsResult.data) {
        const updatedAt = comment.updated_at ?? comment.created_at;
        if (updatedAt === undefined) continue;
        newest = maxIso(newest, updatedAt);
        const eventType =
          comment.created_at !== undefined && comment.updated_at !== undefined &&
          Date.parse(comment.updated_at) - Date.parse(comment.created_at) > 1000
            ? "issue_comment.updated"
            : "issue_comment.created";
        const sender = comment.user?.login ?? "unknown";
        const body = comment.body ?? "";
        const event: NormalizedEvent = {
          platform: "github",
          eventType,
          deliveryId: `comment-${comment.id}-${updatedAt}`,
          sender,
          summary: makeSummary(`评论 #${issueNumberFromUrl(comment.issue_url)}：${body}`),
          occurredAt: updatedAt,
          repo,
          payload: {
            repo,
            number: issueNumberFromUrl(comment.issue_url),
            title: "",
            body: redactSecrets(body),
            url: comment.html_url ?? "",
            author: sender,
          },
        };
        await this.context.emit(event);
      }
      next.commentsSince = this.nextSince(commentsSince, newest ?? nowIso);
      next.commentsEtag = commentsResult.etag;
    }

    next.polledAt = nowIso;
    this.cursor.repos = { ...(this.cursor.repos ?? {}), [repo]: next };
  }

  /** issue 事件类型（首次基线内 opened；关闭优先；其余 updated） */
  private issueEventType(issue: GithubIssue, since: string | undefined): string | undefined {
    if (issue.state === "closed") return "issues.closed";
    if (issue.created_at !== undefined && since !== undefined && Date.parse(issue.created_at) >= Date.parse(since)) {
      return "issues.opened";
    }
    if (since === undefined) return "issues.opened";
    return "issues.updated";
  }

  /** 下一轮 since：max(旧值, 最新 updated - 重叠) */
  private nextSince(previous: string | undefined, newest: string | undefined): string | undefined {
    if (newest === undefined) return previous;
    const overlapped = minusSeconds(newest, OVERLAP_SECONDS);
    return maxIso(previous, overlapped) ?? overlapped;
  }

  /** 拼 URL（issues 要 state=all；comments 不认 state，统一带 sort/direction） */
  private buildUrl(repo: string, suffix: string, since: string | undefined): string {
    const params = new URLSearchParams({
      sort: "updated",
      direction: "desc",
      per_page: String(PER_PAGE),
    });
    if (suffix === "/issues") params.set("state", "all");
    if (since !== undefined) params.set("since", since);
    return `${this.baseUrl}/repos/${repo}${suffix}?${params.toString()}`;
  }

  /** 带 ETag / 鉴权的 GET（token 缺省 = 匿名，仅公开仓库） */
  private async request<T>(
    url: string,
    etag: string | undefined,
    token: string | undefined,
  ): Promise<GithubResponse<T>> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "FengAgentCli-integrations",
    };
    if (token !== undefined && token !== "") headers["Authorization"] = `Bearer ${token}`;
    if (etag !== undefined && etag !== "") headers["If-None-Match"] = etag;
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers,
      // 启动期可能是同步等首轮轮询：没有超时会让宿主卡在网络上
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 304) return { notModified: true };
    if (!response.ok) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const reset = response.headers.get("x-ratelimit-reset");
      const detail = await response.text().catch(() => "");
      const suffix =
        response.status === 403 || response.status === 429
          ? `（剩余限额 ${remaining ?? "?"}，重置 ${reset ?? "?"}）`
          : "";
      throw new Error(
        `GitHub API ${response.status} ${response.statusText}${suffix}: ${detail.slice(0, 300)}`,
      );
    }
    const data = (await response.json()) as T;
    const newEtag = response.headers.get("etag") ?? undefined;
    return { notModified: false, data, ...(newEtag === undefined ? {} : { etag: newEtag }) };
  }
}
