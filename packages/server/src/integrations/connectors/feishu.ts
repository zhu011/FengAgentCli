/**
 * @fengagent/server — 飞书 WS 长连接连接器（P1，零公网 IP）
 *
 * 用官方 `@larksuiteoapi/node-sdk` 的 `WSClient` 建长连接（飞书文档：无需公网 IP、
 * 无需内网穿透，仅企业自建应用可用）。收 `im.message.receive_v1`，按 `message_id`
 * 去重交给事件总线。
 *
 * 验签口径：
 * - WS 模式由 SDK 维持连接与鉴权；事件体可能带 `encrypt`（HTTP 兜底/转发场景），
 *   这里实现飞书 AES-256-CBC 解密（key = sha256(encryptKey)，IV = 密文前 16 字节）。
 * - 若配置了 `verificationToken`，解密后的 `token` 必须一致（防伪造投递）。
 * - HTTP 回调模式（P2）用 `X-Lark-Signature = sha256(timestamp + nonce + encryptKey + body)`，
 *   这里一并提供纯函数，后续接回调网关可直接复用。
 *
 * SDK 用动态 import：未安装时只有「启用飞书集成」会报错，不影响宿主启动与单测
 * （测试注入 `sdkLoader`，不需要真的装 SDK）。
 */

import { createDecipheriv, createHash } from "node:crypto";
import type {
  ConnectorContext,
  FeishuConnectorConfig,
  IntegrationConnector,
  NormalizedEvent,
} from "../types.ts";
import { redactSecrets, summarize as makeSummary } from "../rules.ts";

/** 飞书 SDK 的最小接口面（避免静态依赖，便于 mock） */
export interface FeishuEventDispatcherLike {
  register(handlers: Record<string, (data: unknown) => unknown>): FeishuEventDispatcherLike;
}

/** SDK 模块的最小接口面 */
export interface FeishuSdkLike {
  WSClient: new (options: {
    appId: string;
    appSecret: string;
    loggerLevel?: number;
  }) => {
    start(options: { eventDispatcher: FeishuEventDispatcherLike }): void | Promise<void>;
    stop?: () => void | Promise<void>;
  };
  EventDispatcher: new (options?: Record<string, unknown>) => FeishuEventDispatcherLike;
}

/** 飞书连接器选项 */
export interface FeishuConnectorOptions extends ConnectorContext {
  /** 注入 SDK 加载器（测试 mock / 自定义打包） */
  sdkLoader?: () => Promise<FeishuSdkLike>;
}

/** 默认 SDK 加载器（官方包，动态 import） */
const defaultSdkLoader = async (): Promise<FeishuSdkLike> => {
  const moduleName = "@larksuiteoapi/node-sdk";
  const mod = (await import(moduleName)) as unknown as FeishuSdkLike;
  if (typeof mod.WSClient !== "function" || typeof mod.EventDispatcher !== "function") {
    throw new Error("@larksuiteoapi/node-sdk 缺少 WSClient / EventDispatcher");
  }
  return mod;
};

/**
 * 飞书事件解密（AES-256-CBC）。
 *
 * 飞书 Encrypt Key 不是 32 字节密钥：`key = sha256(encryptKey)`（32 字节），
 * 密文 base64 解码后前 16 字节是 IV，其余是 AES-CBC 密文（PKCS7 padding）。
 *
 * @param encrypt - base64 密文
 * @param encryptKey - 应用配置的 Encrypt Key
 * @returns 解密后的 UTF-8 明文（通常是 JSON 字符串）
 */
export function decryptFeishuPayload(encrypt: string, encryptKey: string): string {
  if (encryptKey === "") throw new Error("飞书 Encrypt Key 为空，无法解密事件");
  const key = createHash("sha256").update(encryptKey).digest();
  const raw = Buffer.from(encrypt, "base64");
  if (raw.length <= 16) throw new Error("飞书加密事件长度非法");
  const iv = raw.subarray(0, 16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8");
}

/**
 * 飞书 HTTP 回调签名：`sha256(timestamp + nonce + encryptKey + body)`（hex）。
 *
 * WS 模式不用它；P2 的回调网关与测试 fixture 会用到。
 *
 * @param input - 时间戳 / nonce / Encrypt Key / 原始 body
 * @returns 十六进制签名
 */
export function computeLarkSignature(input: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  body: string;
}): string {
  return createHash("sha256")
    .update(`${input.timestamp}${input.nonce}${input.encryptKey}${input.body}`)
    .digest("hex");
}

/**
 * 校验飞书回调签名（常量时间比较）。
 *
 * @param input - 同 {@link computeLarkSignature}，另加 header 里的 signature
 * @returns 是否通过
 */
export function verifyLarkSignature(input: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  body: string;
  signature: string;
}): boolean {
  const expected = computeLarkSignature(input);
  const actual = input.signature.trim().toLowerCase();
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  return diff === 0;
}

/** 飞书事件体（只声明用到的字段） */
interface FeishuEventEnvelope {
  encrypt?: string;
  token?: string;
  header?: { event_type?: string; event_id?: string; create_time?: string };
  event?: {
    type?: string;
    sender?: {
      sender_id?: { open_id?: string; user_id?: string; union_id?: string };
      sender_type?: string;
    };
    message?: {
      message_id?: string;
      chat_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
      create_time?: string;
    };
  };
}

/** 从飞书消息 content 里抽纯文本（text / post 两种；其它类型跳过） */
export function extractFeishuText(messageType: string | undefined, content: string | undefined): string {
  if (content === undefined || content === "") return "";
  if (messageType === "post") {
    try {
      const parsed = JSON.parse(content) as {
        title?: string;
        content?: Array<Array<{ tag?: string; text?: string }>>;
      };
      const lines: string[] = [];
      if (typeof parsed.title === "string" && parsed.title !== "") lines.push(parsed.title);
      for (const paragraph of parsed.content ?? []) {
        const text = paragraph
          .map((node) => (node.tag === "text" ? node.text ?? "" : ""))
          .join("");
        if (text !== "") lines.push(text);
      }
      return lines.join("\n");
    } catch {
      return "";
    }
  }
  try {
    const parsed = JSON.parse(content) as { text?: string };
    return typeof parsed.text === "string" ? parsed.text : "";
  } catch {
    return content;
  }
}

/**
 * 飞书 WS 连接器。
 */
export class FeishuWsConnector implements IntegrationConnector {
  private readonly context: ConnectorContext;
  private readonly sdkLoader: () => Promise<FeishuSdkLike>;
  private client: { stop?: () => void | Promise<void> } | undefined;
  private stopped = false;

  constructor(options: FeishuConnectorOptions) {
    this.context = options;
    this.sdkLoader = options.sdkLoader ?? defaultSdkLoader;
  }

  /** 建长连接（SDK 自带断线重连） */
  async start(): Promise<void> {
    this.stopped = false;
    const integration = this.context.integration;
    const appId = this.context.resolveSecret(
      integration.credentials["appId"] ?? "secret://FEISHU_APP_ID",
    );
    const appSecret = this.context.resolveSecret(
      integration.credentials["appSecret"] ?? "secret://FEISHU_APP_SECRET",
    );
    if (appId === undefined || appId === "" || appSecret === undefined || appSecret === "") {
      throw new Error("飞书凭据缺失：请配置 appId / appSecret 的 secret 引用");
    }
    const sdk = await this.sdkLoader();
    const dispatcher = new sdk.EventDispatcher({});
    dispatcher.register({
      "im.message.receive_v1": (data: unknown) => this.handleRawEvent(data),
    });
    const client = new sdk.WSClient({ appId, appSecret, loggerLevel: 2 });
    this.client = client;
    await client.start({ eventDispatcher: dispatcher });
    this.context.report({ status: "running", error: null });
  }

  /** 停连接（幂等） */
  async stop(): Promise<void> {
    this.stopped = true;
    const client = this.client;
    this.client = undefined;
    if (client?.stop !== undefined) {
      await client.stop();
    }
  }

  /**
   * 处理原始事件：解密（若有）→ 验 token → 抽消息 → 发标准化事件。
   *
   * 公开是为了让测试直接喂 fixture（不必起真 WS）。
   *
   * @param raw - SDK 回调收到的原始事件
   * @returns 处理结果（飞书要求 3 秒内响应）
   */
  async handleRawEvent(raw: unknown): Promise<{ code: number; msg?: string }> {
    if (this.stopped) return { code: 0 };
    try {
      const envelope = this.normalizeEnvelope(raw);
      if (envelope === null) return { code: 0 };
      const eventType = envelope.header?.event_type ?? "im.message.receive_v1";
      if (eventType !== "im.message.receive_v1") return { code: 0 };
      const message = envelope.event?.message;
      const text = extractFeishuText(message?.message_type, message?.content);
      if (text.trim() === "") return { code: 0 };
      const senderType = envelope.event?.sender?.sender_type;
      if (senderType === "app" || senderType === "bot") return { code: 0 };
      const sender =
        envelope.event?.sender?.sender_id?.open_id ??
        envelope.event?.sender?.sender_id?.user_id ??
        envelope.event?.sender?.sender_id?.union_id ??
        "";
      const chatId = message?.chat_id ?? "";
      const messageId = message?.message_id ?? "";
      if (messageId === "") return { code: 0 };
      const chatWhitelist = (this.context.integration.config as FeishuConnectorConfig).chatIds ?? [];
      if (chatWhitelist.length > 0 && !chatWhitelist.includes(chatId)) return { code: 0 };
      const occurredAt =
        message?.create_time !== undefined && /^\d+$/.test(message.create_time)
          ? new Date(Number(message.create_time)).toISOString()
          : new Date(this.context.now()).toISOString();
      const event: NormalizedEvent = {
        platform: "feishu",
        eventType: "im.message.receive_v1",
        deliveryId: messageId,
        sender,
        summary: makeSummary(`[${chatId}] ${text}`),
        occurredAt,
        chatId,
        payload: {
          repo: "",
          title: "",
          body: redactSecrets(text),
          message: redactSecrets(text),
          url: "",
          chat_id: chatId,
          chat_type: message?.chat_type ?? "",
          message_id: messageId,
        },
      };
      await this.context.emit(event);
      return { code: 0 };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.context.log("warn", `飞书事件处理失败：${message}`);
      // 返回 0 避免飞书在 3 秒内无限重推；失败已进事件日志/状态
      return { code: 0, msg: message };
    }
  }

  /** 解密 + token 校验 + 取出事件体 */
  private normalizeEnvelope(raw: unknown): FeishuEventEnvelope | null {
    let payload = raw as FeishuEventEnvelope;
    if (payload === null || typeof payload !== "object") return null;
    if (typeof payload.encrypt === "string" && payload.encrypt !== "") {
      const encryptKey = this.context.resolveSecret(
        this.context.integration.credentials["encryptKey"] ?? "secret://FEISHU_ENCRYPT_KEY",
      );
      if (encryptKey === undefined || encryptKey === "") {
        throw new Error("收到加密事件但未配置 Encrypt Key");
      }
      const plain = decryptFeishuPayload(payload.encrypt, encryptKey);
      payload = JSON.parse(plain) as FeishuEventEnvelope;
    }
    const expectedToken = this.context.resolveSecret(
      this.context.integration.credentials["verificationToken"] ??
        "secret://FEISHU_VERIFICATION_TOKEN",
    );
    if (expectedToken !== undefined && expectedToken !== "") {
      if (payload.token !== undefined && payload.token !== expectedToken) {
        throw new Error("飞书事件 verification token 不匹配（疑似伪造投递）");
      }
    }
    return payload;
  }
}
