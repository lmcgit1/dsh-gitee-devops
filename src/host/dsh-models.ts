/**
 * DSH model adapter for Gitee DevOps.
 *
 * This bridges the Gitee DevOps MCP server to the Host's ctx.llm service. The
 * server only knows a small DshModelRuntime interface, so it keeps working in
 * standalone/tests without DSH; when mounted here it resolves the current DSH
 * default or an explicit provider/model/effort selection and streams chunks.
 */
import type { DshModelRuntime, DshLlmMessage } from "../server/llm.ts";

export interface DshReasoningEffortOption {
  id: string;
  name: string;
  description?: string;
}

export interface DshModelCatalogModel {
  provider: string;
  id: string;
  name: string;
  description?: string;
  inputModalities?: string[];
  contextWindow?: number;
  reasoningEfforts: DshReasoningEffortOption[];
  defaultReasoningEffort?: string;
  /** True when this route can be called without any model reasoning. */
  noReasoning?: boolean;
}

export interface DshModelCatalogProvider {
  id: string;
  name: string;
  models: DshModelCatalogModel[];
  error?: string;
}

export interface DshModelCatalog {
  available: boolean;
  error: string | null;
  default: {
    provider: string;
    model: string;
    name?: string;
    reasoningEffort?: string;
  } | null;
  providers: DshModelCatalogProvider[];
}

function service(ctx: any, key: string): any {
  try {
    return typeof ctx?.get === "function" ? ctx.get(key) : ctx?.[key];
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function failureMessage(failure: any): string {
  if (!failure || typeof failure !== "object") return "未知错误";
  const code = typeof failure.code === "string" ? failure.code : "";
  const message = typeof failure.message === "string" ? failure.message : "";
  if (code && message) return `${code}: ${message}`;
  return code || message || "未知错误";
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));
  timer.unref?.();
  const combined = signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  return {
    signal: combined,
    timedOut: () => timedOut,
    clear: () => clearTimeout(timer),
  };
}

export async function getDshModelCatalog(ctx: any): Promise<DshModelCatalog> {
  const llm = service(ctx, "llm");
  if (!llm) {
    return { available: false, error: "DSH LLM 服务当前不可用。", default: null, providers: [] };
  }

  let listedProviders: any[] = [];
  try {
    listedProviders = (await llm.listProviders()) ?? [];
  } catch (error) {
    return { available: false, error: `读取 DSH provider 失败：${errorMessage(error)}`, default: null, providers: [] };
  }

  const providers: DshModelCatalogProvider[] = [];
  for (const item of Array.isArray(listedProviders) ? listedProviders : []) {
    const id = textOf(item?.id);
    if (!id) continue;
    const name = textOf(item?.name) || id;
    try {
      const rawModels = (await llm.listModels(id)) ?? [];
      const models: DshModelCatalogModel[] = [];
      for (const raw of Array.isArray(rawModels) ? rawModels : []) {
        const modelId = textOf(raw?.id);
        if (!modelId) continue;
        let resolved: any;
        let resolvedOk = false;
        try {
          resolved = await llm.resolveModelInfo(id, modelId);
          resolvedOk = true;
        } catch {
          // The model stays selectable even if capability metadata is temporarily unavailable.
        }
        const efforts = Array.isArray(resolved?.reasoning?.efforts)
          ? resolved.reasoning.efforts
              .filter((effort: any) => effort && typeof effort.id === "string")
              .map((effort: any) => ({
                id: textOf(effort.id),
                name: textOf(effort.name) || textOf(effort.id),
                ...(typeof effort.description === "string" ? { description: effort.description } : {}),
              }))
          : [];
        const noReasoning = resolvedOk && noReasoningModeFromInfo(resolved) !== null;
        models.push({
          provider: id,
          id: modelId,
          name: textOf(raw?.name) || modelId,
          ...(typeof raw?.description === "string" ? { description: raw.description } : {}),
          ...(Array.isArray(raw?.inputModalities) ? { inputModalities: raw.inputModalities.map(textOf) } : {}),
          ...(typeof resolved?.context?.contextWindow === "number"
            ? { contextWindow: resolved.context.contextWindow }
            : {}),
          reasoningEfforts: efforts,
          noReasoning,
          ...(typeof resolved?.reasoning?.defaultEffort === "string"
            ? { defaultReasoningEffort: resolved.reasoning.defaultEffort }
            : {}),
        });
      }
      providers.push({ id, name, models });
    } catch (error) {
      providers.push({ id, name, models: [], error: errorMessage(error) });
    }
  }

  let defaultSelection: DshModelCatalog["default"] = null;
  try {
    const selection = service(ctx, "agentDefaultModel")?.currentSelection?.();
    if (selection?.provider && selection?.model) {
      const modelName = providers
        .flatMap((provider) => provider.models)
        .find((model) => model.provider === selection.provider && model.id === selection.model)?.name;
      defaultSelection = {
        provider: textOf(selection.provider),
        model: textOf(selection.model),
        ...(modelName ? { name: modelName } : {}),
        ...(selection.reasoningEffort !== undefined
          ? { reasoningEffort: textOf(selection.reasoningEffort) }
          : {}),
      };
    }
  } catch {
    // A missing default-model service does not invalidate the catalog.
  }

  const hasModels = providers.some((provider) => provider.models.length > 0);
  return {
    available: hasModels,
    error: hasModels ? null : "DSH 当前没有可用模型。请先在 DSH 设置中登录账号或配置模型提供商。",
    default: defaultSelection,
    providers,
  };
}

type NoReasoningMode = "off" | "omit" | null;

function noReasoningModeFromInfo(info: any): NoReasoningMode {
  const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [];
  // No declared reasoning capability: omit the control.
  if (!info?.reasoning || efforts.length === 0) return "omit";
  if (efforts.some((effort: any) => effort?.id === "off")) return "off";
  return null;
}

function pickReasoningEffort(info: any, preferred?: string): string | undefined {
  const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [];
  if (!info?.reasoning || efforts.length === 0) return undefined;
  if (efforts.some((effort: any) => effort?.id === "off")) return "off";
  const requested = preferred?.trim();
  if (requested && efforts.some((effort: any) => effort?.id === requested)) return requested;
  const first = efforts.find((effort: any) => typeof effort?.id === "string" && effort.id !== "off");
  return typeof first?.id === "string" ? first.id : undefined;
}

async function resolveDshTarget(
  ctx: any,
  llm: any,
  selection: { followDefault?: boolean; provider?: string; model?: string; reasoningEffort?: string } | undefined,
  signal?: AbortSignal,
): Promise<{ provider: string; model: string; reasoningEffort?: string }> {
  let requestedProvider = textOf(selection?.provider).trim();
  let requestedModel = textOf(selection?.model).trim();
  if (selection?.followDefault !== false) {
    const current = service(ctx, "agentDefaultModel")?.currentSelection?.();
    if (current?.provider && current?.model) {
      requestedProvider = textOf(current.provider);
      requestedModel = textOf(current.model);
    }
  }

  if (requestedProvider && requestedModel) {
    try {
      const info = await llm.resolveModelInfo(requestedProvider, requestedModel, signal);
      const reasoningEffort = pickReasoningEffort(info, selection?.reasoningEffort);
      return {
        provider: requestedProvider,
        model: requestedModel,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
    } catch {
      // Capability metadata can be temporarily unavailable. Keep the selected
      // route and let prepareCall use the provider's normal defaults.
      return { provider: requestedProvider, model: requestedModel };
    }
  }

  let providers: any[] = [];
  try {
    providers = (await llm.listProviders()) ?? [];
  } catch {
    providers = [];
  }
  const ordered = [
    ...providers.filter((provider) => textOf(provider?.id) === requestedProvider),
    ...providers.filter((provider) => textOf(provider?.id) !== requestedProvider),
  ];
  for (const provider of ordered) {
    const providerId = textOf(provider?.id);
    if (!providerId) continue;
    let models: any[] = [];
    try {
      models = (await llm.listModels(providerId)) ?? [];
    } catch {
      continue;
    }
    for (const item of Array.isArray(models) ? models : []) {
      const modelId = textOf(item?.id);
      if (!modelId) continue;
      try {
        const info = await llm.resolveModelInfo(providerId, modelId, signal);
        const reasoningEffort = pickReasoningEffort(info, selection?.reasoningEffort);
        return {
          provider: providerId,
          model: modelId,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
      } catch {
        continue;
      }
    }
  }
  throw new Error("DSH 当前没有可用模型。请先在 DSH 模型设置中配置模型提供商，或在 Gitee 设置中切换到自定义模型。");
}

/**
 * Create the per-plugin runtime handed to the Gitee DevOps MCP server.
 * Each call resolves its route against the live DSH services and credentials;
 * the plugin never reads or stores an API key for DSH-sourced calls.
 */
export function createDshModelRuntime(ctx: any): DshModelRuntime {
  return {
    async complete(selection, messages: DshLlmMessage[], options: any = {}) {
      const llm = service(ctx, "llm");
      if (!llm) throw new Error("DSH LLM 服务当前不可用。");

      const timeoutMs = Math.max(
        typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : 0,
        90_000,
      );
      // Reasoning tokens share the provider's output budget. Models without
      // "off" are called at their lowest available effort, so leave enough
      // output room for their reasoning plus the JSON result.
      const maxTokens = typeof options.maxTokens === "number" && options.maxTokens > 0
        ? Math.min(8192, Math.max(options.maxTokens * 12, 2048))
        : undefined;
      const deadline = withTimeout(options.signal, timeoutMs);
      try {
        deadline.signal.throwIfAborted();
        const target = await resolveDshTarget(ctx, llm, selection, deadline.signal);
        const call = await llm.prepareCall(
          {
            provider: target.provider,
            model: target.model,
            ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
            ...(maxTokens ? { maxTokens } : {}),
          },
          deadline.signal,
        );

        const system = messages
          .filter((message) => message.role === "system" && message.content.trim())
          .map((message) => message.content)
          .join("\n\n");
        const requestMessages = messages
          .filter((message) => message.role === "user")
          .map((message) => ({
            role: "user" as const,
            content: [{ type: "text" as const, text: message.content }],
          }));
        if (requestMessages.length === 0) throw new Error("Gitee DevOps 模型请求缺少用户消息。");

        let text = "";
        let reasoningChars = 0;
        let finish: any;
        for await (const chunk of call.stream({
          ...call.config,
          messages: requestMessages,
          ...(system ? { system } : {}),
          signal: deadline.signal,
          purpose: "gitee-devops",
        })) {
          if (chunk?.type === "text-delta" && typeof chunk.text === "string") {
            text += chunk.text;
          } else if (chunk?.type === "reasoning-delta" && typeof chunk.text === "string") {
            reasoningChars += chunk.text.length;
          } else if (chunk?.type === "block-end" && chunk.block?.type === "text" && typeof chunk.block.text === "string" && !text) {
            text += chunk.block.text;
          } else if (chunk?.type === "finish") {
            finish = chunk;
          }
        }

        if (deadline.timedOut()) {
          throw new Error(`DSH 模型请求超时（${Math.round(timeoutMs / 1000)}s）。`);
        }
        if (finish?.reason?.kind === "error" || finish?.reason?.kind === "aborted") {
          throw new Error(`DSH 模型调用失败：${failureMessage(finish.reason.failure)}`);
        }
        if (!text.trim()) {
          if (finish?.reason?.kind === "max-tokens") {
            throw new Error(`DSH 模型输出达到 token 上限，未返回正文${reasoningChars ? `（推理输出 ${reasoningChars} 字）` : ""}。请重试，或换用其他模型。`);
          }
          throw new Error(`DSH 模型未返回正文内容${reasoningChars ? `（仅返回了 ${reasoningChars} 字思考过程）` : ""}。`);
        }
        return text;
      } finally {
        deadline.clear();
      }
    },
  };
}
