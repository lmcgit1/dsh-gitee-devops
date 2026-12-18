import type { AiModelSettings, TaskDraftCandidate, WorklogMode } from './store.js';

export type AiModelConfig = Pick<AiModelSettings, 'baseUrl' | 'apiKey' | 'model'> &
  Partial<Pick<AiModelSettings, 'source' | 'dshModel'>>;

export interface DshLlmMessage {
  role: 'system' | 'user';
  content: string;
}

export interface DshModelRuntimeOptions {
  maxTokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Host-provided bridge to DeepSeek Harness's own model service. The server
 * never imports the DSH LLM runtime directly so the original MCP server can
 * still run standalone (for tests, stdio, or another host).
 */
export interface DshModelRuntime {
  complete(
    selection: { followDefault: boolean; provider: string; model: string; reasoningEffort?: string },
    messages: DshLlmMessage[],
    options?: DshModelRuntimeOptions,
  ): Promise<string>;
}

export interface LlmStoryOption {
  key: string;
  name: string;
  status: string;
}

export interface LlmStoryHint {
  date: string;
  storyKey: string;
  storyName: string;
  score: number;
  commitTitles: string[];
}

export interface LlmRepoActivity {
  repoRoot: string;
  branch?: string;
  todayCommits: string[];
  todayCommitStats?: string;
}

export interface DirectLlmDraftResult {
  sourceSummary: string;
  candidates: TaskDraftCandidate[];
}

export interface PrDraftResult {
  commitMessage: string;
  title: string;
  body: string;
  usedLlm: boolean;
}

export interface PrDraftPromptInput {
  branch: string;
  targetBranch: string;
  repoFullPath?: string;
  statusLines: string[];
  aheadCommits: string[];
  diffStat?: string;
  diffExcerpt?: string;
  linkedTaskKey?: string;
  linkedTaskTitle?: string;
  commitOnly?: boolean;
}

/** Resolves an OpenAI-compatible chat completions endpoint URL from a Base URL or full endpoint URL. */
export function resolveChatCompletionsUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return 'https://api.deepseek.com/v1/chat/completions';
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (withScheme.endsWith('/chat/completions')) {
    return withScheme;
  }
  if (/\/(v\d+|openai)$/i.test(withScheme)) {
    return `${withScheme}/chat/completions`;
  }
  return `${withScheme}/v1/chat/completions`;
}

/** Extracts JSON object payload from model text output (handling optional markdown code fences). */
export function extractJsonObjectFromText(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('模型未返回有效 JSON 对象');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
}

function listWeekdaysInRange(startDate: string, endDate: string): string[] {
  if (startDate === endDate) return [startDate];
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return [startDate];
  const days: string[] = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    const weekday = cursor.getUTCDay();
    if (weekday >= 1 && weekday <= 5) days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days.length > 0 ? days : [startDate];
}

/** Validates and normalizes direct LLM candidate output against real sprint Stories and date rules. */
export function normalizeLlmDraftResponse(
  rawText: string,
  options: {
    mode: WorklogMode;
    date: string;
    weekStart: string;
    effectiveEnd: string;
    elapsedWorkdays: number;
    defaultSourceSummary: string;
    stories: LlmStoryOption[];
    storyHints?: LlmStoryHint[];
  },
): DirectLlmDraftResult {
  const parsed = extractJsonObjectFromText(rawText);
  const rawList = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  if (rawList.length === 0) {
    throw new Error('模型返回的 candidates 为空');
  }

  const storyByKey = new Map<string, LlmStoryOption>();
  for (const s of options.stories) {
    storyByKey.set(s.key.toLowerCase(), s);
  }

  const maxItems = options.mode === 'weekly' ? 5 : 3;
  const candidates: TaskDraftCandidate[] = [];

  for (const item of rawList.slice(0, Math.max(maxItems * 2, 10))) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (!title) continue;

    const rawKey = typeof obj.parentKey === 'string' ? obj.parentKey.trim() : '';
    const matchedStory = rawKey ? storyByKey.get(rawKey.toLowerCase()) : undefined;
    const startRaw = typeof obj.startDate === 'string' ? obj.startDate.trim() : '';
    const endRaw = typeof obj.endDate === 'string' ? obj.endDate.trim() : '';
    const validDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);

    const startDate = validDate(startRaw)
      ? startRaw
      : options.mode === 'weekly'
        ? options.weekStart
        : options.date;
    let endDate = validDate(endRaw)
      ? endRaw
      : options.mode === 'weekly'
        ? options.effectiveEnd
        : options.date;

    if (options.mode === 'weekly' && endDate > options.effectiveEnd) {
      endDate = options.effectiveEnd;
    }
    if (endDate < startDate) {
      endDate = startDate;
    }

    const rawDays = typeof obj.workloadDays === 'number' ? obj.workloadDays : Number(obj.workloadDays);
    const workloadDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : 1;

    const baseCandidate: TaskDraftCandidate = {
      ...(matchedStory ? { parentKey: matchedStory.key, parentTitle: matchedStory.name } : {}),
      title: title.slice(0, 80),
      reason: typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 200) : undefined,
    };
    if (options.mode === 'weekly') {
      // A weekly Task must cover exactly one day. The prompt asks the model
      // for one card per (day, matched Story); split any multi-day card
      // defensively so a Story never collapses several days into one Task.
      const days = listWeekdaysInRange(startDate, endDate);
      const share = workloadDays / days.length;
      for (const day of days) {
        candidates.push({ ...baseCandidate, startDate: day, endDate: day, workloadDays: share });
      }
      continue;
    }
    candidates.push({ ...baseCandidate, startDate, endDate, workloadDays });
  }

  if (options.mode === 'weekly' && options.storyHints?.length) {
    const seen = new Set(
      candidates
        .filter((candidate) => candidate.parentKey)
        .map((candidate) => `${candidate.startDate}|${candidate.parentKey}`),
    );
    const missing = options.storyHints
      .filter(
        (hint) =>
          hint.date >= options.weekStart &&
          hint.date <= options.effectiveEnd &&
          Boolean(hint.storyKey) &&
          !seen.has(`${hint.date}|${hint.storyKey}`),
      )
      .sort((a, b) => b.score - a.score || a.date.localeCompare(b.date));
    for (const hint of missing) {
      const title = (
        hint.commitTitles.find((value) => value.trim()) ||
        hint.storyName ||
        hint.storyKey
      ).trim().slice(0, 80);
      if (!title) continue;
      candidates.push({
        parentKey: hint.storyKey,
        parentTitle: hint.storyName,
        title,
        startDate: hint.date,
        endDate: hint.date,
        workloadDays: 1,
        reason: `按提交关键词匹配 Story：${hint.storyName}`,
      });
    }
  }

  if (options.mode === 'weekly') {
    candidates.sort((a, b) => a.startDate.localeCompare(b.startDate));
    candidates.splice(maxItems);
    // One calendar day equals one person-day, split across the Tasks that
    // matched different Stories on that day. This keeps a multi-Story day
    // from inflating the weekly total while still exposing every Story.
    const byDate = new Map<string, TaskDraftCandidate[]>();
    for (const candidate of candidates) {
      const group = byDate.get(candidate.startDate) ?? [];
      group.push(candidate);
      byDate.set(candidate.startDate, group);
    }
    for (const group of byDate.values()) {
      const total = group.reduce((sum, candidate) => sum + candidate.workloadDays, 0);
      if (total <= 0) continue;
      for (const candidate of group) {
        candidate.workloadDays = Math.round((candidate.workloadDays / total) * 100) / 100;
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error('模型未能生成包含有效 title 的草稿条目');
  }

  const sourceSummary =
    typeof parsed.sourceSummary === 'string' && parsed.sourceSummary.trim()
      ? parsed.sourceSummary.trim()
      : options.defaultSourceSummary;

  return { sourceSummary, candidates };
}

async function postChatCompletion(
  config: AiModelConfig,
  messages: Array<{ role: 'system' | 'user'; content: string }>,
  options: { maxTokens?: number; jsonMode?: boolean; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new Error('尚未配置模型 API Key，请先在「设置 → AI 自动总结与模型配置」填写。');
  }
  const url = resolveChatCompletionsUrl(config.baseUrl);
  const model = config.model.trim() || 'deepseek-chat';
  const fetchFn = options.fetchImpl ?? fetch;

  const callOnce = async (opts: { useJsonFormat: boolean; disableThinking: boolean }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000);
    try {
      const body: Record<string, unknown> = {
        model,
        temperature: 0.2,
        messages,
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
        ...(opts.disableThinking ? { thinking: { type: 'disabled' } } : {}),
        ...(opts.useJsonFormat ? { response_format: { type: 'json_object' } } : {}),
      };
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (netErr) {
        const e = netErr as Error & { cause?: { code?: string; message?: string } };
        const causeMsg = e.cause?.code || e.cause?.message;
        throw new Error(causeMsg ? `${e.message} (${causeMsg})` : e.message);
      }
      const text = await res.text();
      if (!res.ok) {
        const snippet = text.slice(0, 240).replace(/\s+/g, ' ');
        throw new Error(`HTTP ${res.status}: ${snippet || res.statusText}`);
      }
      const data = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      };
      const msg = data.choices?.[0]?.message;
      const content = msg?.content?.trim();
      if (!content) {
        if (msg?.reasoning_content?.trim()) {
          throw new Error('模型仅输出了思考过程而未返回正文，请增大 max_tokens 或切换非推理模型');
        }
        throw new Error('模型返回内容为空');
      }
      return content;
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    return await callOnce({ useJsonFormat: Boolean(options.jsonMode), disableThinking: true });
  } catch (err) {
    const msg = (err as Error).message;
    if (/HTTP (400|422)/i.test(msg)) {
      const retryWithoutThinking = /thinking/i.test(msg);
      const retryWithoutJson = Boolean(options.jsonMode) && (/response_format|json_object/i.test(msg) || !retryWithoutThinking);
      try {
        return await callOnce({
          useJsonFormat: retryWithoutJson ? false : Boolean(options.jsonMode),
          disableThinking: !retryWithoutThinking && !/HTTP (400|422)/i.test(msg),
        });
      } catch (err2) {
        if (options.jsonMode && /HTTP (400|422)/i.test((err2 as Error).message)) {
          return await callOnce({ useJsonFormat: false, disableThinking: false });
        }
        throw err2;
      }
    }
    throw err;
  }
}

async function generateModelText(
  config: AiModelConfig,
  messages: DshLlmMessage[],
  options: { maxTokens?: number; jsonMode?: boolean; timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch },
  dshModel?: DshModelRuntime,
): Promise<string> {
  if (config.source === 'dsh') {
    if (!dshModel) {
      throw new Error('DSH 模型服务当前不可用，请在 DeepSeek Harness 中启用 LLM 服务后重试。');
    }
    return dshModel.complete(
      config.dshModel ?? { followDefault: true, provider: '', model: '', reasoningEffort: '' },
      messages,
      {
        maxTokens: options.maxTokens,
        jsonMode: options.jsonMode,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      },
    );
  }
  return postChatCompletion(config, messages, options);
}

/** Sends one fast direct ChatCompletions call to summarize Git commits and select matching Stories. */
export async function summarizeCommitsWithDirectLlm(
  params: {
    config: AiModelConfig;
    dshModel?: DshModelRuntime;
    mode: WorklogMode;
    date: string;
    weekStart: string;
    effectiveEnd: string;
    elapsedWorkdays: number;
    defaultSourceSummary: string;
    stories: LlmStoryOption[];
    storyHints?: LlmStoryHint[];
    localRepos: LlmRepoActivity[];
    fetchImpl?: typeof fetch;
  },
): Promise<DirectLlmDraftResult> {
  const repoBlocks = params.localRepos
    .filter((r) => r.todayCommits.length > 0)
    .map((r) => {
      const statLines = (r.todayCommitStats || '').split('\n').slice(0, 40).join('\n');
      return [
        `仓库: ${r.repoRoot} (分支: ${r.branch || '-'})`,
        `提交:\n${r.todayCommits.map((c) => `- ${c}`).join('\n')}`,
        statLines ? `改动统计:\n${statLines}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n')
    .slice(0, 4000);

  const storyList = params.stories.length
    ? params.stories.map((s) => `- ${s.key}: ${s.name} [${s.status}]`).join('\n')
    : '（当前无可选 Story，parentKey 留空）';
  const storyHintLines = (params.storyHints ?? [])
    .filter((hint) => hint.date >= params.weekStart && hint.date <= params.effectiveEnd)
    .map((hint) => `- ${hint.date}: ${hint.storyKey} ${hint.storyName}`);
  const storyHintBlock = storyHintLines.length
    ? [
        '',
        '## 高置信 Story 预匹配（按提交关键词匹配，请确保输出中保留这些日期与 Story）',
        ...storyHintLines,
      ]
    : [];

  const ruleText =
    params.mode === 'weekly'
      ? `模式: weekly（本周 ${params.weekStart} ~ ${params.effectiveEnd}，已过 ${params.elapsedWorkdays} 个工作日）。
拆分规则（必须遵守）：
1. 必须先逐条检查所有 Git 提交，再按「提交日期 + Story」归类；一个 Task 只能覆盖一天：startDate 与 endDate 都必须等于该提交日期，禁止跨天 Task。
2. 同一个 Story 跨多天时必须每天各生成 1 条；同一天同一个 Story 的多条提交合并为 1 条；同一天匹配多个不同 Story 时，每个 Story 各生成 1 条，禁止只保留一个 Story 或把所有提交都归到同一个 Story。
3. 只有 Story 名称中的具体业务词在当天提交里确实出现或存在明确语义对应时才能填 parentKey；忽略「优化、修复、重构、更新、升级、新增、展示、接入、服务端、首屏、取数」等通用词，不要为了凑不同 Story 而硬配不相关的 Story；没有明确匹配时 parentKey 留空。title 和 reason 要说明该 Task 对应的提交依据。
4. 同一天所有 Task 的 workloadDays 合计为 1（多个 Story 可按提交占比填写，如 0.5 + 0.5）；同一天只有一个 Story 时填 1。不要按 commit 数量拆多张。
5. 优先保留能匹配到真实 Story 的 Task；只输出有 Git 提交的日期，最多输出 5 条，不要为没有提交的日期虚构 Task，严禁虚构 ${params.effectiveEnd} 之后的未来日期。`
      : `模式: daily（今日 ${params.date}）。请按核心工作产出输出 1~3 个候选条目（按重要性降序），每条 workloadDays 为 1，startDate 与 endDate 均为 ${params.date}。`;

  const userPrompt = [
    ruleText,
    '',
    '## Git 提交与文件改动',
    repoBlocks,
    '',
    '## 当前迭代可选 Story',
    storyList,
    ...storyHintBlock,
    '',
    '请严格输出一个 JSON 对象，不要包含额外解释：',
    '{"sourceSummary":"简短摘要","candidates":[{"parentKey":"Story Key 或空串","title":"精简研发 Task 标题(<=40字)","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","workloadDays":1,"reason":"一句话匹配依据"}]}',
  ].join('\n');

  const content = await generateModelText(
    params.config,
    [
      {
        role: 'system',
        content: '你是严谨的研发工时助手。根据 Git 提交与文件统计，精准归纳 Task 标题并匹配迭代 Story；只保留有明确业务语义对应的 Story，不能为了覆盖不同 Story 而硬配；只返回合法 JSON。',
      },
      { role: 'user', content: userPrompt },
    ],
    { jsonMode: true, maxTokens: 700, timeoutMs: 25_000, fetchImpl: params.fetchImpl },
    params.dshModel,
  );

  return normalizeLlmDraftResponse(content, {
    mode: params.mode,
    date: params.date,
    weekStart: params.weekStart,
    effectiveEnd: params.effectiveEnd,
    elapsedWorkdays: params.elapsedWorkdays,
    defaultSourceSummary: params.defaultSourceSummary,
    stories: params.stories,
    storyHints: params.storyHints,
  });
}

function appendLinkedTaskToBody(body: string, linkedTaskKey?: string, linkedTaskTitle?: string): string {
  const key = linkedTaskKey?.trim();
  const base = body.trim();
  if (!key) return base;
  if (base.toLowerCase().includes(key.toLowerCase())) return base;
  const suffix = `关联任务：#${key}${linkedTaskTitle?.trim() ? ` (${linkedTaskTitle.trim()})` : ''}`;
  return base ? `${base}\n\n${suffix}` : suffix;
}

const CONVENTIONAL_COMMIT_RE = /^(feat|fix|style|chore|test|build|conf|refactor|perf|revert|docs)(\([^)]+\))?:\s+.+/i;
const HAS_CJK_RE = /[\u4e00-\u9fa5]/;

function normalizeCommitMessage(raw: string, fallbackText: string): string {
  const defaultZh = 'chore: 更新工作区改动';
  const safeFallback = HAS_CJK_RE.test(fallbackText) ? fallbackText : defaultZh;
  const firstLine = (raw || safeFallback)
    .split(/\r?\n/)[0]
    .trim();
  const formatted = CONVENTIONAL_COMMIT_RE.test(firstLine)
    ? firstLine
    : `feat: ${firstLine.replace(/^[a-z]+:\s*/i, '')}`;
  const subject = formatted.replace(/^[a-z]+(?:\([^)]+\))?:\s*/i, '');
  const chosen = HAS_CJK_RE.test(subject)
    ? formatted
    : (CONVENTIONAL_COMMIT_RE.test(safeFallback) ? safeFallback : `feat: ${safeFallback}`);
  return chosen.slice(0, 72).trim();
}

/** Builds a clean deterministic PR draft from branch commits and status when no direct LLM key is configured. */
export function buildFallbackPrDraft(input: PrDraftPromptInput): PrDraftResult {
  const dirtyFiles = input.statusLines
    .map((line) => line.replace(/^\s*\S+\s+/, '').trim())
    .filter(Boolean);
  const firstCommit = input.aheadCommits[0]?.replace(/^[0-9a-f]{6,12}\s+/i, '').trim();
  const dirtyZhSummary = dirtyFiles.length === 1
    ? `chore: 更新 ${dirtyFiles[0].split('/').pop()}`
    : dirtyFiles.length > 1
      ? `feat: 更新工作区 ${dirtyFiles.length} 个文件`
      : '';
  const inferredTitle =
    (firstCommit && HAS_CJK_RE.test(firstCommit) ? firstCommit : '') ||
    dirtyZhSummary ||
    firstCommit ||
    `merge: ${input.branch} -> ${input.targetBranch}`;

  const commitMessage =
    input.statusLines.length > 0
      ? normalizeCommitMessage(
          firstCommit && HAS_CJK_RE.test(firstCommit) ? firstCommit : dirtyZhSummary,
          dirtyZhSummary || 'chore: 更新工作区改动',
        )
      : '';

  if (input.commitOnly) {
    return {
      commitMessage,
      title: '',
      body: '',
      usedLlm: false,
    };
  }

  const sections: string[] = [];
  if (input.aheadCommits.length > 0) {
    sections.push(`## 提交记录\n${input.aheadCommits.slice(0, 12).map((c) => `- ${c}`).join('\n')}`);
  }
  if (dirtyFiles.length > 0) {
    sections.push(`## 工作区改动\n${dirtyFiles.slice(0, 15).map((f) => `- \`${f}\``).join('\n')}`);
  }
  if (input.diffStat?.trim()) {
    sections.push(`## 变更统计\n\`\`\`\n${input.diffStat.trim().slice(0, 1200)}\n\`\`\``);
  }
  const body = appendLinkedTaskToBody(
    sections.join('\n\n') || `合并分支 \`${input.branch}\` 到 \`${input.targetBranch}\`。`,
    input.linkedTaskKey,
    input.linkedTaskTitle,
  );

  return {
    commitMessage,
    title: inferredTitle.slice(0, 100),
    body,
    usedLlm: false,
  };
}

/** Normalizes direct LLM PR draft JSON and fills safe defaults when fields are omitted. */
export function normalizePrDraftResponse(rawText: string, input: PrDraftPromptInput): PrDraftResult {
  const fallback = buildFallbackPrDraft(input);
  const parsed = extractJsonObjectFromText(rawText);
  const title = typeof parsed.title === 'string' && parsed.title.trim()
    ? parsed.title.trim().slice(0, 100)
    : fallback.title;
  const commitMessage =
    input.statusLines.length > 0
      ? typeof parsed.commitMessage === 'string' && parsed.commitMessage.trim()
        ? normalizeCommitMessage(parsed.commitMessage, fallback.commitMessage || title)
        : fallback.commitMessage || normalizeCommitMessage(title, 'chore: 更新工作区改动')
      : '';
  if (input.commitOnly) {
    return {
      commitMessage,
      title: '',
      body: '',
      usedLlm: true,
    };
  }
  const rawBody = typeof parsed.body === 'string' && parsed.body.trim() ? parsed.body.trim() : fallback.body;
  const body = appendLinkedTaskToBody(rawBody, input.linkedTaskKey, input.linkedTaskTitle);
  return {
    commitMessage,
    title,
    body,
    usedLlm: true,
  };
}

/** Calls the user's configured direct OpenAI-compatible model once (with thinking disabled) to draft Commit & PR content. */
export async function generatePrDraftWithDirectLlm(
  params: PrDraftPromptInput & {
    config: AiModelConfig;
    dshModel?: DshModelRuntime;
    fetchImpl?: typeof fetch;
  },
): Promise<PrDraftResult> {
  const statusBlock = params.statusLines.length
    ? params.statusLines.slice(0, 40).join('\n')
    : '（工作区干净，无未提交文件）';
  const commitBlock = params.aheadCommits.length
    ? params.aheadCommits.slice(0, 20).join('\n')
    : '（暂无独立提交，改动均在工作区中）';
  const statBlock = params.diffStat?.trim() || '（无 diff stat）';
  const excerptBlock = params.diffExcerpt?.trim().slice(0, 3500) || '';
  const taskLine = params.linkedTaskKey
    ? `关联任务: ${params.linkedTaskKey}${params.linkedTaskTitle ? ` - ${params.linkedTaskTitle}` : ''}`
    : '';

  const schemaInstruction = params.commitOnly
    ? '{"commitMessage":"符合 commitlint 规范的一句话提交信息：type 仅限 feat/fix/style/chore/test/build/conf/refactor/perf/revert/docs，冒号后加空格，描述正文必须使用简体中文（禁止英文句子），总长度严格 <= 72 字符，例如 feat: 更新安全审计校验逻辑"}'
    : '{"commitMessage":"符合 commitlint 规范的一句话提交信息：type 仅限 feat/fix/style/chore/test/build/conf/refactor/perf/revert/docs，冒号后加空格，描述正文必须使用简体中文（禁止英文句子），总长度 <= 72 字符(仅工作区有未提交改动时需要)","title":"精炼清晰的中文 PR 标题(<=60字)","body":"简洁清晰的 Markdown 中文 PR 描述，包含 ## 变更内容 与 ## 测试/影响说明 两节"}';

  const userPrompt = [
    `仓库: ${params.repoFullPath || 'origin'}`,
    params.commitOnly ? `当前分支: ${params.branch}（同分支提交模式）` : `源分支: ${params.branch} -> 目标分支: ${params.targetBranch}`,
    taskLine,
    '',
    '## 未提交改动 (git status --short)',
    statusBlock,
    params.commitOnly ? '' : '\n## 分支待合入提交 (git log)\n' + commitBlock,
    '',
    '## Diff 统计',
    statBlock,
    excerptBlock ? `\n## Diff 摘要片段\n${excerptBlock}` : '',
    '',
    '请严格输出一个 JSON 对象，不要包含额外解释：',
    schemaInstruction,
  ]
    .filter(Boolean)
    .join('\n');

  const content = await generateModelText(
    params.config,
    [
      {
        role: 'system',
        content: params.commitOnly
          ? '你是资深研发助手。根据 Git 工作区改动生成严格符合 Conventional Commits（header <= 72 字符）的中文 Commit Message，type 后的描述必须使用简体中文（禁止纯英文），只返回合法 JSON。'
          : '你是资深研发助手。根据 Git 改动与提交记录生成高质量中文 Commit Message、中文 PR 标题和中文 PR 描述，commitMessage 描述正文必须使用简体中文且总长 <= 72 字符，只返回合法 JSON。',
      },
      { role: 'user', content: userPrompt },
    ],
    { jsonMode: true, maxTokens: params.commitOnly ? 260 : 900, timeoutMs: 25_000, fetchImpl: params.fetchImpl },
    params.dshModel,
  );

  return normalizePrDraftResponse(content, params);
}

/** Verifies connectivity to the configured direct OpenAI-compatible model endpoint. */
export async function testDirectLlmConnection(
  config: AiModelConfig,
  fetchImpl?: typeof fetch,
  dshModel?: DshModelRuntime,
): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }> {
  const start = Date.now();
  try {
    const reply = await generateModelText(
      config,
      [{ role: 'user', content: 'Reply with "ok".' }],
      { maxTokens: 64, jsonMode: false, timeoutMs: 15_000, fetchImpl },
      dshModel,
    );
    return { ok: true, latencyMs: Date.now() - start, reply };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - start, error: (err as Error).message };
  }
}
