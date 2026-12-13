/**
 * @fengagent/server — 连接器工厂
 *
 * 按集成的 `platform` / `mode` 选连接器；P1 只有 GitHub 轮询与飞书 WS。
 * 工厂可注入（服务层测试不必真连平台）。
 */

import type { ConnectorContext, ConnectorFactory, IntegrationConnector } from "../types.ts";
import type { FeishuSdkLike } from "./feishu.ts";
import { FeishuWsConnector } from "./feishu.ts";
import { GithubPollConnector } from "./github.ts";

/** 工厂依赖（测试注入 fetch / SDK loader） */
export interface ConnectorDeps {
  fetchImpl?: typeof fetch;
  sdkLoader?: () => Promise<FeishuSdkLike>;
}

/**
 * 默认连接器工厂。
 *
 * @param deps - 可注入依赖
 * @returns 连接器工厂
 */
export function createConnectorFactory(deps: ConnectorDeps = {}): ConnectorFactory {
  return (context: ConnectorContext): IntegrationConnector => {
    const { platform } = context.integration;
    if (platform === "github") {
      return new GithubPollConnector({
        ...context,
        ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      });
    }
    if (platform === "feishu") {
      return new FeishuWsConnector({
        ...context,
        ...(deps.sdkLoader === undefined ? {} : { sdkLoader: deps.sdkLoader }),
      });
    }
    throw new Error(`P1 不支持的平台: ${String(platform)}`);
  };
}
