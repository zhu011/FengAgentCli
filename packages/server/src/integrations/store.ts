/**
 * @fengagent/server — 集成定义仓（`<dataRoot>/integrations.json`）
 *
 * 沿用项目「目录/文件即真相」的口径：一个 JSON 文件装全部集成定义 + 触发规则 +
 * 轮询游标，凭据只存 `secret://NAME` 引用（真值在 `secrets.env`）。
 *
 * 写入用「临时文件 + rename」原子替换：进程被杀不会留下半个 JSON；读取失败
 * （文件不存在 / 人工改坏）降级为空仓并保留原文件，下一次写入才覆盖。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "@fengagent/shared";
import type {
  IntegrationCursor,
  IntegrationPlatform,
  IntegrationRecord,
  IntegrationRule,
  IntegrationStatus,
  IntegrationUpsertRequest,
} from "./types.ts";
import { summarize } from "./rules.ts";

const log = createLogger("integrations-store");

/** 落盘文件结构（带版本号，后续加字段可迁移） */
interface IntegrationsFile {
  version: 1;
  integrations: IntegrationRecord[];
}

/** 仓选项 */
export interface IntegrationStoreOptions {
  /** 数据根（文件 = `<dataRoot>/integrations.json`） */
  dataRoot: string;
  /** 时钟（测试注入） */
  now?: () => number;
  /** id 工厂（测试注入） */
  idFactory?: () => string;
}

/** 平台 → 连接器形态 */
const MODE_BY_PLATFORM: Record<IntegrationPlatform, IntegrationRecord["mode"]> = {
  github: "github-poll",
  feishu: "feishu-ws",
};

/** 合法的平台集合 */
const PLATFORMS: readonly IntegrationPlatform[] = ["github", "feishu"];

/** 校验规则 id 唯一且非空；缺 id 时补一个稳定的 */
function normalizeRules(rules: IntegrationRule[]): IntegrationRule[] {
  const seen = new Set<string>();
  return rules.map((rule, index) => {
    const id = rule.id !== undefined && rule.id.trim() !== "" ? rule.id.trim() : `rule_${index + 1}`;
    const unique = seen.has(id) ? `${id}_${index + 1}` : id;
    seen.add(unique);
    return {
      ...rule,
      id: unique,
      match: rule.match ?? {},
      action: rule.action,
      ...(rule.limit === undefined ? {} : { limit: rule.limit }),
    };
  });
}

/**
 * 集成定义仓。
 */
export class IntegrationStore {
  readonly path: string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private integrations = new Map<string, IntegrationRecord>();

  constructor(options: IntegrationStoreOptions) {
    this.path = join(options.dataRoot, "integrations.json");
    this.now = options.now ?? Date.now;
    this.idFactory =
      options.idFactory ?? (() => Math.random().toString(36).slice(2, 10));
    this.load();
  }

  /** 从磁盘加载（坏文件降级为空） */
  private load(): void {
    this.integrations.clear();
    if (!existsSync(this.path)) return;
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<IntegrationsFile>;
      const list = Array.isArray(raw.integrations) ? raw.integrations : [];
      for (const item of list) {
        if (item === null || typeof item !== "object") continue;
        if (typeof item.id !== "string" || item.id === "") continue;
        if (typeof item.name !== "string") continue;
        if (!PLATFORMS.includes(item.platform)) continue;
        const rules = (Array.isArray(item.rules) ? normalizeRules(item.rules) : []).filter(
          (rule) =>
            rule.action !== undefined &&
            typeof rule.action.agent === "string" &&
            rule.action.agent.trim() !== "",
        );
        this.integrations.set(item.id, {
          ...item,
          mode: item.mode ?? MODE_BY_PLATFORM[item.platform],
          enabled: item.enabled !== false,
          credentials: item.credentials ?? {},
          config: item.config ?? {},
          rules,
          status: item.status ?? (item.enabled === false ? "stopped" : "running"),
          createdAt: item.createdAt ?? new Date(this.now()).toISOString(),
          updatedAt: item.updatedAt ?? new Date(this.now()).toISOString(),
        });
      }
    } catch (err) {
      log.warn(
        "load",
        `integrations.json 解析失败（已按空仓启动，原文件不会被删除）：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** 原子落盘 */
  private save(): void {
    const payload: IntegrationsFile = {
      version: 1,
      integrations: [...this.integrations.values()].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      ),
    };
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmp, this.path);
  }

  /** 全部集成（按创建时间） */
  list(): IntegrationRecord[] {
    return [...this.integrations.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
  }

  /** 单个集成 */
  get(id: string): IntegrationRecord | undefined {
    return this.integrations.get(id);
  }

  /**
   * 新建 / 覆盖集成。
   *
   * @param request - 请求体
   * @returns 落盘后的记录
   */
  upsert(request: IntegrationUpsertRequest): IntegrationRecord {
    if (!PLATFORMS.includes(request.platform)) {
      throw new Error(`不支持的平台: ${String(request.platform)}（P1 只支持 github / feishu）`);
    }
    const name = request.name?.trim() ?? "";
    if (name === "") throw new Error("集成名称不能为空");
    const at = new Date(this.now()).toISOString();
    const existing = request.id !== undefined ? this.integrations.get(request.id) : undefined;
    const id = existing?.id ?? `int_${this.idFactory()}`;
    const rules = normalizeRules(request.rules ?? existing?.rules ?? []);
    for (const rule of rules) {
      if (rule.action === undefined || rule.action.agent === undefined || rule.action.agent.trim() === "") {
        throw new Error(`规则 ${rule.id} 缺少 action.agent`);
      }
    }
    const record: IntegrationRecord = {
      id,
      name,
      platform: request.platform,
      mode: MODE_BY_PLATFORM[request.platform],
      enabled: request.enabled ?? existing?.enabled ?? true,
      credentials: request.credentials ?? existing?.credentials ?? {},
      config: (request.config ?? existing?.config ?? {}) as IntegrationRecord["config"],
      rules,
      ...(existing?.cursor === undefined ? {} : { cursor: existing.cursor }),
      status: existing?.status ?? (request.enabled === false ? "stopped" : "running"),
      ...(existing?.lastEventAt === undefined ? {} : { lastEventAt: existing.lastEventAt }),
      ...(existing?.lastError === undefined ? {} : { lastError: existing.lastError }),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    this.integrations.set(id, record);
    this.save();
    return record;
  }

  /** 删除集成 */
  remove(id: string): boolean {
    const deleted = this.integrations.delete(id);
    if (deleted) this.save();
    return deleted;
  }

  /** 启停 */
  setEnabled(id: string, enabled: boolean): IntegrationRecord {
    const record = this.require(id);
    const next: IntegrationRecord = {
      ...record,
      enabled,
      status: enabled ? "running" : "stopped",
      ...(enabled ? {} : { lastError: undefined }),
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.integrations.set(id, next);
    this.save();
    return next;
  }

  /** 更新状态 / 最近事件时间（连接器上报用；不触碰 updatedAt） */
  patchStatus(
    id: string,
    patch: { status?: IntegrationStatus; lastError?: string | null; lastEventAt?: string },
  ): IntegrationRecord | undefined {
    const record = this.integrations.get(id);
    if (!record) return undefined;
    const next: IntegrationRecord = { ...record };
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.lastError !== undefined) {
      if (patch.lastError === null || patch.lastError === "") delete next.lastError;
      else next.lastError = summarize(patch.lastError, 500);
    }
    if (patch.lastEventAt !== undefined) next.lastEventAt = patch.lastEventAt;
    this.integrations.set(id, next);
    this.save();
    return next;
  }

  /** 保存轮询游标 */
  saveCursor(id: string, cursor: IntegrationCursor): void {
    const record = this.integrations.get(id);
    if (!record) return;
    this.integrations.set(id, { ...record, cursor });
    this.save();
  }

  private require(id: string): IntegrationRecord {
    const record = this.integrations.get(id);
    if (!record) throw new Error(`集成不存在: ${id}`);
    return record;
  }
}
