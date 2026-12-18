import { normalizeFolderPaths, type CliRunner, type GitWorkspaceInfo } from './cli.ts';
import {
  buildFallbackPrDraft,
  generatePrDraftWithDirectLlm,
  summarizeCommitsWithDirectLlm,
  type DshModelRuntime,
  type LlmStoryHint,
  type PrDraftResult,
} from './llm.ts';
import {
  redactPreferencesSecrets,
  type AiModelSettings,
  type DevOpsPreferences,
  type PreferencesStore,
  type SpaceMapping,
  type TaskDraftCandidate,
  type TaskDraftState,
  type WeeklyCreationRecord,
  type WorklogMode,
} from './store.ts';

export interface AuthStatus {
  loggedIn: boolean;
  profile?: string;
  host?: string;
  tenantId?: string;
  tenantName?: string;
  rawError?: string;
}

export interface AlignedSpace {
  name: string;
  uuid: string;
  workspaceKey: string;
  collect: boolean;
}

export interface SprintInfo {
  sprintId: string;
  name: string;
  status: string;
  startDate?: string;
  endDate?: string;
}

export interface PipelineSummary {
  id: string;
  name: string;
  lastBuild?: {
    buildId?: string;
    buildNumber?: string;
    status?: string;
    startTime?: number;
    endTime?: number;
  };
}

export interface PipelineRunSummary {
  buildId: string;
  buildNumber: string;
  status: string;
  startTime?: number | string;
  endTime?: number | string;
  durationMs?: number;
  triggerUser?: string;
  triggerMode?: string;
  imageUrl?: string;
  imageUrls: string[];
}

/** Picks the sprint covering `now` by [startDate, endDate], falling back to active or nearest notStarted. */
export function findCurrentSprint(sprints: SprintInfo[], now: Date = new Date()): SprintInfo | undefined {
  if (!sprints.length) return undefined;
  const nowMs = now.getTime();
  const inRange = sprints.filter((s) => {
    if (!s.startDate || !s.endDate) return false;
    const startMs = Date.parse(s.startDate);
    const endMs = Date.parse(s.endDate);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) return false;
    return startMs <= nowMs && nowMs <= endMs;
  });
  if (inRange.length > 0) {
    return (
      inRange.find((s) => s.status === 'active') ??
      [...inRange].sort((a, b) => Date.parse(b.startDate!) - Date.parse(a.startDate!))[0]
    );
  }
  const active = sprints.find((s) => s.status === 'active');
  if (active) return active;
  const notStarted = sprints
    .filter((s) => s.status === 'notStarted')
    .sort((a, b) => {
      const aMs = a.startDate ? Date.parse(a.startDate) : Number.MAX_SAFE_INTEGER;
      const bMs = b.startDate ? Date.parse(b.startDate) : Number.MAX_SAFE_INTEGER;
      return aMs - bMs;
    });
  return notStarted[0] ?? sprints[0];
}

export function extractList<T = Record<string, unknown>>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) return val as T[];
  }
  if (obj.data && typeof obj.data === 'object') {
    return extractList<T>(obj.data, keys);
  }
  return [];
}

/** Expands inclusive [startDate, endDate] YYYY-MM-DD strings into date list, optionally skipping Sat/Sun. */
export function expandDateRange(
  startDate: string,
  endDate: string,
  skipWeekend: boolean,
): string[] {
  const startMatch = startDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const endMatch = endDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!startMatch || !endMatch) {
    throw new Error('Dates must use YYYY-MM-DD format.');
  }

  const start = new Date(Date.UTC(Number(startMatch[1]), Number(startMatch[2]) - 1, Number(startMatch[3])));
  const end = new Date(Date.UTC(Number(endMatch[1]), Number(endMatch[2]) - 1, Number(endMatch[3])));
  if (end < start) {
    throw new Error('endDate cannot be earlier than startDate.');
  }

  const result: string[] = [];
  const cur = new Date(start);
  while (cur <= end) {
    const day = cur.getUTCDay();
    if (!skipWeekend || (day !== 0 && day !== 6)) {
      result.push(cur.toISOString().slice(0, 10));
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
    if (result.length > 62) {
      throw new Error('Date range exceeds maximum of 62 days per batch.');
    }
  }
  return result;
}

export interface TaskWorkflowGraph {
  current?: string;
  states?: Record<string, { name?: string; category?: string }>;
  transitions?: Array<{ source?: string; transition?: string; target?: string }>;
}

/** Finds shortest sequence of transition names from `workflow.current` to a state matching `targetStatusName`. */
export function findWorkflowTransitionPath(
  workflow: TaskWorkflowGraph,
  targetStatusName: string,
): { found: boolean; alreadyAtTarget: boolean; steps: string[]; targetStateName?: string } {
  const states = workflow.states ?? {};
  const transitions = workflow.transitions ?? [];
  const current = workflow.current;
  if (!current) {
    return { found: false, alreadyAtTarget: false, steps: [] };
  }

  const exactMatches = new Set<string>();
  const partialMatches = new Set<string>();
  for (const [id, info] of Object.entries(states)) {
    const name = (info?.name ?? '').trim();
    if (!name) continue;
    if (name === targetStatusName) exactMatches.add(id);
    else if (name.includes(targetStatusName)) partialMatches.add(id);
  }
  const targetIds = exactMatches.size > 0 ? exactMatches : partialMatches;
  if (targetIds.size === 0) {
    return { found: false, alreadyAtTarget: false, steps: [] };
  }
  if (targetIds.has(current)) {
    return {
      found: true,
      alreadyAtTarget: true,
      steps: [],
      targetStateName: states[current]?.name,
    };
  }

  const queue: Array<{ stateId: string; path: string[] }> = [{ stateId: current, path: [] }];
  const visited = new Set<string>([current]);
  while (queue.length > 0) {
    const node = queue.shift()!;
    for (const edge of transitions) {
      if (edge.source !== node.stateId || !edge.target || !edge.transition) continue;
      const nextPath = [...node.path, edge.transition];
      if (targetIds.has(edge.target)) {
        return {
          found: true,
          alreadyAtTarget: false,
          steps: nextPath,
          targetStateName: states[edge.target]?.name,
        };
      }
      if (!visited.has(edge.target)) {
        visited.add(edge.target);
        queue.push({ stateId: edge.target, path: nextPath });
      }
    }
  }

  return { found: false, alreadyAtTarget: false, steps: [] };
}

export interface TaskApprovalSummary {
  totalTasks: number;
  approvedCount: number;
  checkingCount: number;
  todoCount: number;
  approvalState: 'no_tasks' | 'approved' | 'checking' | 'partial_approved' | 'todo';
}

/**
 * Classifies current sprint Tasks by workflow status:
 * - `Finished` / `已完成` / `已上线` -> approved (PM finished reviewing)
 * - `工时核对中` / `管理工时核对中` -> checking (waiting for PM review)
 * - `Start` / `InProgress` / others -> todo (not yet moved to 工时核对中)
 */
export function summarizeTaskWorklogStatuses(
  tasks: Array<{ key: string; status: string; statusType?: string }>,
): TaskApprovalSummary {
  const activeTasks = tasks.filter((t) => {
    const s = t.status.trim().toLowerCase();
    return !s.includes('取消') && s !== 'cancelled';
  });
  if (activeTasks.length === 0) {
    return { totalTasks: 0, approvedCount: 0, checkingCount: 0, todoCount: 0, approvalState: 'no_tasks' };
  }

  let approvedCount = 0;
  let checkingCount = 0;
  let todoCount = 0;

  for (const t of activeTasks) {
    const name = t.status.trim().toLowerCase();
    if (name.includes('核对中')) {
      checkingCount += 1;
    } else if (
      name === 'finished' ||
      name.includes('已完成') ||
      name.includes('核对完成') ||
      name.includes('已上线') ||
      name.includes('开发完成') ||
      name.includes('测试完成')
    ) {
      approvedCount += 1;
    } else {
      todoCount += 1;
    }
  }

  const totalTasks = activeTasks.length;
  let approvalState: TaskApprovalSummary['approvalState'];
  if (approvedCount === totalTasks) {
    approvalState = 'approved';
  } else if (checkingCount > 0 && todoCount === 0) {
    approvalState = 'checking';
  } else if (approvedCount > 0) {
    approvalState = 'partial_approved';
  } else {
    approvalState = 'todo';
  }

  return { totalTasks, approvedCount, checkingCount, todoCount, approvalState };
}

/** Returns YYYY-MM-DD strings for Monday, Friday, effective end up to today, and elapsed workdays (1..5). */
export function getCurrentWeekRange(dateStr?: string): {
  monday: string;
  friday: string;
  today: string;
  effectiveEnd: string;
  elapsedWorkdays: number;
} {
  const today = dateStr ?? new Date().toLocaleDateString('sv-SE');
  const m = today.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    throw new Error(`Invalid date "${today}": expected YYYY-MM-DD`);
  }
  const base = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const day = base.getUTCDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(base);
  mon.setUTCDate(base.getUTCDate() + diffToMon);
  const fri = new Date(mon);
  fri.setUTCDate(mon.getUTCDate() + 4);
  const monday = mon.toISOString().slice(0, 10);
  const friday = fri.toISOString().slice(0, 10);
  const effectiveEnd = today < monday ? monday : today > friday ? friday : today;
  const elapsedWorkdays = Math.min(5, Math.max(1, expandDateRange(monday, effectiveEnd, true).length));
  return {
    monday,
    friday,
    today,
    effectiveEnd,
    elapsedWorkdays,
  };
}

function addUtcDays(dateStr: string, offset: number): string {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function extractCommitDate(line: string): string | undefined {
  const m = line.match(/^[0-9a-f]{6,12}\s+(\d{4}-\d{2}-\d{2})\s+/i);
  return m?.[1];
}

function cleanCommitLine(line: string): string {
  return line
    .replace(/^[0-9a-f]{6,12}\s+/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}\s+/, '')
    .replace(/^!\d+\s+/, '')
    .replace(/^(feat|fix|chore|docs|refactor|style|perf|test)(\([^)]+\))?(\/[^:]+)?:\s*/i, '')
    .replace(/\s*Merge pull request .*$/i, '')
    .trim();
}

const TOKEN_ALIASES: Record<string, string[]> = {
  trust: ['可信'],
  trusted: ['可信'],
  center: ['中心'],
  repo: ['仓库'],
  repository: ['仓库'],
  registry: ['仓库'],
  skill: ['skill', '市场'],
  audit: ['审计'],
  security: ['安全', '渗透'],
  vuln: ['漏洞', '安全'],
  vulnerability: ['漏洞', '安全'],
  penetration: ['渗透'],
  wiki: ['wiki', '接口'],
  api: ['接口'],
  dashboard: ['看板'],
  board: ['看板'],
  probe: ['探针'],
  upload: ['上传'],
  batch: ['批量'],
};

const STOP_WORDS = new Set([
  'fix', 'feat', 'chore', 'docs', 'refactor', 'style', 'perf', 'test',
  'merge', 'pull', 'request', 'from', 'with', 'into', 'this', 'that', 'and', 'for',
]);

// Words that describe the type/origin of work rather than a Story. They must
// not make a generic commit look like it matches a Story ("修复" / "优化" /
// "页面" etc. are not Story-specific evidence).
const GENERIC_MATCH_TERMS = [
  '优化', '修复', '问题', '改版', '版本', '上线', '开发', '迭代', '设计', '测试', '联调',
  '支持', '新增', '更新', '升级', '重构', '页面', '布局', '逻辑', '功能', '流程', '数据',
  '展示', '统一', '视觉', '响应式', '卡片', '接入', '服务端', '首屏', '取数', '梳理', '整理',
  '完善', '处理', '补充', '同步', '清理', '移除', '无用', '依赖', '引用', '忽略', '本地',
  '脚本', '归档', '指引', '命令', '路径', '前缀', '地址', '需求', '方案', '文档', '规范',
  '模板', '分级', '评审', '门禁', '工作流', '平台', '限定', '画布', '自适应', '详情', '抽屉',
  '维度', '风险', '精简', '相关', '部分', '进行', '使用', '改造', '调整', '实现', '通过',
  '以及', '开始', '完成', '维护',
];
const GENERIC_MATCH_PATTERN = new RegExp(
  [...GENERIC_MATCH_TERMS].sort((a, b) => b.length - a.length).join('|'),
  'g',
);

function stripGenericMatchTerms(text: string): string {
  return text
    .toLowerCase()
    .replace(GENERIC_MATCH_PATTERN, ' ')
    .replace(/\b\d+(?:\.\d+)*\b/g, ' ')
    .replace(/[+\-_:：()（）,，、]+/g, ' ');
}

function extractMatchTerms(text: string): { phrases: Set<string>; bigrams: Set<string> } {
  const phrases = new Set<string>();
  const bigrams = new Set<string>();
  const lower = stripGenericMatchTerms(text);

  const asciiWords = lower.match(/[a-z][a-z0-9_-]{1,}/g) ?? [];
  for (const w of asciiWords) {
    for (const part of w.split(/[-_]+/)) {
      if (part.length < 2 || STOP_WORDS.has(part)) continue;
      phrases.add(part);
      for (const alias of TOKEN_ALIASES[part] ?? []) {
        phrases.add(alias);
        if (/^[\u4e00-\u9fa5]{2,}$/.test(alias)) {
          for (let i = 0; i <= alias.length - 2; i += 1) {
            bigrams.add(alias.slice(i, i + 2));
          }
        }
      }
    }
  }

  const cjkSpans = lower.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const span of cjkSpans) {
    phrases.add(span);
    for (let i = 0; i <= span.length - 2; i += 1) {
      bigrams.add(span.slice(i, i + 2));
    }
  }

  return { phrases, bigrams };
}

export interface SprintStoryCandidate {
  key: string;
  name: string;
  status: string;
}

/** Matches work text (commits, repo folder, branch, file stats) to the best sprint Story using bilingual term overlap. */
export function matchBestStoryForContext(
  contextText: string,
  stories: SprintStoryCandidate[],
): { story: SprintStoryCandidate; score: number; matchedTerms: string[] } | undefined {
  if (!stories.length || !contextText.trim()) return undefined;
  const ctx = extractMatchTerms(contextText);
  if (ctx.phrases.size === 0 && ctx.bigrams.size === 0) return undefined;

  let best: { story: SprintStoryCandidate; score: number; matchedTerms: string[] } | undefined;

  for (const story of stories) {
    const st = extractMatchTerms(story.name);
    const matched: string[] = [];
    let score = 0;

    for (const p of st.phrases) {
      if (ctx.phrases.has(p)) {
        score += 4;
        matched.push(p);
      }
    }
    for (const b of st.bigrams) {
      if (ctx.bigrams.has(b)) {
        score += 3;
        if (!matched.includes(b)) matched.push(b);
      }
    }
    if (score === 0) continue;

    const statusLower = (story.status || '').toLowerCase();
    const isClosed = statusLower.includes('finish') || statusLower.includes('done') || statusLower.includes('closed') || statusLower.includes('完成');
    if (!isClosed) score += 0.5;

    if (!best || score > best.score) {
      best = { story, score, matchedTerms: matched.slice(0, 4) };
    }
  }

  return best;
}

/**
 * Builds high-confidence (day, Story) hints from actual commit subjects.
 * Each commit votes for at most one Story after generic words are removed;
 * the resulting pairs are used both in the LLM prompt and as a safety net so
 * a Story represented by real commits is not silently dropped.
 */
export function buildDailyStoryHints(
  commits: string[],
  stories: SprintStoryCandidate[],
): LlmStoryHint[] {
  if (!commits.length || !stories.length) return [];
  const buckets = new Map<
    string,
    {
      date: string;
      story: SprintStoryCandidate;
      score: number;
      titles: Array<{ title: string; score: number; merge: boolean }>;
    }
  >();

  for (const line of commits) {
    const date = extractCommitDate(line);
    if (!date) continue;
    const cleaned = cleanCommitLine(line);
    if (!cleaned) continue;
    const match = matchBestStoryForContext(cleaned, stories);
    if (!match) continue;
    const key = `${date}|${match.story.key}`;
    const bucket = buckets.get(key) ?? {
      date,
      story: match.story,
      score: 0,
      titles: [],
    };
    bucket.score += match.score + 1;
    bucket.titles.push({
      title: cleaned.slice(0, 80),
      score: match.score,
      merge: /Merge pull request/i.test(line),
    });
    buckets.set(key, bucket);
  }

  return [...buckets.values()]
    .map((bucket) => ({
      date: bucket.date,
      storyKey: bucket.story.key,
      storyName: bucket.story.name,
      score: Math.round(bucket.score * 10) / 10,
      commitTitles: [...new Set(
        [...bucket.titles]
          .sort((a, b) => Number(a.merge) - Number(b.merge) || b.score - a.score)
          .map((entry) => entry.title),
      )],
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || b.score - a.score);
}

/** Builds Task title draft candidates strictly from local Git commits and optionally matches sprint Stories. */
export function buildDraftCandidatesFromSignals(
  commits: string[],
  date: string,
  options: {
    mode?: WorklogMode;
    weekStart?: string;
    weekEnd?: string;
    effectiveEnd?: string;
    elapsedWorkdays?: number;
    stories?: SprintStoryCandidate[];
    repoContextText?: string;
  } = {},
): TaskDraftCandidate[] {
  const mode = options.mode ?? 'daily';
  const week = getCurrentWeekRange(date);
  const weekStart = options.weekStart ?? week.monday;
  const effectiveEnd = options.effectiveEnd ?? week.effectiveEnd;
  const elapsedDays = Math.min(
    5,
    Math.max(1, options.elapsedWorkdays ?? (expandDateRange(weekStart, effectiveEnd, true).length || 1)),
  );
  const stories = options.stories ?? [];
  const repoCtx = options.repoContextText ?? '';

  // Put direct feature commits before noisy merge-PR commits
  const orderedCommits = [
    ...commits.filter((c) => !/Merge pull request /i.test(c)),
    ...commits.filter((c) => /Merge pull request /i.test(c)),
  ];

  const seen = new Set<string>();
  const entries: Array<{ title: string; rawText: string; commitDate?: string; matched?: ReturnType<typeof matchBestStoryForContext> }> = [];

  for (const line of orderedCommits) {
    const commitDate = extractCommitDate(line);
    const cleaned = cleanCommitLine(line);
    const title = cleaned.length > 60 ? `${cleaned.slice(0, 58)}…` : cleaned;
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const matched = matchBestStoryForContext(`${cleaned} ${repoCtx}`, stories);
    entries.push({ title, rawText: cleaned, commitDate, matched });
  }

  if (mode === 'weekly') {
    if (entries.length === 0) {
      return [
        {
          title: '本周研发工作推进',
          startDate: weekStart,
          endDate: effectiveEnd,
          workloadDays: elapsedDays,
          reason: `已配置仓库本周（截至 ${effectiveEnd}，共 ${elapsedDays} 个工作日）暂无你的 Git 提交记录`,
        },
      ];
    }

    const distinctDates = Array.from(
      new Set(entries.map((e) => e.commitDate).filter((d): d is string => Boolean(d))),
    ).sort();

    // Collapse to 1 consolidated card when only 1 workday has elapsed OR all commits happened on a single day
    if (elapsedDays <= 1 || distinctDates.length <= 1 || entries.length === 1) {
      const onlyDay = distinctDates[0];
      const startDate = onlyDay ?? weekStart;
      const endDate = onlyDay ?? effectiveEnd;

      // Choose the dominant matched Story group (most commits, tie-broken by latest commit) so title and parentKey stay aligned
      const byStory = new Map<string, { story: SprintStoryCandidate; matchedTerms: string[]; entries: typeof entries }>();
      for (const e of entries) {
        if (!e.matched) continue;
        const k = e.matched.story.key;
        const cur = byStory.get(k) ?? { story: e.matched.story, matchedTerms: e.matched.matchedTerms, entries: [] };
        cur.entries.push(e);
        byStory.set(k, cur);
      }
      const dominant = Array.from(byStory.values()).sort((a, b) => b.entries.length - a.entries.length)[0];
      const titleSourceEntries = dominant ? dominant.entries : entries;
      const combined = titleSourceEntries.slice(0, 2).map((e) => e.title).join('；');
      const title = combined.length > 60 ? `${combined.slice(0, 58)}…` : combined;
      const matchNote = dominant
        ? `自动匹配 Story：${dominant.story.name}（${dominant.matchedTerms.join('、')}）`
        : '暂未匹配到明显 Story，请在下拉框手动确认';
      return [
        {
          parentKey: dominant?.story.key,
          parentTitle: dominant?.story.name,
          title,
          startDate,
          endDate,
          workloadDays: elapsedDays,
          reason:
            distinctDates.length <= 1
              ? `本周目前仅在 ${startDate} 有 ${entries.length} 条提交 · ${matchNote}`
              : `已合并本周 ${entries.length} 条提交 · ${matchNote}`,
        },
      ];
    }

    // Group by matched Story first when commits span >= 2 distinct days & Stories; else group by commit day
    const storyMap = new Map<string, { story?: SprintStoryCandidate; titles: string[]; dates: string[]; matchedTerms: string[] }>();
    for (const e of entries) {
      const groupKey = e.matched ? `story:${e.matched.story.key}` : `day:${e.commitDate ?? effectiveEnd}`;
      const bucket = storyMap.get(groupKey) ?? {
        story: e.matched?.story,
        titles: [],
        dates: [],
        matchedTerms: e.matched?.matchedTerms ?? [],
      };
      bucket.titles.push(e.title);
      if (e.commitDate) bucket.dates.push(e.commitDate);
      storyMap.set(groupKey, bucket);
    }

    const groups = Array.from(storyMap.values()).slice(0, Math.min(3, elapsedDays));
    const baseDays = Math.floor(elapsedDays / groups.length);
    const rem = elapsedDays % groups.length;

    return groups.map((g, idx) => {
      const sortedDates = [...g.dates].sort();
      const startDate = sortedDates[0] ?? weekStart;
      const days = Math.max(0.5, baseDays + (idx < rem ? 1 : 0));
      const candidateEnd = sortedDates[sortedDates.length - 1] ?? addUtcDays(startDate, Math.max(0, days - 1));
      const endDate = candidateEnd > effectiveEnd ? effectiveEnd : candidateEnd < startDate ? startDate : candidateEnd;
      const rawTitle = g.titles.slice(0, 2).join('；');
      const title = rawTitle.length > 60 ? `${rawTitle.slice(0, 58)}…` : rawTitle;
      const matchNote = g.story
        ? `自动匹配 Story：${g.story.name}${g.matchedTerms.length ? `（${g.matchedTerms.join('、')}）` : ''}`
        : '暂未匹配到明显 Story，请在下拉框手动选择';
      return {
        parentKey: g.story?.key,
        parentTitle: g.story?.name,
        title,
        startDate,
        endDate,
        workloadDays: days,
        reason: `汇总 ${g.titles.length} 条 Git 提交 · ${matchNote}`,
      };
    });
  }

  const dailyEntries = entries.slice(0, 3);
  if (dailyEntries.length === 0) {
    return [
      {
        title: '今日研发工作推进',
        startDate: date,
        endDate: date,
        workloadDays: 1,
        reason: '已配置仓库今日暂无 Git 提交记录，可在「设置」中添加或检查本地仓库目录',
      },
    ];
  }

  return dailyEntries.map((e) => ({
    parentKey: e.matched?.story.key,
    parentTitle: e.matched?.story.name,
    title: e.title,
    startDate: date,
    endDate: date,
    workloadDays: 1,
    reason: e.matched
      ? `自动匹配 Story：${e.matched.story.name}（${e.matched.matchedTerms.join('、')}）`
      : '来自今日 Git 提交（请选择对应 Story 后提交）',
  }));
}

export function normalizeHostUrl(rawHost: string): string {
  const trimmed = rawHost.trim().replace(/\/+$/, '');
  if (!trimmed) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function parseLocalMidnightMs(dateStr: string): number {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    throw new Error(`Invalid date "${dateStr}": expected YYYY-MM-DD`);
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/**
 * Expands a single [startDate, endDate] range into both Planned and Actual Team Task date fields
 * (`DateSDate`/`qiwangwanchengriqi` and `StartDate`/`ActualFinishTime`) plus workload fields.
 */
export function buildTaskTimeAndWorkloadValues(
  startDate: string,
  endDate: string,
  workloadDays?: number,
): {
  DateSDate: number;
  qiwangwanchengriqi: number;
  StartDate: number;
  ActualFinishTime: number;
  planStoryPoint: number;
  StoryPoint1: number;
} {
  const startMs = parseLocalMidnightMs(startDate);
  const endMs = parseLocalMidnightMs(endDate);
  if (endMs < startMs) {
    throw new Error('endDate cannot be earlier than startDate.');
  }
  const days =
    typeof workloadDays === 'number' && workloadDays > 0
      ? workloadDays
      : expandDateRange(startDate, endDate, true).length || 1;
  return {
    DateSDate: startMs,
    qiwangwanchengriqi: endMs,
    StartDate: startMs,
    ActualFinishTime: endMs,
    planStoryPoint: days,
    StoryPoint1: days,
  };
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const AUTH_CACHE_TTL_MS = 15 * 60 * 1000;
const ITEM_TYPES_TTL_MS = 60 * 60 * 1000;

export class GiteeDevOpsService {
  private readonly cli: CliRunner;
  private readonly store: PreferencesStore;
  private readonly dshModel?: DshModelRuntime;
  private authStatusInFlight: Promise<AuthStatus> | null = null;
  private directSummarizeInFlight: Promise<{
    ok: boolean;
    reused?: boolean;
    skipped?: boolean;
    emptyCommits?: boolean;
    durationMs?: number;
    taskDraft?: TaskDraftState;
    preferences?: DevOpsPreferences;
    error?: string;
  }> | null = null;

  constructor(cli: CliRunner, store: PreferencesStore, dshModel?: DshModelRuntime) {
    this.cli = cli;
    this.store = store;
    this.dshModel = dshModel;
  }

  private isModelConfigured(aiModel: AiModelSettings | undefined, requireEnabled = false): boolean {
    if (!aiModel || (requireEnabled && !aiModel.enabled)) return false;
    if (aiModel.source === 'dsh') return Boolean(this.dshModel);
    return Boolean(aiModel.apiKey?.trim());
  }

  private modelUnavailableReason(aiModel: AiModelSettings | undefined): string {
    if (aiModel?.source === 'dsh') {
      return 'DSH 模型服务当前不可用，请在插件设置中重试或切换模型来源。';
    }
    return '尚未配置模型 API Key，请先在「设置 → AI 自动总结与模型配置」填写。';
  }

  async getAuthStatus(options: { forceRefresh?: boolean; allowStale?: boolean } = {}): Promise<AuthStatus> {
    if (!options.forceRefresh && typeof this.store.loadCache === 'function') {
      const cache = await this.store.loadCache();
      if (cache.auth?.status.loggedIn) {
        if (options.allowStale || Date.now() - cache.auth.fetchedAt < AUTH_CACHE_TTL_MS) {
          return cache.auth.status;
        }
      }
    }

    if (!options.forceRefresh && this.authStatusInFlight) {
      return this.authStatusInFlight;
    }

    const fetchAuthStatus = async (): Promise<AuthStatus> => {
      let cachedProfileList: Array<Record<string, unknown>> | null = null;
      if (options.allowStale && !options.forceRefresh) {
        const quickList = await this.cli.runGiteeJson<Array<Record<string, unknown>>>(['auth', 'list', '-o', 'json'], {
          timeoutMs: 1500,
        });
        if (quickList.ok && Array.isArray(quickList.data)) {
          cachedProfileList = quickList.data;
          if (quickList.data.length === 0) {
            return { loggedIn: false };
          }
        }
      }

      const res = await this.cli.runGiteeJson<Record<string, unknown>>(
        ['auth', 'status', '-o', 'json'],
        options.allowStale ? { timeoutMs: 2500 } : {},
      );
      if (!res.ok) {
        let fallbackHost: string | undefined;
        const listData =
          cachedProfileList ??
          (await (async () => {
            const listRes = await this.cli.runGiteeJson<Array<Record<string, unknown>>>(['auth', 'list', '-o', 'json']);
            return listRes.ok && Array.isArray(listRes.data) ? listRes.data : [];
          })());
        if (listData.length > 0) {
          const def = listData.find((r) => r.default === '*') ?? listData[0];
          const rawHost = def ? pickString(def, ['host']) : undefined;
          if (rawHost) fallbackHost = normalizeHostUrl(rawHost);
        }
        if (res.data && typeof res.data === 'object') {
          const d = res.data as Record<string, unknown>;
          return { loggedIn: Boolean(d.loggedIn), host: fallbackHost, rawError: res.error };
        }
        return { loggedIn: false, host: fallbackHost, rawError: res.error };
      }
      const d = res.data ?? {};
      const status: AuthStatus = {
        loggedIn: d.loggedIn !== false,
        profile: pickString(d, ['profile']),
        host: pickString(d, ['host']),
        tenantId: pickString(d, ['tenantId', 'companyId', 'id']),
        tenantName: pickString(d, ['tenantName', 'companyName', 'name']),
      };
      if (status.loggedIn && typeof this.store.updateCache === 'function') {
        await this.store.updateCache((cur) => ({
          ...cur,
          auth: { fetchedAt: Date.now(), status },
        }));
      }
      return status;
    };

    if (options.forceRefresh) {
      return fetchAuthStatus();
    }
    this.authStatusInFlight = fetchAuthStatus().finally(() => {
      this.authStatusInFlight = null;
    });
    return this.authStatusInFlight;
  }

  async login(input: {
    host: string;
    token: string;
    profile?: string;
    method?: 'pat' | 'oauth' | 'enterprise';
    insecureStorage?: boolean;
  }): Promise<{ ok: boolean; auth: AuthStatus; error?: string }> {
    const profileName = input.profile?.trim() || 'personal';
    const host = normalizeHostUrl(input.host);
    await this.store.update((cur) => ({ ...cur, lastHost: host }));

    const args = ['auth', 'login', '--host', host, '--token', input.token, '--profile', profileName];
    if (input.method) args.push('--method', input.method);
    if (input.insecureStorage) args.push('--insecure-storage');

    let res = await this.cli.runGiteeText(args);
    if (!res.ok && res.error && /already exists/i.test(res.error)) {
      await this.cli.runGiteeText(['auth', 'logout', profileName]);
      res = await this.cli.runGiteeText(args);
    }

    await this.store.clearCache();
    const auth = await this.getAuthStatus({ forceRefresh: true });
    if (!res.ok) {
      return { ok: false, auth, error: res.error };
    }
    if (!auth.loggedIn) {
      const detail = auth.rawError || res.output || '登录未生效，请检查 Gitee 服务地址（如企业版地址）与 Token 是否正确。';
      return { ok: false, auth, error: detail };
    }
    return { ok: true, auth };
  }

  async listTenants(options: { forceRefresh?: boolean } = {}): Promise<{
    ok: boolean;
    tenants: Array<{ id: string; name: string; current: boolean }>;
    cached?: boolean;
    error?: string;
  }> {
    const prefs = await this.store.load();
    if (!options.forceRefresh) {
      const cache = await this.store.loadCache();
      if (cache.tenants && Date.now() - cache.tenants.fetchedAt < ITEM_TYPES_TTL_MS) {
        const activeId = prefs.activeTenantId;
        const tenants = activeId
          ? cache.tenants.tenants.map((t) => ({ ...t, current: t.id === activeId }))
          : cache.tenants.tenants;
        return { ok: true, tenants, cached: true };
      }
    }

    const [listRes, curRes] = await Promise.all([
      this.cli.runGiteeJson<unknown>(['context', 'list', '-o', 'json']),
      this.cli.runGiteeJson<Record<string, unknown>>(['context', 'current', '-o', 'json']),
    ]);
    if (!listRes.ok) {
      return { ok: false, tenants: [], error: listRes.error };
    }
    const curId = curRes.ok && curRes.data
      ? pickString(curRes.data, ['id', 'tenantId', 'companyUuid', 'uuid'])
      : prefs.activeTenantId;

    const rows = extractList(listRes.data, ['contexts', 'tenants', 'items', 'resources']);
    const tenants = rows
      .map((row) => {
        const id = pickString(row, ['id', 'tenantId', 'companyUuid', 'uuid']) ?? '';
        const name = pickString(row, ['name', 'tenantName', 'companyName', 'title']) ?? id;
        const current = Boolean(row.current ?? row.active) || (Boolean(curId) && id === curId);
        return { id, name, current };
      })
      .filter((t) => Boolean(t.id));

    await this.store.updateCache((cur) => ({
      ...cur,
      tenants: { fetchedAt: Date.now(), tenants },
    }));

    return { ok: true, tenants, cached: false };
  }

  async switchTenant(tenantId: string, tenantName?: string): Promise<{ ok: boolean; preferences: DevOpsPreferences; error?: string }> {
    const res = await this.cli.runGiteeText(['context', 'switch', tenantId]);
    if (!res.ok) {
      const prefs = await this.store.load();
      return { ok: false, preferences: prefs, error: res.error };
    }
    const preferences = await this.store.update((cur) => ({
      ...cur,
      activeTenantId: tenantId,
      activeTenantName: tenantName ?? tenantId,
      activeSpace: undefined,
      activePipelineId: undefined,
    }));
    return { ok: true, preferences };
  }

  /** Aligns `gitee self space list` (UUID for Pipe) with `gitee team workspace list` (workspaceKey for Team). */
  async listAlignedSpaces(options: { collectedOnly?: boolean; forceRefresh?: boolean } = {}): Promise<{
    ok: boolean;
    spaces: AlignedSpace[];
    totalCount: number;
    collectedCount: number;
    fallbackToAll?: boolean;
    warning?: string;
    cached?: boolean;
    error?: string;
  }> {
    const collectedOnly = options.collectedOnly ?? true;
    const prefs = await this.store.load();
    const tenantCacheKey = prefs.activeTenantId ?? 'default';

    if (!options.forceRefresh) {
      const cache = await this.store.loadCache();
      const entry = cache.spacesByTenant[tenantCacheKey];
      if (entry && Date.now() - entry.fetchedAt < ITEM_TYPES_TTL_MS) {
        const collectedCount = entry.spaces.filter((s) => s.collect).length;
        const shouldFallback = collectedOnly && collectedCount === 0 && entry.spaces.length > 0;
        const spaces = (collectedOnly && !shouldFallback)
          ? entry.spaces.filter((s) => s.collect)
          : [...entry.spaces].sort((a, b) => Number(b.collect) - Number(a.collect));
        return {
          ok: true,
          spaces,
          totalCount: entry.spaces.length,
          collectedCount,
          fallbackToAll: shouldFallback,
          cached: true,
        };
      }
    }

    const selfRows: Array<Record<string, unknown>> = [];
    let firstError: string | undefined;

    const [page1Res, teamRes] = await Promise.all([
      this.cli.runGiteeJson<unknown>([
        'self', 'space', 'list',
        '--page', '1',
        '--page-size', '100',
        '-o', 'json',
      ], { timeoutMs: 10_000 }),
      this.cli.runGiteeJson<unknown>([
        'team', 'workspace', 'list',
        '--page', '1',
        '--size', '100',
        '-o', 'json',
      ], { timeoutMs: 10_000 }),
    ]);

    if (!page1Res.ok) {
      firstError = page1Res.error;
    } else {
      const rows1 = extractList(page1Res.data, ['spaces', 'items', 'resources', 'list']);
      selfRows.push(...rows1);
      if (rows1.length === 100) {
        for (let page = 2; page <= 10; page += 1) {
          const pageRes = await this.cli.runGiteeJson<unknown>([
            'self', 'space', 'list',
            '--page', String(page),
            '--page-size', '100',
            '-o', 'json',
          ], { timeoutMs: 10_000 });
          if (!pageRes.ok) break;
          const rows = extractList(pageRes.data, ['spaces', 'items', 'resources', 'list']);
          selfRows.push(...rows);
          if (rows.length < 100) break;
        }
      }
    }

    const teamRows = teamRes.ok ? extractList(teamRes.data, ['workspaces', 'items', 'resources', 'list']) : [];

    if (selfRows.length === 0 && teamRows.length === 0) {
      return {
        ok: false,
        spaces: [],
        totalCount: 0,
        collectedCount: 0,
        error: firstError ?? teamRes.error ?? 'Failed to load spaces',
      };
    }

    const teamByKey = new Map<string, string>();
    const teamByName = new Map<string, string>();
    for (const tw of teamRows) {
      const key = pickString(tw, ['workspaceKey', 'key', 'objectId']);
      const name = pickString(tw, ['name', 'title'])?.toLowerCase();
      if (key) teamByKey.set(key.toLowerCase(), key);
      if (name && key) teamByName.set(name, key);
    }

    const allSpaces: AlignedSpace[] = [];
    if (selfRows.length > 0) {
      for (const sp of selfRows) {
        const name = pickString(sp, ['name', 'title']) ?? 'Unnamed Space';
        const uuid = pickString(sp, ['uuid', 'id', 'spaceUuid']) ?? '';
        const collect = Boolean(sp.collect ?? sp.isCollect ?? sp.favorited ?? sp.starred);
        const workspaceKey =
          (uuid ? teamByKey.get(uuid.toLowerCase()) : undefined) ??
          teamByName.get(name.toLowerCase()) ??
          pickString(sp, ['workspaceKey', 'key']) ??
          uuid;
        if (uuid || workspaceKey) {
          allSpaces.push({ name, uuid, workspaceKey, collect });
        }
      }
    } else {
      for (const tw of teamRows) {
        const workspaceKey = pickString(tw, ['workspaceKey', 'key', 'objectId']) ?? '';
        const name = pickString(tw, ['name', 'title']) ?? workspaceKey;
        if (workspaceKey) {
          allSpaces.push({ name, uuid: '', workspaceKey, collect: false });
        }
      }
    }

    await this.store.updateCache((cur) => ({
      ...cur,
      spacesByTenant: {
        ...cur.spacesByTenant,
        [tenantCacheKey]: { fetchedAt: Date.now(), spaces: allSpaces },
      },
    }));

    const collectedCount = allSpaces.filter((s) => s.collect).length;
    const shouldFallback = collectedOnly && collectedCount === 0 && allSpaces.length > 0;
    const spaces = (collectedOnly && !shouldFallback)
      ? allSpaces.filter((s) => s.collect)
      : [...allSpaces].sort((a, b) => Number(b.collect) - Number(a.collect));

    return {
      ok: true,
      spaces,
      totalCount: allSpaces.length,
      collectedCount,
      fallbackToAll: shouldFallback,
      warning: selfRows.length === 0 ? firstError : undefined,
      cached: false,
    };
  }

  async selectSpace(space: SpaceMapping): Promise<DevOpsPreferences> {
    return this.store.update((cur) => ({
      ...cur,
      activeSpace: space,
      activePipelineId: undefined,
    }));
  }

  async listRepos(options: { type?: 'all' | 'favorited' | 'created'; search?: string; forceRefresh?: boolean } = {}) {
    const typeKey = options.type ?? 'all';
    const canUseCache = !options.search && typeof this.store.loadCache === 'function';
    if (canUseCache && !options.forceRefresh) {
      const cache = await this.store.loadCache();
      const hit = cache.reposByKey?.[typeKey];
      if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
        return { ok: true, repos: hit.repos, cached: true };
      }
    }

    const args = ['code', 'repo', 'list', '--limit', '50', '--json'];
    if (options.type) args.push('--type', options.type);
    if (options.search) args.push('--search', options.search);

    const res = await this.cli.runGiteeJson<unknown>(args);
    if (!res.ok) {
      return { ok: false, repos: [] as Array<{ fullPath: string; name: string; sshUrl?: string }>, error: res.error };
    }
    const rows = extractList(res.data, ['repos', 'items', 'projects', 'resources']);
    const repos = rows
      .map((r) => ({
        fullPath: pickString(r, ['full_path', 'path_with_namespace', 'fullPath', 'path']) ?? '',
        name: pickString(r, ['name', 'human_name']) ?? '',
        sshUrl: pickString(r, ['ssh_url_to_repo', 'sshUrl']),
      }))
      .filter((r) => Boolean(r.fullPath));
    if (canUseCache && typeof this.store.updateCache === 'function') {
      await this.store.updateCache((cur) => ({
        ...cur,
        reposByKey: {
          ...(cur.reposByKey ?? {}),
          [typeKey]: { fetchedAt: Date.now(), repos },
        },
      }));
    }
    return { ok: true, repos, cached: false };
  }

  async selectRepo(fullPath: string): Promise<DevOpsPreferences> {
    return this.store.update((cur) => ({
      ...cur,
      activeRepo: fullPath,
    }));
  }

  async togglePreferredRepo(fullPath: string): Promise<DevOpsPreferences> {
    return this.store.update((cur) => {
      const exists = cur.preferredRepos.includes(fullPath);
      const preferredRepos = exists
        ? cur.preferredRepos.filter((r) => r !== fullPath)
        : [fullPath, ...cur.preferredRepos];
      return { ...cur, preferredRepos };
    });
  }

  async listSprints(workspaceKey: string, includeCompleted = false, options: { forceRefresh?: boolean } = {}) {
    const cacheKey = `${workspaceKey}:${includeCompleted ? 'all' : 'open'}`;
    if (!options.forceRefresh && typeof this.store.loadCache === 'function') {
      const cache = await this.store.loadCache();
      const hit = cache.sprintsBySpace?.[cacheKey];
      if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
        return { ok: true, sprints: hit.sprints, cached: true };
      }
    }

    const status = includeCompleted ? 'active,notStarted,completed' : 'active,notStarted';
    const res = await this.cli.runGiteeJson<unknown>([
      'team', 'sprint', 'list',
      '--workspace', workspaceKey,
      '--status', status,
      '--page', '1',
      '--size', '50',
      '-o', 'json',
    ]);
    if (!res.ok) {
      return { ok: false, sprints: [] as SprintInfo[], error: res.error };
    }
    const rows = extractList(res.data, ['sprints', 'items', 'resources', 'list']);
    const sprints: SprintInfo[] = rows
      .map((r) => ({
        sprintId: pickString(r, ['sprintId', 'objectId', 'id']) ?? '',
        name: pickString(r, ['name']) ?? '',
        status: pickString(r, ['status']) ?? 'unknown',
        startDate: pickString(r, ['startDate', 'start_date']),
        endDate: pickString(r, ['endDate', 'end_date']),
      }))
      .filter((s) => Boolean(s.sprintId));
    if (typeof this.store.updateCache === 'function') {
      await this.store.updateCache((cur) => ({
        ...cur,
        sprintsBySpace: {
          ...(cur.sprintsBySpace ?? {}),
          [cacheKey]: { fetchedAt: Date.now(), sprints },
        },
      }));
    }
    return { ok: true, sprints, cached: false };
  }

  async listSprintStories(
    workspaceKey: string,
    sprintId?: string,
    keyword?: string,
    options: { onlyMine?: boolean; itemTypePreference?: 'story' | 'task'; forceRefresh?: boolean } = {},
  ) {
    const cacheKey = `${workspaceKey}:${sprintId ?? 'all'}:${options.itemTypePreference ?? 'task'}:${options.onlyMine ? 'mine' : 'all'}`;
    const canUseCache = !keyword && typeof this.store.loadCache === 'function';
    if (canUseCache && !options.forceRefresh) {
      const cache = await this.store.loadCache();
      const hit = cache.storiesByKey?.[cacheKey];
      if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
        return {
          ok: true,
          stories: hit.stories,
          iql: '(cached)',
          itemTypeName: hit.itemTypeName,
          cached: true,
        };
      }
    }

    let typeRows: Array<Record<string, unknown>> = [];
    if (!options.forceRefresh && typeof this.store.loadCache === 'function') {
      const cache = await this.store.loadCache();
      const typeHit = cache.itemTypesBySpace?.[workspaceKey];
      if (typeHit && Date.now() - typeHit.fetchedAt < ITEM_TYPES_TTL_MS) {
        typeRows = typeHit.rows;
      }
    }
    if (typeRows.length === 0) {
      const typesRes = await this.cli.runGiteeJson<unknown>([
        'team', 'itemtype', 'list',
        '--workspace', workspaceKey,
        '--page', '1',
        '--size', '50',
        '-o', 'json',
      ]);
      typeRows = typesRes.ok ? extractList(typesRes.data, ['itemTypes', 'items', 'resources']) : [];
      if (typeRows.length > 0 && typeof this.store.updateCache === 'function') {
        await this.store.updateCache((cur) => ({
          ...cur,
          itemTypesBySpace: {
            ...(cur.itemTypesBySpace ?? {}),
            [workspaceKey]: { fetchedAt: Date.now(), rows: typeRows },
          },
        }));
      }
    }
    const matchType = (predicate: (name: string, key: string) => boolean) =>
      typeRows.find((t) => {
        const name = (pickString(t, ['name']) ?? '').toLowerCase();
        const key = (pickString(t, ['itemTypeKey', 'key']) ?? '').toLowerCase();
        return predicate(name, key);
      });

    const preferTask = options.itemTypePreference !== 'story';
    const findTaskType = () =>
      matchType((name, key) => name === 'task' || name === '任务' || key === 'task') ??
      matchType((name) => name.includes('task'));
    const findStoryType = () =>
      matchType((name, key) => name === 'story' || key === 'story') ??
      matchType((name, key) => name.includes('story') || name.includes('故事') || name.includes('需求') || key.includes('story'));

    const itemType = preferTask ? (findTaskType() ?? findStoryType()) : (findStoryType() ?? findTaskType());
    const itemTypeName = itemType ? pickString(itemType, ['name']) : undefined;

    // When listing Tasks under a sprint, also collect sprint root objectIds (Stories) so child Tasks via ancestors are included.
    let sprintRootIds: string[] = [];
    if (sprintId && preferTask) {
      const rootRes = await this.cli.runGiteeJson<unknown>([
        'team', 'item', 'search',
        '--iql', `"workspaceKey" = ${JSON.stringify(workspaceKey)} and "sprint" in [${JSON.stringify(sprintId)}]`,
        '--page', '1',
        '--size', '50',
        '-o', 'json',
      ]);
      if (rootRes.ok) {
        const rootRows = extractList(rootRes.data, ['items', 'resources', 'list']);
        sprintRootIds = Array.from(
          new Set(
            rootRows
              .map((r) => pickString(r, ['objectId', 'itemId', 'id']))
              .filter((id): id is string => Boolean(id)),
          ),
        );
      }
    }

    const clauses: string[] = [`"workspaceKey" = ${JSON.stringify(workspaceKey)}`];
    if (itemTypeName) clauses.push(`"事项类型" = ${JSON.stringify(itemTypeName)}`);
    if (sprintId) {
      if (sprintRootIds.length > 0) {
        const idsList = sprintRootIds.map((id) => JSON.stringify(id)).join(', ');
        clauses.push(`("sprint" in [${JSON.stringify(sprintId)}] or "ancestors" in [${idsList}])`);
      } else {
        clauses.push(`"sprint" in [${JSON.stringify(sprintId)}]`);
      }
    }
    if (options.onlyMine) clauses.push('"负责人" in [currentUser()]');
    if (keyword) clauses.push(`"标题" ~ ${JSON.stringify(keyword)}`);
    const iql = `${clauses.join(' and ')} order by createdAt desc`;

    const searchRes = await this.cli.runGiteeJson<unknown>([
      'team', 'item', 'search',
      '--iql', iql,
      '--page', '1',
      '--size', '50',
      '-o', 'json',
    ]);
    if (!searchRes.ok) {
      return {
        ok: false,
        stories: [] as Array<{ key: string; name: string; status: string; statusType?: string }>,
        iql,
        itemTypeName,
        error: searchRes.error,
      };
    }
    const rows = extractList(searchRes.data, ['items', 'resources', 'list']);
    const stories = rows
      .map((r) => {
        const statusObj = r.status && typeof r.status === 'object' ? (r.status as Record<string, unknown>) : undefined;
        return {
          key: pickString(r, ['key', 'itemKey', 'objectId', 'id']) ?? '',
          name: pickString(r, ['name', 'title']) ?? '',
          status: (statusObj ? pickString(statusObj, ['name']) : pickString(r, ['status'])) ?? '',
          statusType: (statusObj ? pickString(statusObj, ['type', 'statusType']) : pickString(r, ['statusType'])),
        };
      })
      .filter((s) => Boolean(s.key));
    if (canUseCache && typeof this.store.updateCache === 'function') {
      await this.store.updateCache((cur) => ({
        ...cur,
        storiesByKey: {
          ...(cur.storiesByKey ?? {}),
          [cacheKey]: { fetchedAt: Date.now(), itemTypeName, stories },
        },
      }));
    }
    return { ok: true, stories, iql, itemTypeName, cached: false };
  }

  async listWorklogFields(_workspaceKey: string) {
    const res = await this.cli.runGiteeJson<unknown>([
      'team', 'field', 'list',
      '--page', '1',
      '--size', '100',
      '-o', 'json',
    ]);
    if (!res.ok) {
      return { ok: false, fields: [] as Array<{ key: string; name: string; fieldType?: string }>, error: res.error };
    }
    const rows = extractList(res.data, ['fields', 'items', 'resources']);
    const fields = rows
      .map((r) => {
        const ft = r.fieldType && typeof r.fieldType === 'object' ? (r.fieldType as Record<string, unknown>) : undefined;
        return {
          key: pickString(r, ['key']) ?? '',
          name: pickString(r, ['name']) ?? '',
          fieldType: ft ? pickString(ft, ['name', 'key']) : undefined,
        };
      })
      .filter((f) => Boolean(f.key));
    return { ok: true, fields };
  }

  async getTaskFieldOptions() {
    const targetKeys = [
      'priority',
      'view_project',
      'Dropdown2',
      'Dropdown_task',
      'suoshutuandui',
      'suoshuchanpin',
      'view_project_1697623679961',
    ] as const;

    const [userRes, ...fieldResults] = await Promise.all([
      this.cli.runGiteeJson<Record<string, unknown>>(['team', 'user', 'current', '-o', 'json']),
      ...targetKeys.map((key) =>
        this.cli.runGiteeJson<unknown>([
          'team', 'field', 'list',
          '--fields', 'data,property,fieldType',
          '--keyword', key,
          '--page', '1',
          '--size', '20',
          '-o', 'json',
        ]),
      ),
    ]);

    const currentUser = userRes.ok && userRes.data
      ? {
          userId: pickString(userRes.data, ['userId', 'objectId', 'id']),
          username: pickString(userRes.data, ['username']),
          nickname: pickString(userRes.data, ['nickname']),
        }
      : undefined;

    const fields: Record<string, {
      key: string;
      name: string;
      options: Array<{ label: string; value: string }>;
    }> = {};

    targetKeys.forEach((key, idx) => {
      const res = fieldResults[idx];
      if (!res.ok) return;
      const rows = extractList(res.data, ['fields', 'items', 'resources']);
      const matched = rows.find((r) => pickString(r, ['key']) === key);
      if (!matched) return;
      const dataObj = matched.data && typeof matched.data === 'object'
        ? (matched.data as Record<string, unknown>)
        : undefined;
      const customData = Array.isArray(dataObj?.customData)
        ? (dataObj.customData as Array<Record<string, unknown>>)
        : [];
      const options = customData
        .map((opt) => {
          if (key === 'priority') {
            const val = pickString(opt, ['key', 'value']) ?? '';
            const label = pickString(opt, ['name', 'label']) ?? val;
            return { label, value: val };
          }
          const val = pickString(opt, ['value', 'key', 'label']) ?? '';
          const label = pickString(opt, ['label', 'name', 'value']) ?? val;
          return { label, value: val };
        })
        .filter((o) => Boolean(o.value));
      fields[key] = {
        key,
        name: pickString(matched, ['name']) ?? key,
        options,
      };
    });

    return { ok: true, currentUser, fields };
  }

  async transitionTaskToStatus(itemKey: string, targetStatusName = '工时核对中') {
    const wfRes = await this.cli.runGiteeJson<TaskWorkflowGraph>([
      'team', 'item', 'workflow', itemKey, '-o', 'json',
    ]);
    if (!wfRes.ok || !wfRes.data) {
      return { ok: false, executedTransitions: [] as string[], error: wfRes.error ?? 'Failed to fetch item workflow' };
    }

    const plan = findWorkflowTransitionPath(wfRes.data, targetStatusName);
    if (!plan.found) {
      return {
        ok: false,
        executedTransitions: [] as string[],
        error: `No transition path from state "${wfRes.data.current ?? 'unknown'}" to "${targetStatusName}"`,
      };
    }
    if (plan.alreadyAtTarget) {
      return { ok: true, alreadyAtTarget: true, executedTransitions: [] as string[], targetStatusName: plan.targetStateName };
    }

    const executedTransitions: string[] = [];
    for (const transitionName of plan.steps) {
      const execRes = await this.cli.runGiteeJson<unknown>([
        'team', 'transition', 'execute', itemKey,
        '--transition', transitionName,
        '-o', 'json',
      ]);
      if (!execRes.ok) {
        return {
          ok: false,
          executedTransitions,
          failedTransition: transitionName,
          error: `Transition "${transitionName}" failed: ${execRes.error}`,
        };
      }
      executedTransitions.push(transitionName);
    }

    return {
      ok: true,
      alreadyAtTarget: false,
      executedTransitions,
      targetStatusName: plan.targetStateName ?? targetStatusName,
    };
  }

  async collectTodayWorkActivity(workspacePath?: string, dateStr?: string, mode?: WorklogMode) {
    const prefs = await this.store.load();
    const resolvedMode: WorklogMode = mode ?? prefs.teamSettings?.worklogMode ?? 'daily';
    const onlyAuthor = prefs.teamSettings?.gitOnlySelfCommits ?? true;
    const week = getCurrentWeekRange(dateStr);
    const since = resolvedMode === 'weekly' ? `${week.monday} 00:00:00` : '00:00:00';

    const candidateDirs = Array.from(
      new Set(
        [workspacePath, ...(prefs.codeSettings?.extraWorkspacePaths ?? [])]
          .map((d) => d?.trim())
          .filter((d): d is string => Boolean(d)),
      ),
    );

    const inspectedList = await Promise.all(
      candidateDirs.map(async (dir) => {
        const git = await this.cli.inspectGitWorkspace(dir, { since, onlyAuthor });
        return { dir, git };
      }),
    );

    const localRepos = inspectedList
      .filter(({ git }) => git.isGitRepo)
      .map(({ dir, git }) => ({
        repoRoot: git.repoRoot ?? dir,
        repoFullPath: git.repoFullPath,
        branch: git.branch,
        todayCommits: git.todayCommits ?? [],
        todayCommitStats: git.todayCommitStats,
        recentCommits: (git.todayCommits?.length ? git.todayCommits : git.recentCommits).slice(0, 5),
      }));

    const totalCommits = localRepos.reduce((acc, r) => acc + r.todayCommits.length, 0);
    const summaryParts: string[] = [];
    if (localRepos.length > 0) summaryParts.push(`${localRepos.length} 个本地仓库`);
    if (totalCommits > 0) {
      summaryParts.push(
        resolvedMode === 'weekly'
          ? `${totalCommits} 条本周 Git 提交 (${week.monday.slice(5)}~${week.effectiveEnd.slice(5)}，已过 ${week.elapsedWorkdays} 天)`
          : `${totalCommits} 条今日 Git 提交`,
      );
    }

    const emptyLabel = resolvedMode === 'weekly' ? '暂未检测到本周 Git 提交' : '暂未检测到今日 Git 提交';
    const commitFingerprint = `${resolvedMode}:${localRepos
      .map((r) => `${r.repoRoot}@${r.todayCommits[0] ?? 'none'}:${r.todayCommits.length}`)
      .join('|')}`;

    return {
      ok: true,
      mode: resolvedMode,
      onlyAuthor,
      date: week.today,
      weekStart: week.monday,
      weekEnd: week.friday,
      effectiveEnd: week.effectiveEnd,
      elapsedWorkdays: week.elapsedWorkdays,
      commitFingerprint,
      localRepos,
      sourceSummary: totalCommits > 0 ? summaryParts.join(' · ') : emptyLabel,
    };
  }

  async stageTaskDraft(input: {
    mode?: WorklogMode;
    sprintId?: string;
    workspaceKey?: string;
    sourceSummary: string;
    commitFingerprint?: string;
    candidates: TaskDraftCandidate[];
    activeIndex?: number;
  }) {
    const prefs = await this.store.load();
    const resolvedMode: WorklogMode = input.mode ?? prefs.teamSettings?.worklogMode ?? 'daily';
    const maxItems = resolvedMode === 'weekly' ? 5 : 3;
    const cleanCandidates = input.candidates
      .filter((c) => Boolean(c.title?.trim()))
      .slice(0, maxItems)
      .map((c) => ({
        ...c,
        title: c.title.trim(),
        workloadDays: typeof c.workloadDays === 'number' && c.workloadDays > 0 ? c.workloadDays : 1,
      }));
    if (cleanCandidates.length === 0) {
      return { ok: false, error: 'At least one draft candidate with a non-empty title is required.' };
    }
    const idx = Math.max(0, Math.min(input.activeIndex ?? 0, cleanCandidates.length - 1));
    const taskDraft: TaskDraftState = {
      mode: resolvedMode,
      sprintId: input.sprintId,
      workspaceKey: input.workspaceKey ?? prefs.activeSpace?.workspaceKey,
      generatedAt: new Date().toISOString(),
      sourceSummary: input.sourceSummary.trim() || (resolvedMode === 'weekly' ? 'AI 已识别本周工作内容' : 'AI 已识别今日工作内容'),
      ...(input.commitFingerprint ? { commitFingerprint: input.commitFingerprint } : {}),
      candidates: cleanCandidates,
      activeIndex: idx,
    };
    const preferences = await this.store.update((cur) => ({ ...cur, taskDraft }));
    return { ok: true, taskDraft, preferences };
  }

  async selectTaskDraftCandidate(activeIndex: number) {
    const preferences = await this.store.update((cur) => {
      if (!cur.taskDraft || cur.taskDraft.candidates.length === 0) return cur;
      const clamped = Math.max(0, Math.min(activeIndex, cur.taskDraft.candidates.length - 1));
      return { ...cur, taskDraft: { ...cur.taskDraft, activeIndex: clamped } };
    });
    return { ok: true, taskDraft: preferences.taskDraft, preferences };
  }

  async clearTaskDraft() {
    const preferences = await this.store.update((cur) => {
      const next = { ...cur };
      delete next.taskDraft;
      return next;
    });
    return { ok: true, preferences };
  }

  async autoDraftTask(workspacePath?: string, mode?: WorklogMode) {
    const prefs = await this.store.load();
    const workspaceKey = prefs.activeSpace?.workspaceKey;
    if (!workspaceKey) {
      return { ok: false, error: 'Select a Team space first.' };
    }
    const resolvedMode: WorklogMode = mode ?? prefs.teamSettings?.worklogMode ?? 'daily';

    const [activity, sprintsRes] = await Promise.all([
      this.collectTodayWorkActivity(workspacePath, undefined, resolvedMode),
      this.listSprints(workspaceKey, false),
    ]);
    const currentSprint = findCurrentSprint(sprintsRes.sprints);
    const storiesRes = currentSprint
      ? await this.listSprintStories(workspaceKey, currentSprint.sprintId, undefined, { itemTypePreference: 'story' })
      : { stories: [] };

    const commits = activity.localRepos.flatMap((r) => r.todayCommits);
    const repoContextText = activity.localRepos
      .map((r) => [r.repoRoot.split('/').filter(Boolean).pop(), r.branch, r.todayCommitStats].filter(Boolean).join(' '))
      .join(' ');
    const candidates = buildDraftCandidatesFromSignals(commits, activity.date, {
      mode: resolvedMode,
      weekStart: activity.weekStart,
      weekEnd: activity.weekEnd,
      effectiveEnd: activity.effectiveEnd,
      elapsedWorkdays: activity.elapsedWorkdays,
      stories: storiesRes.stories ?? [],
      repoContextText,
    });
    const staged = await this.stageTaskDraft({
      mode: resolvedMode,
      sprintId: currentSprint?.sprintId,
      workspaceKey,
      sourceSummary: activity.sourceSummary,
      candidates,
      activeIndex: 0,
    });

    return {
      ok: true,
      activity,
      taskDraft: staged.taskDraft,
      preferences: staged.preferences,
    };
  }

  /** Summarizes local Git commits via direct 1-shot LLM API and matches Stories, skipping when commit fingerprint is unchanged. */
  async summarizeWithDirectModel(options: {
    workspacePath?: string;
    mode?: WorklogMode;
    sprintId?: string;
    force?: boolean;
    fetchImpl?: typeof fetch;
  } = {}) {
    if (this.directSummarizeInFlight) {
      return this.directSummarizeInFlight;
    }
    const run = this._runSummarizeWithDirectModel(options).finally(() => {
      this.directSummarizeInFlight = null;
    });
    this.directSummarizeInFlight = run;
    return run;
  }

  private async _runSummarizeWithDirectModel(options: {
    workspacePath?: string;
    mode?: WorklogMode;
    sprintId?: string;
    force?: boolean;
    fetchImpl?: typeof fetch;
  }) {
    const t0 = Date.now();
    const prefs = await this.store.load();
    const workspaceKey = prefs.activeSpace?.workspaceKey;
    if (!workspaceKey) {
      return { ok: false, skipped: true, error: 'Select a Team space first.' };
    }
    const modelCfg = prefs.aiModel;
    if (!this.isModelConfigured(modelCfg)) {
      return {
        ok: false,
        skipped: true,
        error: this.modelUnavailableReason(modelCfg),
      };
    }

    const resolvedMode: WorklogMode = options.mode ?? prefs.teamSettings?.worklogMode ?? 'daily';
    const activity = await this.collectTodayWorkActivity(options.workspacePath, undefined, resolvedMode);
    const totalCommits = activity.localRepos.reduce((acc, r) => acc + r.todayCommits.length, 0);
    if (totalCommits === 0) {
      return {
        ok: false,
        emptyCommits: true,
        error: resolvedMode === 'weekly' ? '暂未检测到本周 Git 提交' : '暂未检测到今日 Git 提交',
      };
    }
    // Once this week's Tasks have been created through the panel, the
    // background summarizer must not regenerate the same weekly draft on
    // startup or on its interval. Explicit AI recognition still passes
    // force: true and may intentionally create a fresh draft.
    if (
      resolvedMode === 'weekly' &&
      !options.force &&
      prefs.weeklyCreation?.weekStart === activity.weekStart &&
      prefs.weeklyCreation.keys.length > 0
    ) {
      return {
        ok: true,
        skipped: true,
        durationMs: Date.now() - t0,
        taskDraft: prefs.taskDraft,
        preferences: prefs,
      };
    }

    // Fast path (~30ms): if commit fingerprint prefix + mode match existing draft and not forced, skip sprint/LLM calls completely
    const existingFp = prefs.taskDraft?.commitFingerprint;
    if (
      !options.force &&
      existingFp &&
      (!options.sprintId ? existingFp.startsWith(`${activity.commitFingerprint}:`) : existingFp === `${activity.commitFingerprint}:${options.sprintId}`)
    ) {
      return {
        ok: true,
        reused: true,
        durationMs: Date.now() - t0,
        taskDraft: prefs.taskDraft,
        preferences: prefs,
      };
    }

    let sprintId = options.sprintId;
    if (!sprintId) {
      const sprintsRes = await this.listSprints(workspaceKey, false);
      sprintId = findCurrentSprint(sprintsRes.sprints)?.sprintId;
    }

    const fullFingerprint = `${activity.commitFingerprint}:${sprintId ?? ''}`;
    if (!options.force && existingFp === fullFingerprint) {
      return {
        ok: true,
        reused: true,
        durationMs: Date.now() - t0,
        taskDraft: prefs.taskDraft,
        preferences: prefs,
      };
    }

    const storiesRes = sprintId
      ? await this.listSprintStories(workspaceKey, sprintId, undefined, { itemTypePreference: 'story' })
      : { stories: [] };
    const storyHints = resolvedMode === 'weekly'
      ? buildDailyStoryHints(
          activity.localRepos.flatMap((repo) => repo.todayCommits),
          storiesRes.stories ?? [],
        )
      : undefined;

    const llmDraft = await summarizeCommitsWithDirectLlm({
      config: modelCfg,
      dshModel: this.dshModel,
      mode: resolvedMode,
      date: activity.date,
      weekStart: activity.weekStart,
      effectiveEnd: activity.effectiveEnd,
      elapsedWorkdays: activity.elapsedWorkdays,
      defaultSourceSummary: activity.sourceSummary,
      stories: storiesRes.stories ?? [],
      storyHints,
      localRepos: activity.localRepos,
      fetchImpl: options.fetchImpl,
    });

    const staged = await this.stageTaskDraft({
      mode: resolvedMode,
      sprintId,
      workspaceKey,
      sourceSummary: llmDraft.sourceSummary,
      commitFingerprint: fullFingerprint,
      candidates: llmDraft.candidates,
      activeIndex: 0,
    });

    return {
      ok: true,
      reused: false,
      durationMs: Date.now() - t0,
      taskDraft: staged.taskDraft,
      preferences: staged.preferences,
    };
  }

  async createTeamTasksBatch(inputs: Array<{
    workspaceKey?: string;
    title: string;
    startDate: string;
    endDate: string;
    workloadDays?: number;
    sprintId?: string;
    parentKey?: string;
    autoTransitionToCheck?: boolean;
  }>) {
    if (!inputs.length) {
      return { ok: false, createdCount: 0, failedCount: 0, results: [], error: '至少需要一条待创建 Task。' };
    }
    const results: Array<{
      index: number;
      title: string;
      parentKey?: string;
      ok: boolean;
      key?: string;
      error?: string;
    }> = [];
    for (let i = 0; i < inputs.length; i += 1) {
      const item = inputs[i];
      const res = await this.createTeamTask(item);
      const rawItem = res.item as Record<string, unknown> | undefined;
      const key = rawItem ? pickString(rawItem, ['key', 'itemKey']) : undefined;
      results.push({
        index: i,
        title: item.title,
        parentKey: item.parentKey,
        ok: res.ok,
        key,
        error: res.error,
      });
    }
    const createdCount = results.filter((r) => r.ok).length;
    const failedCount = results.length - createdCount;
    return {
      ok: failedCount === 0,
      createdCount,
      failedCount,
      results,
      ...(failedCount > 0 ? { error: `部分创建失败：成功 ${createdCount} 条，失败 ${failedCount} 条` } : {}),
    };
  }

  private async recordWeeklyTaskCreation(key: string, startDate: string, workloadDays: number): Promise<void> {
    let weekStart = getCurrentWeekRange().monday;
    try {
      weekStart = getCurrentWeekRange(startDate).monday;
    } catch {
      // Fall back to the current week for malformed external dates.
    }
    await this.store.update((cur) => {
      const base =
        cur.weeklyCreation?.weekStart === weekStart
          ? cur.weeklyCreation
          : { weekStart, workloadDays: 0, keys: [], updatedAt: new Date().toISOString() };
      if (base.keys.includes(key)) return cur;
      const weight = Number.isFinite(workloadDays) && workloadDays > 0 ? workloadDays : 1;
      const total = Math.round((base.workloadDays + weight) * 100) / 100;
      return {
        ...cur,
        weeklyCreation: {
          weekStart,
          workloadDays: total,
          keys: [...base.keys, key],
          updatedAt: new Date().toISOString(),
          completed: total + 1e-6 >= 5,
        },
      };
    });
  }

  async createTeamTask(input: {
    workspaceKey?: string;
    title: string;
    startDate: string;
    endDate: string;
    workloadDays?: number;
    sprintId?: string;
    parentKey?: string;
    autoTransitionToCheck?: boolean;
    transitionTarget?: string;
    overrideValues?: Record<string, unknown>;
  }) {
    const prefs = await this.store.load();
    const workspaceKey = input.workspaceKey ?? prefs.activeSpace?.workspaceKey;
    if (!workspaceKey) {
      return { ok: false, error: 'Select a Team space first.' };
    }
    const title = input.title.trim();
    if (!title) {
      return { ok: false, error: 'Task title is required.' };
    }

    const timeAndWorkload = buildTaskTimeAndWorkloadValues(
      input.startDate,
      input.endDate,
      input.workloadDays,
    );

    const defaults = prefs.teamTaskDefaults;
    const values: Record<string, unknown> = {
      ...(defaults.extraValues ?? {}),
    };

    if (defaults.defaultAssigneeCurrentUser) {
      const userRes = await this.cli.runGiteeJson<Record<string, unknown>>(['team', 'user', 'current', '-o', 'json']);
      if (userRes.ok && userRes.data) {
        const userId = pickString(userRes.data, ['userId', 'objectId', 'id']);
        const username = pickString(userRes.data, ['username']) ?? '';
        const nickname = pickString(userRes.data, ['nickname']) ?? '';
        if (userId) {
          values.assignee = [
            {
              value: userId,
              objectId: userId,
              username,
              nickname,
              label: nickname ? `${nickname}(${username})` : username || userId,
            },
          ];
        }
      }
    }

    if (defaults.priority) values.priority = defaults.priority;
    if (defaults.view_project) values.view_project = [defaults.view_project];
    if (defaults.Dropdown2) values.Dropdown2 = [defaults.Dropdown2];
    if (defaults.Dropdown_task) values.Dropdown_task = [defaults.Dropdown_task];
    if (defaults.suoshutuandui) values.suoshutuandui = [defaults.suoshutuandui];
    if (defaults.suoshuchanpin) values.suoshuchanpin = [defaults.suoshuchanpin];
    if (defaults.view_project_1697623679961) {
      values.view_project_1697623679961 = [defaults.view_project_1697623679961];
    }
    if (input.sprintId) {
      values.sprint = [input.sprintId];
    }

    Object.assign(values, timeAndWorkload, input.overrideValues ?? {});

    const args = [
      'team', 'item', 'create',
      '--workspace', workspaceKey,
      '--item-type', 'Task',
      '--title', title,
      '--values', JSON.stringify(values),
      '-o', 'json',
    ];
    if (input.parentKey?.trim()) {
      args.push('--parent', input.parentKey.trim());
    }

    const res = await this.cli.runGiteeJson<Record<string, unknown>>(args);
    if (!res.ok) {
      return { ok: false, values, error: res.error };
    }

    const createdKey = res.data ? pickString(res.data, ['key', 'itemKey', 'objectId', 'id']) : undefined;
    if (createdKey) {
      await this.recordWeeklyTaskCreation(createdKey, input.startDate, timeAndWorkload.StoryPoint1);
    }
    const shouldTransition = input.autoTransitionToCheck !== false;
    if (shouldTransition && createdKey) {
      const transition = await this.transitionTaskToStatus(createdKey, input.transitionTarget ?? '工时核对中');
      if (transition.ok) {
        await this.clearTaskDraft();
      }
      return {
        ok: transition.ok,
        item: res.data,
        values,
        transition,
        error: transition.ok ? undefined : `Task ${createdKey} 已创建，但状态流转失败: ${transition.error}`,
      };
    }

    await this.clearTaskDraft();
    return { ok: true, item: res.data, values };
  }

  async submitWorklogRange(input: {
    itemKey: string;
    startDate: string;
    endDate: string;
    hoursPerDay?: number;
    skipWeekend?: boolean;
    type?: 'reality' | 'prospect';
    extraFields?: Record<string, string | number | boolean>;
    submitForReview?: boolean;
    dryRun?: boolean;
  }) {
    const prefs = await this.store.load();
    const hours = input.hoursPerDay ?? prefs.worklogPreset.dailyHours ?? 8;
    const skipWeekend = input.skipWeekend ?? prefs.worklogPreset.skipWeekend;
    const type = input.type ?? prefs.worklogPreset.type;
    const submitForReview = input.submitForReview ?? prefs.worklogPreset.submitForReview;
    const extra = { ...prefs.worklogPreset.extraFields, ...(input.extraFields ?? {}) };

    const dates = expandDateRange(input.startDate, input.endDate, skipWeekend);
    if (!dates.length) {
      return { ok: false, dates: [], results: [], error: 'No eligible dates in selected range.' };
    }

    if (input.dryRun) {
      return {
        ok: true,
        dryRun: true,
        dates,
        totalHours: dates.length * hours,
        results: dates.map((d) => ({ date: d, ok: true, plannedHours: hours })),
      };
    }

    const results: Array<{ date: string; ok: boolean; data?: unknown; error?: string }> = [];
    for (const date of dates) {
      const args = [
        'team', 'worklog', 'create', input.itemKey,
        '--date', date,
        '--hours', String(hours),
        '--type', type,
        '-o', 'json',
      ];
      if (Object.keys(extra).length > 0) {
        args.push('--extra', JSON.stringify(extra));
      }
      if (submitForReview) {
        args.push('--submit');
      }
      const res = await this.cli.runGiteeJson(args);
      results.push({ date, ok: res.ok, data: res.data, error: res.error });
      if (!res.ok) {
        return {
          ok: false,
          dates,
          totalHours: results.filter((r) => r.ok).length * hours,
          results,
          error: `Stopped at ${date}: ${res.error}`,
        };
      }
    }

    return {
      ok: true,
      dates,
      totalHours: dates.length * hours,
      results,
    };
  }

  async listPipelines(options: {
    repoFullPath?: string;
    onlyLinkedRepo?: boolean;
    keyword?: string;
    favoritesOnly?: boolean;
    limit?: number;
    forceRefresh?: boolean;
  } = {}) {
    const prefs = await this.store.load();
    const company = prefs.activeTenantId || (await this.getAuthStatus()).tenantId;
    const project = prefs.activeSpace?.uuid || 'all';

    if (!company) {
      return { ok: false, pipelines: [] as PipelineSummary[], error: 'Select a tenant first.' };
    }

    const cacheKey = `${company}:${project}:${options.onlyLinkedRepo ? options.repoFullPath ?? '' : 'all'}:${options.favoritesOnly ?? 'default'}`;
    const canUseCache = !options.keyword && typeof this.store.loadCache === 'function';
    if (canUseCache && !options.forceRefresh) {
      const cache = await this.store.loadCache();
      const hit = cache.pipelinesByKey?.[cacheKey];
      if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
        return { ok: true, pipelines: hit.pipelines as PipelineSummary[], cached: true };
      }
    }

    let sshUrl: string | undefined;
    if (options.onlyLinkedRepo && options.repoFullPath) {
      const browse = await this.cli.runGiteeJson<Record<string, unknown>>([
        'code', 'browse', options.repoFullPath, '--json',
      ]);
      if (browse.ok && browse.data) {
        sshUrl = pickString(browse.data, ['ssh_url_to_repo']);
      }
    }

    const args = [
      'pipe', 'pipeline', 'list',
      '--company', company,
      '--project', project,
      '--limit', String(options.limit ?? 50),
      '-o', 'json',
    ];
    if (options.favoritesOnly !== undefined) {
      args.push('--sort', options.favoritesOnly ? 'FAVORITE' : 'ALL');
    }
    if (sshUrl) args.push('--code', sshUrl);
    if (options.keyword) args.push('--keyword', options.keyword);

    const res = await this.cli.runGiteeJson<unknown>(args);
    if (!res.ok) {
      return { ok: false, pipelines: [] as PipelineSummary[], error: res.error };
    }

    const rows = extractList(res.data, ['list', 'pipelines', 'records', 'items', 'resources']);
    const pipelines: PipelineSummary[] = rows
      .map((r) => {
        const lb = r.lastBuild && typeof r.lastBuild === 'object' ? (r.lastBuild as Record<string, unknown>) : undefined;
        return {
          id: pickString(r, ['id', 'pipelineId']) ?? '',
          name: pickString(r, ['name', 'pipelineName']) ?? '',
          lastBuild: lb
            ? {
                buildId: pickString(lb, ['buildId', 'id']),
                buildNumber: pickString(lb, ['buildNumber']),
                status: pickString(lb, ['status']),
                startTime: typeof lb.startTime === 'number' ? lb.startTime : undefined,
                endTime: typeof lb.endTime === 'number' ? lb.endTime : undefined,
              }
            : undefined,
        };
      })
      .filter((p) => Boolean(p.id));
    if (canUseCache && typeof this.store.updateCache === 'function') {
      await this.store.updateCache((cur) => ({
        ...cur,
        pipelinesByKey: {
          ...(cur.pipelinesByKey ?? {}),
          [cacheKey]: { fetchedAt: Date.now(), pipelines },
        },
      }));
    }
    return { ok: true, pipelines, cached: false };
  }

  async getPipelineRuns(pipelineId: string, limit = 10, options: { skipPersist?: boolean; offset?: number } = {}) {
    if (!options.skipPersist) {
      await this.store.update((cur) => ({ ...cur, activePipelineId: pipelineId }));
    }
    const prefs = await this.store.load();
    const company = prefs.activeTenantId ?? (await this.getAuthStatus()).tenantId;
    const project = prefs.activeSpace?.uuid || 'all';
    const args = [
      'pipe', 'run', 'list', pipelineId,
      '--limit', String(limit),
      '-o', 'json',
    ];
    if (typeof options.offset === 'number' && options.offset > 0) {
      args.push('--offset', String(options.offset));
    }
    if (company) args.push('--company', company);
    if (project && project !== 'all') args.push('--project', project);

    const res = await this.cli.runGiteeJson<unknown>(args);
    if (!res.ok) {
      return { ok: false, runs: [] as Array<Record<string, unknown>>, hasMore: false, error: res.error };
    }
    const rows = extractList(res.data, ['list', 'runs', 'records', 'items', 'resources']);
    return { ok: true, runs: rows, hasMore: rows.length >= limit };
  }

  async getPipelineRunsWithImages(
    pipelineId: string,
    limit = 5,
    options: { skipPersist?: boolean; offset?: number; forceRefresh?: boolean } = {},
  ): Promise<{ ok: boolean; runs: PipelineRunSummary[]; hasMore?: boolean; error?: string; cached?: boolean }> {
    const prefs = await this.store.load();
    const company = prefs.activeTenantId ?? (await this.getAuthStatus()).tenantId;
    const project = prefs.activeSpace?.uuid || 'all';
    const cacheKey = `${company ?? 'none'}:${project}:${pipelineId}:${limit}:${options.offset ?? 0}`;
    const canUseCache = typeof this.store.loadCache === 'function';
    if (canUseCache && !options.forceRefresh) {
      const cache = await this.store.loadCache();
      const hit = cache.pipelineRunsByKey?.[cacheKey];
      if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
        if (!options.skipPersist && prefs.activePipelineId !== pipelineId) {
          await this.store.update((cur) => ({ ...cur, activePipelineId: pipelineId }));
        }
        return { ok: true, runs: hit.runs as PipelineRunSummary[], hasMore: hit.hasMore, cached: true };
      }
    }

    const runsRes = await this.getPipelineRuns(pipelineId, limit, options);
    if (!runsRes.ok) {
      return { ok: false, runs: [], hasMore: false, error: runsRes.error };
    }

    const slice = runsRes.runs.slice(0, limit);
    const enriched = await Promise.all(
      slice.map(async (r): Promise<PipelineRunSummary> => {
        const buildId = pickString(r, ['buildId', 'id']) ?? '';
        const buildNumber = pickString(r, ['buildNumber', 'runId', 'id']) ?? '—';
        const status = pickString(r, ['status']) ?? 'UNKNOWN';
        const startTime = typeof r.startTime === 'number' || typeof r.startTime === 'string'
          ? r.startTime
          : pickString(r, ['buildTime']);
        const endTime = typeof r.endTime === 'number' || typeof r.endTime === 'string' ? r.endTime : undefined;
        const durationMs =
          typeof r.startTime === 'number' && typeof r.endTime === 'number' && r.endTime >= r.startTime
            ? r.endTime - r.startTime
            : undefined;
        const trig = r.trigger && typeof r.trigger === 'object' ? (r.trigger as Record<string, unknown>) : undefined;
        const triggerUser = trig ? pickString(trig, ['triggerUser']) : pickString(r, ['triggerUser']);
        const triggerMode = trig ? pickString(trig, ['triggerMode']) : undefined;

        let imageUrls: string[] = [];
        if (buildId && status.toUpperCase().includes('SUCC')) {
          const artArgs = ['pipe', 'artifact', 'list', buildId, '-o', 'json'];
          if (company) artArgs.push('--company', company);
          if (project && project !== 'all') artArgs.push('--project', project);
          const artRes = await this.cli.runGiteeJson<unknown>(artArgs);
          if (artRes.ok) {
            const artifacts = extractList(artRes.data, ['list', 'artifacts', 'items', 'resources']);
            const seen = new Set<string>();
            for (const a of artifacts) {
              const valType = (pickString(a, ['valType']) ?? '').toUpperCase();
              const name = (pickString(a, ['name']) ?? '').toUpperCase();
              if (valType === 'DOCKER' || name === 'IPIPE_DOCKER_IMAGE_URL') {
                const url = pickString(a, ['defaultValue', 'value', 'url']);
                if (url && !seen.has(url)) {
                  seen.add(url);
                  imageUrls.push(url);
                }
              }
            }
          }
        }

        return {
          buildId,
          buildNumber,
          status,
          startTime,
          endTime,
          durationMs,
          triggerUser,
          triggerMode,
          imageUrl: imageUrls[0],
          imageUrls,
        };
      }),
    );

    if (canUseCache && typeof this.store.updateCache === 'function') {
      await this.store.updateCache((cur) => ({
        ...cur,
        pipelineRunsByKey: {
          ...(cur.pipelineRunsByKey ?? {}),
          [cacheKey]: {
            fetchedAt: Date.now(),
            runs: enriched,
            hasMore: runsRes.hasMore,
          },
        },
      }));
    }

    return { ok: true, runs: enriched, hasMore: runsRes.hasMore };
  }

  private async getCurrentBranchPr(repoFullPath?: string, branch?: string, cwd?: string) {
    if (!repoFullPath || !branch) return null;
    const res = await this.cli.runGiteeJson<unknown>(
      ['code', 'pr', 'list', '-R', repoFullPath, '--source-branch', branch, '-s', 'opened', '-s', 'drafted', '-L', '5', '--json'],
      cwd ? { cwd } : {},
    );
    if (!res.ok) return null;
    const prs = extractList(res.data, ['list', 'prs', 'pull_requests', 'items']);
    const first = prs[0];
    if (!first) return null;
    return {
      number: pickString(first, ['iid', 'number', 'id']),
      title: pickString(first, ['title']),
      state: pickString(first, ['state']),
      url: pickString(first, ['html_url', 'url']),
    };
  }

  private async queryTaskWorklogCount(
    taskKey: string,
    status?: 'approved' | 'pending' | 'unapproved',
  ): Promise<number> {
    const args = ['team', 'worklog', 'list', taskKey, '--size', '100', '-o', 'json'];
    if (status) args.push('--status', status);
    const res = await this.cli.runGiteeJson<Record<string, unknown>>(args);
    if (!res.ok || !res.data) return 0;
    if (typeof res.data.count === 'number') return res.data.count;
    return extractList(res.data, ['workLogs', 'list', 'items']).length;
  }

  async getTasksWorklogSummary(taskKeys: string[]) {
    if (taskKeys.length === 0) {
      return {
        tasksWithWorklog: 0,
        tasksWithoutWorklog: 0,
        totalWorklogs: 0,
        approvedWorklogs: 0,
        pendingWorklogs: 0,
        unapprovedWorklogs: 0,
        approvalState: 'no_tasks' as const,
      };
    }

    const targets = taskKeys.slice(0, 20);
    const counts = await Promise.all(targets.map((k) => this.queryTaskWorklogCount(k)));

    let tasksWithWorklog = 0;
    let totalWorklogs = 0;
    const activeKeys: string[] = [];
    counts.forEach((cnt, idx) => {
      if (cnt > 0) {
        tasksWithWorklog += 1;
        totalWorklogs += cnt;
        activeKeys.push(targets[idx]);
      }
    });
    const tasksWithoutWorklog = targets.length - tasksWithWorklog;

    if (totalWorklogs === 0) {
      return {
        tasksWithWorklog,
        tasksWithoutWorklog,
        totalWorklogs,
        approvedWorklogs: 0,
        pendingWorklogs: 0,
        unapprovedWorklogs: 0,
        approvalState: 'none_logged' as const,
      };
    }

    const perTaskStatuses = await Promise.all(
      activeKeys.map(async (k) => {
        const [approved, pending, unapproved] = await Promise.all([
          this.queryTaskWorklogCount(k, 'approved'),
          this.queryTaskWorklogCount(k, 'pending'),
          this.queryTaskWorklogCount(k, 'unapproved'),
        ]);
        return { approved, pending, unapproved };
      }),
    );

    const approvedWorklogs = perTaskStatuses.reduce((acc, s) => acc + s.approved, 0);
    const pendingWorklogs = perTaskStatuses.reduce((acc, s) => acc + s.pending, 0);
    const unapprovedWorklogs = perTaskStatuses.reduce((acc, s) => acc + s.unapproved, 0);

    let approvalState: 'no_tasks' | 'none_logged' | 'approved' | 'partial_approved' | 'pending' | 'unapproved';
    if (unapprovedWorklogs > 0) {
      approvalState = 'unapproved';
    } else if (pendingWorklogs > 0) {
      approvalState = 'pending';
    } else if (approvedWorklogs > 0) {
      approvalState = tasksWithoutWorklog === 0 ? 'approved' : 'partial_approved';
    } else {
      approvalState = 'pending';
    }

    return {
      tasksWithWorklog,
      tasksWithoutWorklog,
      totalWorklogs,
      approvedWorklogs,
      pendingWorklogs,
      unapprovedWorklogs,
      approvalState,
    };
  }

  async getOverviewStats(workspacePath?: string, options: { forceRefresh?: boolean } = {}) {
    const prefs = await this.store.load();
    const configuredDirs = normalizeFolderPaths([
      prefs.codeSettings?.activeWorkspacePath ?? '',
      ...(prefs.codeSettings?.extraWorkspacePaths ?? []),
    ]);
    const resolvedWorkspacePath = workspacePath?.trim() || configuredDirs[0];
    const overviewKey = `${prefs.activeTenantId ?? 'anon'}:${prefs.activeSpace?.workspaceKey ?? 'none'}:${resolvedWorkspacePath ?? ''}`;
    if (!options.forceRefresh && typeof this.store.loadCache === 'function') {
      const cache = await this.store.loadCache();
      const hit = cache.overviewByKey?.[overviewKey];
      if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
        return { ...(hit.data as Record<string, unknown>), ok: true, cached: true };
      }
    }

    const git = resolvedWorkspacePath
      ? await this.cli.inspectGitWorkspace(resolvedWorkspacePath)
      : ({ isGitRepo: false, statusLines: [], recentCommits: [], todayCommits: [] } as GitWorkspaceInfo);

    const repoFullPath = git.repoFullPath ?? prefs.activeRepo;
    const workspaceKey = prefs.activeSpace?.workspaceKey;
    const targetBranch = prefs.codeSettings?.defaultTargetBranch || 'main';
    const workspaceName = git.repoRoot ? git.repoRoot.split('/').filter(Boolean).pop() : undefined;

    const preferFavPipe = prefs.pipeSettings?.overviewPreferFavorites !== false;
    const [currentBranchPr, targetAheadRes, sprintsRes, favPipesRes] = await Promise.all([
      git.branch && git.branch === targetBranch
        ? Promise.resolve(null)
        : this.getCurrentBranchPr(repoFullPath, git.branch, git.repoRoot),
      git.isGitRepo && git.repoRoot && git.branch && git.branch !== targetBranch && typeof this.cli.exec === 'function'
        ? this.cli.exec('git', ['rev-list', '--count', `origin/${targetBranch}..HEAD`], { cwd: git.repoRoot })
        : Promise.resolve({ stdout: '', stderr: '', exitCode: 1, durationMs: 0 }),
      workspaceKey
        ? this.listSprints(workspaceKey, false, { forceRefresh: options.forceRefresh })
        : Promise.resolve({ ok: false, sprints: [] as SprintInfo[] }),
      this.listPipelines({ favoritesOnly: preferFavPipe, limit: 50, forceRefresh: options.forceRefresh }),
    ]);

    const parsedTargetAhead = targetAheadRes.exitCode === 0 ? Number(targetAheadRes.stdout.trim()) : NaN;
    const aheadCount = Math.max(
      git.aheadCount ?? 0,
      Number.isFinite(parsedTargetAhead) ? parsedTargetAhead : 0,
    );

    // Team: current sprint + user's Tasks in this sprint + worklog approval summary
    const currentSprint = findCurrentSprint(sprintsRes.sprints);
    let remainingDays: number | undefined;
    if (currentSprint?.endDate) {
      const endMs = Date.parse(currentSprint.endDate);
      if (!Number.isNaN(endMs)) {
        remainingDays = Math.max(0, Math.ceil((endMs - Date.now()) / 86400000));
      }
    }

    let myTasks: Array<{ key: string; name: string; status: string; statusType?: string }> = [];
    if (workspaceKey && currentSprint) {
      const myTasksRes = await this.listSprintStories(workspaceKey, currentSprint.sprintId, undefined, {
        onlyMine: true,
        itemTypePreference: 'task',
        forceRefresh: options.forceRefresh,
      });
      if (myTasksRes.ok) {
        myTasks = myTasksRes.stories;
      }
    }
    const taskApproval = summarizeTaskWorklogStatuses(myTasks);

    // Pipelines: prefer favorited pipelines, fall back to all if none favorited
    let pipelines = favPipesRes.ok ? favPipesRes.pipelines : [];
    let usedAllFallback = false;
    let pipeError = favPipesRes.ok ? undefined : favPipesRes.error;
    if (favPipesRes.ok && pipelines.length === 0) {
      const allRes = await this.listPipelines({ favoritesOnly: false, limit: 50, forceRefresh: options.forceRefresh });
      if (allRes.ok && allRes.pipelines.length > 0) {
        pipelines = allRes.pipelines;
        usedAllFallback = true;
      } else if (!allRes.ok) {
        pipeError = allRes.error;
      }
    }

    const activePipelineId =
      (prefs.activePipelineId && pipelines.some((p) => p.id === prefs.activePipelineId))
        ? prefs.activePipelineId
        : pipelines[0]?.id;

    let runs: PipelineRunSummary[] = [];
    if (activePipelineId) {
      const runsRes = await this.getPipelineRunsWithImages(activePipelineId, 5, {
        skipPersist: true,
        forceRefresh: options.forceRefresh,
      });
      if (runsRes.ok) {
        runs = runsRes.runs;
      } else if (!pipeError) {
        pipeError = runsRes.error;
      }
    }

    const overviewPayload = {
      ok: true,
      code: {
        repoFullPath,
        isGitRepo: git.isGitRepo,
        workspaceName,
        configuredWorkspaceCount: configuredDirs.length,
        branch: git.branch,
        targetBranch,
        dirtyCount: git.statusLines.length,
        aheadCount,
        currentBranchPr,
      },
      team: {
        workspaceKey,
        currentSprint,
        remainingDays,
        myTaskCount: taskApproval.totalTasks,
        taskApproval,
        taskDefaultsConfigured: Boolean(
          prefs.teamTaskDefaults?.priority ||
          prefs.teamTaskDefaults?.view_project ||
          prefs.teamTaskDefaults?.Dropdown_task ||
          prefs.teamTaskDefaults?.suoshutuandui,
        ),
      },
      pipe: {
        pipelines,
        usedAllFallback,
        activePipelineId,
        runs,
        error: pipeError,
      },
    };
    if (typeof this.store.updateCache === 'function') {
      await this.store.updateCache((cur) => ({
        ...cur,
        overviewByKey: {
          ...(cur.overviewByKey ?? {}),
          [overviewKey]: { fetchedAt: Date.now(), data: overviewPayload as unknown as Record<string, unknown> },
        },
      }));
    }
    return overviewPayload;
  }

  async getSnapshotState(workspacePath?: string, options: { forceRefresh?: boolean } = {}): Promise<{
    auth: AuthStatus;
    preferences: ReturnType<typeof redactPreferencesSecrets>;
    git: GitWorkspaceInfo;
    traces: ReturnType<PreferencesStore['getTraces']>;
    cachedOverview?: Record<string, unknown>;
  }> {
    const [auth, preferences, git, cache] = await Promise.all([
      this.getAuthStatus({ forceRefresh: options.forceRefresh, allowStale: !options.forceRefresh }),
      this.store.load(),
      workspacePath
        ? this.cli.inspectGitWorkspace(workspacePath)
        : Promise.resolve({ isGitRepo: false, statusLines: [], recentCommits: [], todayCommits: [] } as GitWorkspaceInfo),
      typeof this.store.loadCache === 'function' ? this.store.loadCache() : Promise.resolve(null),
    ]);
    const configuredDirs = normalizeFolderPaths([
      preferences.codeSettings?.activeWorkspacePath ?? '',
      ...(preferences.codeSettings?.extraWorkspacePaths ?? []),
    ]);
    const resolvedWorkspacePath = workspacePath?.trim() || configuredDirs[0];
    const overviewKey = `${preferences.activeTenantId ?? 'anon'}:${preferences.activeSpace?.workspaceKey ?? 'none'}:${resolvedWorkspacePath ?? ''}`;
    const cachedOverview = cache?.overviewByKey?.[overviewKey]?.data;
    return {
      auth,
      preferences: redactPreferencesSecrets(preferences),
      git,
      traces: this.store.getTraces(),
      ...(cachedOverview ? { cachedOverview } : {}),
    };
  }

  /** Lists local Git workspaces and inspects active branch, pending changes, diff stat, and existing PR. */
  async inspectCodeWorkspace(
    options: { workspacePath?: string; targetBranch?: string; repoFullPath?: string } = {},
  ) {
    const prefs = await this.store.load();
    const candidateDirs = normalizeFolderPaths([
      options.workspacePath ?? '',
      prefs.codeSettings?.activeWorkspacePath ?? '',
      ...(prefs.codeSettings?.extraWorkspacePaths ?? []),
    ]);

    const inspected = await Promise.all(
      candidateDirs.map(async (dir) => {
        const git = await this.cli.inspectGitWorkspace(dir);
        return { dir, git };
      }),
    );

    const seenRoots = new Set<string>();
    const localWorkspaces: Array<{
      repoRoot: string;
      name: string;
      repoFullPath?: string;
      branch?: string;
      dirtyCount: number;
      aheadCount: number;
      git: GitWorkspaceInfo;
    }> = [];

    for (const item of inspected) {
      if (!item.git.isGitRepo || !item.git.repoRoot) continue;
      if (seenRoots.has(item.git.repoRoot)) continue;
      seenRoots.add(item.git.repoRoot);
      const segments = item.git.repoRoot.split('/').filter(Boolean);
      localWorkspaces.push({
        repoRoot: item.git.repoRoot,
        name: segments[segments.length - 1] || item.git.repoRoot,
        repoFullPath: item.git.repoFullPath,
        branch: item.git.branch,
        dirtyCount: item.git.statusLines.length,
        aheadCount: item.git.aheadCount ?? 0,
        git: item.git,
      });
    }

    const requestedRoot = options.workspacePath?.trim();
    const savedRoot = prefs.codeSettings?.activeWorkspacePath?.trim();
    const active =
      (requestedRoot
        ? localWorkspaces.find((w) => w.repoRoot === requestedRoot || requestedRoot.startsWith(`${w.repoRoot}/`))
        : undefined) ??
      (savedRoot ? localWorkspaces.find((w) => w.repoRoot === savedRoot) : undefined) ??
      localWorkspaces[0];

    if (!active) {
      return {
        ok: true,
        localWorkspaces: [],
        activeWorkspace: null,
      };
    }

    if (requestedRoot && active.repoRoot) {
      const nextRepoFullPath = active.repoFullPath || prefs.activeRepo;
      if (active.repoRoot !== prefs.codeSettings?.activeWorkspacePath || nextRepoFullPath !== prefs.activeRepo) {
        await this.store.update((cur) => ({
          ...cur,
          ...(nextRepoFullPath ? { activeRepo: nextRepoFullPath } : {}),
          codeSettings: {
            ...cur.codeSettings,
            activeWorkspacePath: active.repoRoot,
          },
        }));
      }
    }

    const targetBranch = options.targetBranch?.trim() || prefs.codeSettings?.defaultTargetBranch || 'main';
    const effectiveRepoFullPath = options.repoFullPath?.trim() || active.repoFullPath || prefs.activeRepo;
    const sameBranch = Boolean(active.branch && active.branch === targetBranch);

    const [
      diffStatRes,
      diffRes,
      originAheadRes,
      localAheadRes,
      upstreamAheadRes,
      refsRes,
      currentBranchPr,
    ] = await Promise.all([
      this.cli.exec('git', ['diff', 'HEAD', '--stat'], { cwd: active.repoRoot }),
      this.cli.exec('git', ['diff', 'HEAD', '-U2'], { cwd: active.repoRoot }),
      this.cli.exec('git', ['log', `origin/${targetBranch}..HEAD`, '--oneline', '-n', '20'], { cwd: active.repoRoot }),
      this.cli.exec('git', ['log', `${targetBranch}..HEAD`, '--oneline', '-n', '20'], { cwd: active.repoRoot }),
      this.cli.exec('git', ['log', '@{u}..HEAD', '--oneline', '-n', '20'], { cwd: active.repoRoot }),
      this.cli.exec('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'], {
        cwd: active.repoRoot,
      }),
      sameBranch ? Promise.resolve(null) : this.getCurrentBranchPr(effectiveRepoFullPath, active.branch, active.repoRoot),
    ]);

    const parseLines = (stdout: string) =>
      stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

    const localBranchesSet = new Set<string>();
    const allTargetBranchesSet = new Set<string>();
    if (active.branch) {
      localBranchesSet.add(active.branch);
      allTargetBranchesSet.add(active.branch);
    }
    if (targetBranch) {
      allTargetBranchesSet.add(targetBranch);
    }
    for (const rawRef of refsRes.exitCode === 0 ? parseLines(refsRes.stdout) : []) {
      if (rawRef === 'origin' || rawRef === 'origin/HEAD') continue;
      if (rawRef.startsWith('origin/')) {
        allTargetBranchesSet.add(rawRef.slice('origin/'.length));
      } else {
        localBranchesSet.add(rawRef);
        allTargetBranchesSet.add(rawRef);
      }
    }

    const aheadCommits =
      originAheadRes.exitCode === 0
        ? parseLines(originAheadRes.stdout)
        : localAheadRes.exitCode === 0
          ? parseLines(localAheadRes.stdout)
          : upstreamAheadRes.exitCode === 0
            ? parseLines(upstreamAheadRes.stdout)
            : [];

    const untrackStatLines = active.git.statusLines
      .filter((line) => line.startsWith('??'))
      .map((line) => ` ${line.slice(3)} | (new untracked file)`);
    const rawDiffStat = diffStatRes.exitCode === 0 ? diffStatRes.stdout.trim() : '';
    const diffStat = [rawDiffStat, ...untrackStatLines].filter(Boolean).join('\n');
    const diffExcerpt = diffRes.exitCode === 0 ? diffRes.stdout.trim().slice(0, 3500) : '';

    return {
      ok: true,
      localWorkspaces: localWorkspaces.map(({ git: _git, ...rest }) => rest),
      activeWorkspace: {
        repoRoot: active.repoRoot,
        name: active.name,
        branch: active.branch,
        branches: Array.from(localBranchesSet),
        targetBranches: Array.from(allTargetBranchesSet),
        sameBranch,
        originUrl: active.git.originUrl,
        repoFullPath: effectiveRepoFullPath,
        targetBranch,
        dirtyCount: active.dirtyCount,
        aheadCount: Math.max(active.aheadCount, aheadCommits.length),
        statusLines: active.git.statusLines,
        aheadCommits,
        recentCommits: active.git.recentCommits,
        diffStat,
        diffExcerpt,
        currentBranchPr,
      },
    };
  }

  /** Switches to an existing branch or creates and checks out a new local branch from current HEAD. */
  async switchGitBranch(options: {
    workspacePath: string;
    branch: string;
    create?: boolean;
    targetBranch?: string;
  }): Promise<{
    ok: boolean;
    switchedTo?: string;
    localWorkspaces?: Array<{
      repoRoot: string;
      name: string;
      repoFullPath?: string;
      branch?: string;
      dirtyCount: number;
      aheadCount: number;
    }>;
    activeWorkspace?: NonNullable<Awaited<ReturnType<GiteeDevOpsService['inspectCodeWorkspace']>>['activeWorkspace']> | null;
    error?: string;
  }> {
    const branch = options.branch.trim();
    if (!branch || /\s/.test(branch) || branch.startsWith('-')) {
      return { ok: false, error: '分支名称格式无效，不能包含空格或以 "-" 开头' };
    }
    const git = await this.cli.inspectGitWorkspace(options.workspacePath);
    if (!git.isGitRepo || !git.repoRoot) {
      return { ok: false, error: `未找到有效的 Git 仓库：${options.workspacePath}` };
    }
    if (!options.create && git.branch === branch) {
      const inspected = await this.inspectCodeWorkspace({
        workspacePath: git.repoRoot,
        targetBranch: options.targetBranch,
      });
      return { ...inspected, switchedTo: branch };
    }

    const args = options.create ? ['checkout', '-b', branch] : ['checkout', branch];
    const res = await this.cli.exec('git', args, { cwd: git.repoRoot });
    if (res.exitCode !== 0) {
      return { ok: false, error: `分支操作失败：${res.stderr || res.stdout}` };
    }

    const inspected = await this.inspectCodeWorkspace({
      workspacePath: git.repoRoot,
      targetBranch: options.targetBranch,
    });
    return {
      ...inspected,
      switchedTo: branch,
    };
  }

  /** Generates a Commit Message (and PR Title + Body when branching) using direct LLM or local fallback. */
  async generatePrDraft(options: {
    workspacePath?: string;
    targetBranch?: string;
    repoFullPath?: string;
    linkedTaskKey?: string;
    linkedTaskTitle?: string;
    commitOnly?: boolean;
    fetchImpl?: typeof fetch;
  }): Promise<{
    ok: boolean;
    workspace?: NonNullable<Awaited<ReturnType<GiteeDevOpsService['inspectCodeWorkspace']>>['activeWorkspace']>;
    draft?: PrDraftResult;
    error?: string;
  }> {
    const inspected = await this.inspectCodeWorkspace({
      workspacePath: options.workspacePath,
      targetBranch: options.targetBranch,
      repoFullPath: options.repoFullPath,
    });
    const ws = inspected.activeWorkspace;
    if (!ws || !ws.branch) {
      return {
        ok: false,
        error: '未找到可用的本地 Git 仓库或当前分支，请先在设置中配置本地仓库目录。',
      };
    }

    const commitOnly = Boolean(options.commitOnly ?? ws.sameBranch);
    if (commitOnly && ws.statusLines.length === 0) {
      return {
        ok: false,
        workspace: ws,
        error: ws.aheadCount > 0
          ? `当前分支 (${ws.branch}) 工作区干净，已有 ${ws.aheadCount} 个本地提交可直接开启「同时推送到远端」进行推送。`
          : `当前分支 (${ws.branch}) 工作区干净且没有待提交改动。`,
      };
    }
    if (!commitOnly && ws.statusLines.length === 0 && ws.aheadCommits.length === 0) {
      return {
        ok: false,
        workspace: ws,
        error: `当前分支 (${ws.branch}) 既无未提交改动，也无相对 ${ws.targetBranch} 的待合入提交。`,
      };
    }

    const prefs = await this.store.load();
    const promptInput = {
      branch: ws.branch,
      targetBranch: ws.targetBranch,
      repoFullPath: options.repoFullPath?.trim() || ws.repoFullPath || prefs.activeRepo,
      statusLines: ws.statusLines,
      aheadCommits: ws.aheadCommits,
      diffStat: ws.diffStat,
      diffExcerpt: ws.diffExcerpt,
      linkedTaskKey: options.linkedTaskKey,
      linkedTaskTitle: options.linkedTaskTitle,
      commitOnly,
    };

    const draft = this.isModelConfigured(prefs.aiModel)
      ? await generatePrDraftWithDirectLlm({
          ...promptInput,
          config: prefs.aiModel,
          dshModel: this.dshModel,
          fetchImpl: options.fetchImpl,
        })
      : buildFallbackPrDraft(promptInput);

    return {
      ok: true,
      workspace: ws,
      draft,
    };
  }

  /** Commits dirty changes (if any), optionally pushes the branch, and creates a Gitee PR unless commitOnly. */
  async submitAutoPr(options: {
    workspacePath: string;
    title?: string;
    body?: string;
    targetBranch: string;
    repoFullPath?: string;
    commitMessage?: string;
    removeSourceBranch?: boolean;
    generalReviewers?: string[];
    commitOnly?: boolean;
    pushChanges?: boolean;
    skipAuditHook?: boolean;
  }): Promise<{
    ok: boolean;
    commitOnly?: boolean;
    committed?: boolean;
    pushed?: boolean;
    branch?: string;
    targetBranch?: string;
    repo?: string;
    hookOutput?: string;
    needsHookConfirmation?: boolean;
    hookConfirmEnvVar?: 'SKIP_AUDIT';
    pr?: {
      number?: string;
      title?: string;
      state?: string;
      url?: string;
      raw?: unknown;
    };
    error?: string;
  }> {
    const git = await this.cli.inspectGitWorkspace(options.workspacePath);
    if (!git.isGitRepo || !git.repoRoot || !git.branch) {
      return { ok: false, error: `无法识别 Git 仓库或当前分支：${options.workspacePath}` };
    }

    const targetBranch = options.targetBranch.trim() || 'main';
    const commitOnly = Boolean(options.commitOnly);
    if (!commitOnly && git.branch === targetBranch) {
      return {
        ok: false,
        branch: git.branch,
        targetBranch,
        error: `源分支与目标分支均为 "${git.branch}"，请先切换到开发分支再创建 PR。`,
      };
    }

    await this.store.update((cur) => ({
      ...cur,
      codeSettings: {
        ...cur.codeSettings,
        activeWorkspacePath: git.repoRoot,
      },
    }));

    const hookOutputs: string[] = [];
    let committed = false;
    if (git.statusLines.length > 0) {
      const msg = options.commitMessage?.trim();
      if (!msg) {
        return {
          ok: false,
          commitOnly,
          branch: git.branch,
          targetBranch,
          error: '工作区存在未提交改动，请先填写 Commit Message 再执行提交。',
        };
      }
      const addRes = await this.cli.exec('git', ['add', '-A'], { cwd: git.repoRoot });
      if (addRes.exitCode !== 0) {
        return { ok: false, commitOnly, error: `git add 失败: ${addRes.stderr || addRes.stdout}` };
      }
      const commitRes = await this.cli.exec('git', ['commit', '-m', msg], {
        cwd: git.repoRoot,
        timeoutMs: 120_000,
      });
      const commitLog = [commitRes.stdout, commitRes.stderr].map((s) => s.trim()).filter(Boolean).join('\n');
      if (commitLog) hookOutputs.push(commitLog);
      if (commitRes.exitCode !== 0) {
        return {
          ok: false,
          commitOnly,
          committed: false,
          branch: git.branch,
          targetBranch,
          hookOutput: hookOutputs.join('\n\n').slice(-4000),
          error: `git commit 触发校验钩子失败：${(commitRes.stderr || commitRes.stdout).trim().split('\n')[0]}`,
        };
      }
      committed = true;
    }

    const shouldPush = commitOnly ? Boolean(options.pushChanges) : true;
    if (!shouldPush) {
      if (commitOnly && !committed && (git.aheadCount ?? 0) === 0) {
        return {
          ok: false,
          commitOnly,
          committed: false,
          pushed: false,
          branch: git.branch,
          targetBranch,
          error: '工作区没有未提交改动；若需推送已有本地提交，请开启「同时推送到远端」。',
        };
      }
      const prefs = await this.store.load();
      if (this.isModelConfigured(prefs.aiModel, true)) {
        void this.summarizeWithDirectModel({ workspacePath: git.repoRoot, force: false }).catch(() => {});
      }
      return {
        ok: true,
        commitOnly: true,
        committed,
        pushed: false,
        branch: git.branch,
        targetBranch,
        hookOutput: hookOutputs.join('\n\n').slice(-4000) || undefined,
      };
    }

    const pushRes = await this.cli.exec('git', ['push', '-u', 'origin', git.branch], {
      cwd: git.repoRoot,
      timeoutMs: 300_000,
      env: options.skipAuditHook ? { SKIP_AUDIT: 'true' } : undefined,
    });
    const pushLog = [pushRes.stdout, pushRes.stderr].map((s) => s.trim()).filter(Boolean).join('\n');
    if (pushLog) hookOutputs.push(pushLog);
    if (pushRes.exitCode !== 0) {
      const combinedHookOutput = hookOutputs.join('\n\n').slice(-4000);
      const needsHookConfirmation = /SKIP_AUDIT=true|是否强制忽略漏洞|审计未通过|\/dev\/tty|audit-check/i.test(pushLog);
      return {
        ok: false,
        commitOnly,
        committed,
        pushed: false,
        branch: git.branch,
        targetBranch,
        hookOutput: combinedHookOutput,
        needsHookConfirmation,
        hookConfirmEnvVar: needsHookConfirmation ? 'SKIP_AUDIT' : undefined,
        error: needsHookConfirmation
          ? '推送触发的安全审计钩子发现风险提示，需你确认是否忽略审计继续推送。'
          : `git push 触发检测钩子或推送失败`,
      };
    }

    const prefs = await this.store.load();
    if (commitOnly) {
      if (this.isModelConfigured(prefs.aiModel, true)) {
        void this.summarizeWithDirectModel({ workspacePath: git.repoRoot, force: false }).catch(() => {});
      }
      return {
        ok: true,
        commitOnly: true,
        committed,
        pushed: true,
        branch: git.branch,
        targetBranch,
        hookOutput: hookOutputs.join('\n\n').slice(-4000) || undefined,
      };
    }

    const prTitle = options.title?.trim() || '';
    if (!prTitle) {
      return {
        ok: false,
        committed,
        pushed: true,
        branch: git.branch,
        targetBranch,
        hookOutput: hookOutputs.join('\n\n').slice(-4000) || undefined,
        error: '代码已推送，但 PR 标题不能为空。',
      };
    }

    const repo = options.repoFullPath?.trim() || git.repoFullPath || prefs.activeRepo;
    const prArgs = [
      'code', 'pr', 'create',
      '--title', prTitle,
      '--source', git.branch,
      '--target', targetBranch,
      '--json',
    ];
    if (repo) prArgs.push('-R', repo);
    if (options.body?.trim()) prArgs.push('--body', options.body.trim());
    if (options.removeSourceBranch) prArgs.push('--remove-source-branch');
    if (options.generalReviewers?.length) {
      prArgs.push('--general-reviewers', options.generalReviewers.join(','));
    }

    const prRes = await this.cli.runGiteeJson<Record<string, unknown>>(prArgs, { cwd: git.repoRoot });
    if (!prRes.ok) {
      return {
        ok: false,
        committed,
        pushed: true,
        branch: git.branch,
        targetBranch,
        repo,
        hookOutput: hookOutputs.join('\n\n').slice(-4000) || undefined,
        error: `代码已推送到 origin/${git.branch}，但创建 PR 失败：${prRes.error}`,
      };
    }

    const prData = (prRes.data && typeof prRes.data === 'object' ? prRes.data : {}) as Record<string, unknown>;
    const pr = {
      number: pickString(prData, ['iid', 'number', 'id']),
      title: pickString(prData, ['title']) ?? prTitle,
      state: pickString(prData, ['state']),
      url: pickString(prData, ['html_url', 'url']),
      raw: prRes.data,
    };

    if (this.isModelConfigured(prefs.aiModel, true)) {
      void this.summarizeWithDirectModel({ workspacePath: git.repoRoot, force: false }).catch(() => {});
    }

    return {
      ok: true,
      commitOnly: false,
      committed,
      pushed: true,
      branch: git.branch,
      targetBranch,
      repo,
      hookOutput: hookOutputs.join('\n\n').slice(-4000) || undefined,
      pr,
    };
  }
}
