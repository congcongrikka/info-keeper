/**
 * OpenAI 兼容协议的最小客户端。
 * 兼容 DeepSeek / Kimi(Moonshot) / 通义百炼 / OpenAI / 任何自建 vLLM 网关。
 *
 * 关键约束：本文件只在服务端被 import。API Key 从 process.env 读取，
 * Next.js 不会把非 NEXT_PUBLIC_ 前缀的变量打进浏览器 bundle。
 */

import dnsCallback from "node:dns";
import { Agent, fetch as undiciFetch } from "undici";

export type ChatRole = "system" | "user" | "assistant";

// Vercel 的函数没有 IPv6 出口，而阿里云 MaaS 端点的 DNS 同时返回 A 和 AAAA 记录，
// 且顺序每次解析都会变（verbatim 顺序）。强制优先 IPv4，省掉一次注定失败的尝试。
try {
  dnsCallback.setDefaultResultOrder("ipv4first");
} catch {
  /* 边缘环境忽略 */
}

/**
 * 调大模型专用的 HTTP 客户端。
 *
 * 起因：2026-11-10 起 Vercel（sin1 / hkg1 都有）→ 阿里云北京端点出现间歇性
 * `UND_ERR_CONNECT_TIMEOUT`。Node 内置 fetch（undici）的**连接超时固定为 10 秒**，
 * 45 秒总预算里只够试 2~3 次，而实测链路是「抖一下就恢复」——失败后几秒内
 * 往往就能连上。把 connect timeout 压到 4 秒，同样预算内能试到 8 次以上。
 *
 * 空闲连接保持较短，避免复用到已经半死的连接。
 */
const aiDispatcher = new Agent({
  connect: { timeout: 4000, family: 4 as unknown as number },
  keepAliveTimeout: 4000,
  keepAliveMaxTimeout: 8000,
  connectTimeout: 4000,
  headersTimeout: 120000,
  bodyTimeout: 120000,
});


export interface AiMessage {
  role: ChatRole;
  content: string;
}

export class AiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 500, code = "ai_error") {
    super(message);
    this.name = "AiError";
    this.status = status;
    this.code = code;
  }
}

interface AiConfig {
  baseUrl: string;
  /** 主端点连不上时改用的备用端点（同一个 key / 同一个 model） */
  fallbackBaseUrl: string | null;
  apiKey: string;
  model: string;
  temperature: number;
  timeoutMs: number;
}

const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
const DEFAULT_MODEL = "deepseek-chat";

/**
 * 阿里云百炼有两套入口指向同一批模型和同一把 key：
 * - 专属 Workspace 域名（`ws-xxxx.cn-beijing.maas.aliyuncs.com`）
 * - 公共 DashScope 域名（`dashscope.aliyuncs.com`）
 * 走的是不同的接入层链路，一条链路抖动时另一条往往还活着，
 * 所以检测到 Workspace 域名就自动挂上公共域名当兜底，不需要额外配置。
 */
const DASHSCOPE_PUBLIC_BASE = "https://dashscope.aliyuncs.com/compatible-mode/v1";

function fallbackBaseFor(baseUrl: string): string | null {
  const explicit = (process.env.AI_FALLBACK_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (explicit && explicit !== baseUrl) return explicit;
  try {
    const host = new URL(baseUrl).hostname;
    if (host.endsWith("maas.aliyuncs.com") && host !== new URL(DASHSCOPE_PUBLIC_BASE).hostname) {
      return DASHSCOPE_PUBLIC_BASE;
    }
  } catch {
    /* baseUrl 不合法时不做兜底 */
  }
  return null;
}

export function isAiEnabled(): boolean {
  if (process.env.AI_DISABLED === "true") return false;
  return Boolean((process.env.AI_API_KEY ?? "").trim());
}

export function getAiConfig(): AiConfig | null {
  if (!isAiEnabled()) return null;

  const rawBase = (process.env.AI_BASE_URL ?? DEFAULT_BASE_URL).trim();
  const timeout = Number.parseInt(process.env.AI_TIMEOUT_MS ?? "45000", 10);
  const temperature = Number.parseFloat(process.env.AI_TEMPERATURE ?? "0.4");
  const baseUrl = rawBase.replace(/\/+$/, "");

  return {
    baseUrl,
    fallbackBaseUrl: fallbackBaseFor(baseUrl),
    apiKey: (process.env.AI_API_KEY ?? "").trim(),
    model: (process.env.AI_MODEL ?? DEFAULT_MODEL).trim(),
    temperature: Number.isFinite(temperature) ? Math.min(Math.max(temperature, 0), 2) : 0.4,
    timeoutMs: Number.isFinite(timeout) ? Math.min(Math.max(timeout, 5000), 120000) : 45000,
  };
}

/**
 * 部分推理模型（Qwen3 系列）默认会先输出一大段思考过程，实测同一条请求
 * 关闭思考后从 3.4s 降到 0.9s。但「下周三」这类相对日期换算会算错，
 * 所以要按调用场景控制：抽取类关掉，分析/问答类保持开启。
 * AI_DISABLE_THINKING=true 可全局关掉（应急用）。
 */
function thinkingParams(explicit?: boolean): Record<string, unknown> {
  const globalOff = process.env.AI_DISABLE_THINKING === "true";
  const enabled = explicit ?? !globalOff;
  return enabled ? {} : { enable_thinking: false };
}

function endpoint(config: AiConfig, path: string) {
  return `${config.baseUrl}${path}`;
}

function authHeaders(config: AiConfig) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${config.apiKey}`,
  };
}

/** 上游错误体可能是 HTML / JSON / 纯文本，尽量抽出人能看懂的一句话 */
function describeUpstreamError(status: number, body: string): string {
  let detail = body.slice(0, 600);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") detail = parsed.error;
    else if (parsed.error?.message) detail = parsed.error.message;
    else if (parsed.message) detail = parsed.message;
  } catch {
    /* 保持原文 */
  }

  if (status === 401) return `大模型鉴权失败（401）：请检查 AI_API_KEY 是否正确、是否过期。${detail}`;
  if (status === 402) return `大模型账户余额不足（402）：${detail}`;
  if (status === 429) return `大模型请求过于频繁或额度用尽（429）：${detail}`;
  if (status === 404) return `大模型接口不存在（404）：请检查 AI_BASE_URL 是否需要以 /v1 结尾。${detail}`;
  return `大模型返回 ${status}：${detail}`;
}

/** 把非 AI 错误（网络层：DNS / 连接重置 / TLS）压成一句可读的原因 */
function describeUnknownError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
    const parts = [error.name, error.message, cause?.code ?? cause?.message ?? ""];
    return parts.filter(Boolean).join(" / ").slice(0, 300);
  }
  return String(error).slice(0, 300);
}

interface CompletionOptions {
  temperature?: number;
  maxTokens?: number;
  json?: boolean;
  signal?: AbortSignal;
  /** 覆盖默认超时；报告类长文本可以给更宽的时间 */
  timeoutMs?: number;
  /**
   * 是否让推理模型先输出思考过程。默认开。
   * 纯抽取/分类关掉可省 3~4 倍时间；涉及日期换算、优先级判断的调用要保持开启。
   */
  thinking?: boolean;
}

/**
 * 非流式补全。返回纯文本（JSON 模式下由调用方解析）。
 * 带一次自动重试：只对 429 / 5xx 这类瞬时错误重试，避免重复计费。
 */
export async function complete(
  messages: AiMessage[],
  options: CompletionOptions = {},
): Promise<{ text: string; model: string }> {
  const config = getAiConfig();
  if (!config) throw new AiError("尚未配置大模型 API Key", 503, "ai_not_configured");

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature: options.temperature ?? config.temperature,
    stream: false,
    ...thinkingParams(options.thinking),
  };
  if (options.maxTokens) body.max_tokens = options.maxTokens;
  if (options.json) body.response_format = { type: "json_object" };

  const timeoutMs = Math.min(options.timeoutMs ?? config.timeoutMs, 120000);
  // 总预算：所有尝试共享同一个截止时间，避免「重试把函数执行时间撑爆」。
  // 之前这里把 AbortSignal.timeout() 只创建一次给三次尝试共用，导致第 1 次
  // 连不上（Vercel → 阿里云偶发 UND_ERR_CONNECT_TIMEOUT，约 10.5s 失败）后，
  // 第 2、3 次是在一个快耗尽的信号上启动的，重试基本没用。
  const deadline = Date.now() + timeoutMs;
  // 主端点。链路抖动时（同 key 的公共域名往往还活着）会自动切到备用域名，
  // 一旦切过去就不再切回来——抖动期间来回切换只会把预算耗在重试上。
  let baseUrl = config.baseUrl;
  let switchedToFallback = !config.fallbackBaseUrl;
  // 留给「最后一次真实请求」的最短时间，避免把预算全耗在建连失败上。
  // 注意：这个值只该覆盖一次成功生成所需的时长（实测约 1.2~2.5s，
  // 思考链长的时候 8~10s），绝不能取预算的大头。之前写成 60% 预算（27000ms），
  // 结果是 4 轮 4s 建连失败后剩余 27s 就被判定为「不够用了」直接抛错——
  // 45 秒预算只用了 40%，剩下 25 秒白白扔掉，线上每次失败都停在 19.2~19.8s。
  const minGenerationMs = Math.min(10000, Math.floor(timeoutMs * 0.22));

  let lastError: unknown;
  let attempts = 0;
  let networkAttempts = 0;
  let usedFallback = false;

  // 尝试次数上限给得比较高，真正的刹车是下面那个「剩余预算不足 1.5s 就退出」。
  // 之前写死 4 次，实测在「连接抖动持续几十秒」的窗口里 19 秒就把 4 次耗光，
  // 剩下 26 秒预算白白浪费；而 4 秒连接超时下，45 秒其实够试 8~9 次。
  while (attempts < 12) {
    const remaining = deadline - Date.now();
    // 剩余时间不足 1.5s 就别再发了，直接失败，省得把 maxDuration 撑爆
    if (remaining < 1500) break;

    // 不做裸 TCP 预检：线上实测出现过「裸 TCP 探测连续失败、同一时刻 fetch
    // 却能正常 200」的情况（出口策略/代理行为不一致），预检会把好请求挡掉。
    // 直接发真实请求，靠「每次尝试独立的 AbortSignal + 总截止时间」控制预算。

    attempts += 1;
    const timeout = AbortSignal.timeout(remaining);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    try {
      const response = await undiciFetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: authHeaders(config),
        body: JSON.stringify(body),
        signal,
        cache: "no-store",
        // 连接层故障（CONNECT_TIMEOUT）时不要复用可能已经半死的连接
        keepalive: false,
        dispatcher: aiDispatcher,
      } as Parameters<typeof undiciFetch>[1]);

      if (!response.ok) {
        const text = await response.text();
        // 部分厂商不支持 response_format，降级再试一次（不算重试次数）
        if (options.json && response.status === 400 && /response_format|json_object/i.test(text)) {
          delete body.response_format;
          throw new AiError(describeUpstreamError(response.status, text), response.status, "retry_without_json_mode");
        }
        if (response.status === 429 || response.status >= 500) {
          lastError = new AiError(describeUpstreamError(response.status, text), response.status, "upstream");
          if (attempts < 12) {
            await new Promise((r) => setTimeout(r, 500 * Math.min(attempts, 3)));
            continue;
          }
        }
        throw new AiError(describeUpstreamError(response.status, text), response.status, "upstream");
      }

      const payload = (await response.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = payload.choices?.[0]?.message?.content ?? "";
      if (!text.trim()) throw new AiError("大模型返回了空内容", 502, "empty_completion");
      return { text, model: payload.model ?? config.model };
    } catch (error) {
      if (error instanceof AiError && error.code === "retry_without_json_mode") {
        try {
          return await complete(messages, { ...options, json: false, signal: options.signal });
        } catch (fallbackError) {
          throw fallbackError instanceof AiError
            ? fallbackError
            : new AiError(`大模型调用失败：${describeUnknownError(fallbackError)}`, 502, "upstream");
        }
      }
      if (error instanceof AiError) {
        lastError = error;
        // 5xx / 429 在下面统一重试；4xx 直接抛出，不浪费配额
        if (attempts < 12 && (error.status === 429 || error.status >= 500)) {
          await new Promise((r) => setTimeout(r, 500 * Math.min(attempts, 3)));
          continue;
        }
        throw error;
      }
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        // 区分「这次尝试的剩余预算用完了」和「用户主动取消」
        if (options.signal?.aborted) throw new AiError("大模型响应超时，请稍后重试", 504, "timeout");
        lastError = new AiError("大模型响应超时，请稍后重试", 504, "timeout");
        if (attempts < 12 && deadline - Date.now() > 2000) {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        throw lastError;
      }
      // 网络层异常（DNS / 连接超时 / 连接重置 / TLS）：这是 Vercel → 阿里云最常见的
      // 偶发故障，值得多试几次——实测同机房同一秒内，一次失败紧接着一次成功很正常。
      lastError = error;
      networkAttempts += 1;
      if (deadline - Date.now() > minGenerationMs) {
        // 连不上且还没换过域名：立刻切备用域名，别在同一条死链路上耗预算
        if (!switchedToFallback && config.fallbackBaseUrl) {
          baseUrl = config.fallbackBaseUrl;
          switchedToFallback = true;
          usedFallback = true;
          continue;
        }
        if (attempts < 12) {
          await new Promise((r) => setTimeout(r, Math.min(250 * networkAttempts, 800)));
          continue;
        }
      }
      throw new AiError(
        `大模型调用失败：${describeUnknownError(error)}${usedFallback ? "（已尝试备用端点）" : ""}`,
        502,
        "upstream",
      );
    }
  }

  if (lastError instanceof AiError) throw lastError;
  throw new AiError(
    `大模型调用失败：${describeUnknownError(lastError)}（已经过 ${attempts} 次请求${usedFallback ? "、备用端点" : ""}）`,
    502,
    "upstream",
  );
}

/** 从可能带 ```json 包裹的文本里抠出 JSON 对象 */
export function extractJson<T>(raw: string): T {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/, "")
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }
    throw new AiError("大模型返回的不是合法 JSON", 502, "invalid_json");
  }
}

/**
 * 流式补全：直接把上游 SSE 字节流转发出去（route handler 里再用 TransformStream 注入来源信息）。
 * 返回前会先确认 HTTP 状态，避免把错误当数据流写进响应。
 */
export async function openStream(
  messages: AiMessage[],
  options: { signal?: AbortSignal; maxTokens?: number; temperature?: number; thinking?: boolean } = {},
): Promise<ReadableStream<Uint8Array>> {
  const config = getAiConfig();
  if (!config) throw new AiError("尚未配置大模型 API Key", 503, "ai_not_configured");

  // 流式没有「总时长」概念，给宽一点；真正的中断由客户端 signal 触发
  const timeout = AbortSignal.timeout(Math.max(config.timeoutMs, 120000));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const response = await undiciFetch(endpoint(config, "/chat/completions"), {
    method: "POST",
    headers: authHeaders(config),
    body: JSON.stringify({
      model: config.model,
      messages,
      temperature: options.temperature ?? config.temperature,
      max_tokens: options.maxTokens ?? 1600,
      stream: true,
      stream_options: { include_usage: false },
      ...thinkingParams(options.thinking),
    }),
    signal,
    cache: "no-store",
    dispatcher: aiDispatcher,
  } as Parameters<typeof undiciFetch>[1]);

  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => "");
    throw new AiError(describeUpstreamError(response.status, text), response.status, "upstream");
  }

  // undici 的 ReadableStream 与 DOM 的类型定义存在结构差异，运行时是同一个东西
  return response.body as unknown as ReadableStream<Uint8Array>;
}
