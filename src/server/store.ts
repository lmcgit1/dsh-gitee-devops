import fs from 'node:fs/promises';
import path from 'node:path';

export interface SpaceMapping {
  uuid: string;
  workspaceKey: string;
  name: string;
}

export interface WorklogPreset {
  initialized: boolean;
  type: 'reality' | 'prospect';
  dailyHours: number;
  skipWeekend: boolean;
  submitForReview: boolean;
  extraFields: Record<string, string | number | boolean>;
}

export type WorklogMode = 'daily' | 'weekly';
export type AiMatchExecutionMode = 'direct_api' | 'chat' | 'silent';
export type AiModelSource = 'dsh' | 'direct_api';

export interface DshAiModelSettings {
  /** Use DSH's current default provider/model/effort when true. */
  followDefault: boolean;
  /** Explicit DSH provider route; ignored while followDefault is true. */
  provider: string;
  /** Explicit DSH catalog model id; ignored while followDefault is true. */
  model: string;
  /** Empty means the host picks the lowest advertised reasoning effort for the task. */
  reasoningEffort: string;
}

export interface AiModelSettings {
  enabled: boolean;
  /** DSH calls use ctx.llm; direct_api preserves the legacy OpenAI-compatible endpoint. */
  source: AiModelSource;
  dshModel: DshAiModelSettings;
  baseUrl: string;
  apiKey: string;
  model: string;
  autoIntervalMinutes: number;
}

export interface TeamSettings {
  worklogMode: WorklogMode;
  gitOnlySelfCommits: boolean;
  aiMatchExecution: AiMatchExecutionMode;
}

export interface TeamTaskDefaults {
  defaultAssigneeCurrentUser: boolean;
  priority?: string;
  view_project?: string;
  Dropdown2?: string;
  Dropdown_task?: string;
  suoshutuandui?: string;
  suoshuchanpin?: string;
  view_project_1697623679961?: string;
  extraValues: Record<string, unknown>;
}

export interface CodeSettings {
  defaultTargetBranch: string;
  onlyPreferredRepos: boolean;
  extraWorkspacePaths: string[];
  activeWorkspacePath?: string;
}

export interface PipeSettings {
  onlyLinkedRepo: boolean;
  overviewPreferFavorites: boolean;
}

export interface TaskDraftCandidate {
  parentKey?: string;
  parentTitle?: string;
  title: string;
  startDate: string;
  endDate: string;
  workloadDays?: number;
  reason?: string;
}

export interface TaskDraftState {
  mode?: WorklogMode;
  sprintId?: string;
  workspaceKey?: string;
  generatedAt: string;
  sourceSummary: string;
  commitFingerprint?: string;
  candidates: TaskDraftCandidate[];
  activeIndex: number;
}

export interface WeeklyCreationRecord {
  weekStart: string;
  workloadDays: number;
  keys: string[];
  updatedAt: string;
  completed?: boolean;
}

export interface DevOpsPreferences {
  lastHost?: string;
  activeTenantId?: string;
  activeTenantName?: string;
  activeSpace?: SpaceMapping;
  preferredRepos: string[];
  activeRepo?: string;
  activePipelineId?: string;
  worklogPreset: WorklogPreset;
  teamSettings: TeamSettings;
  aiModel: AiModelSettings;
  teamTaskDefaults: TeamTaskDefaults;
  codeSettings: CodeSettings;
  pipeSettings: PipeSettings;
  taskDraft?: TaskDraftState;
  weeklyCreation?: WeeklyCreationRecord;
}

export interface CachedTenantsEntry {
  fetchedAt: number;
  tenants: Array<{ id: string; name: string; current: boolean }>;
}

export interface CachedSpacesEntry {
  fetchedAt: number;
  spaces: Array<{ name: string; uuid: string; workspaceKey: string; collect: boolean }>;
}

export interface CachedStoriesEntry {
  fetchedAt: number;
  itemTypeName?: string;
  stories: Array<{ key: string; name: string; status: string; statusType?: string }>;
}

export interface CachedAuthEntry {
  fetchedAt: number;
  status: {
    loggedIn: boolean;
    profile?: string;
    host?: string;
    tenantId?: string;
    tenantName?: string;
  };
}

export interface CachedSprintsEntry {
  fetchedAt: number;
  sprints: Array<{ sprintId: string; name: string; status: string; startDate?: string; endDate?: string }>;
}

export interface CachedItemTypesEntry {
  fetchedAt: number;
  rows: Array<Record<string, unknown>>;
}

export interface CachedReposEntry {
  fetchedAt: number;
  repos: Array<{ fullPath: string; name: string; sshUrl?: string }>;
}

export interface CachedPipelinesEntry {
  fetchedAt: number;
  pipelines: Array<{
    id: string;
    name: string;
    lastBuild?: {
      buildId?: string;
      buildNumber?: string;
      status?: string;
      startTime?: number;
      endTime?: number;
    };
  }>;
}

export interface CachedPipelineRunsEntry {
  fetchedAt: number;
  runs: Array<{
    buildId?: string;
    buildNumber?: string;
    status?: string;
    startTime?: number | string;
    endTime?: number | string;
    durationMs?: number;
    triggerUser?: string;
    triggerMode?: string;
    imageUrl?: string;
    imageUrls?: string[];
  }>;
  hasMore?: boolean;
}

export interface CachedOverviewEntry {
  fetchedAt: number;
  data: Record<string, unknown>;
}

export interface DevOpsCache {
  auth?: CachedAuthEntry;
  tenants?: CachedTenantsEntry;
  spacesByTenant: Record<string, CachedSpacesEntry>;
  storiesByKey?: Record<string, CachedStoriesEntry>;
  itemTypesBySpace?: Record<string, CachedItemTypesEntry>;
  sprintsBySpace?: Record<string, CachedSprintsEntry>;
  reposByKey?: Record<string, CachedReposEntry>;
  pipelinesByKey?: Record<string, CachedPipelinesEntry>;
  pipelineRunsByKey?: Record<string, CachedPipelineRunsEntry>;
  overviewByKey?: Record<string, CachedOverviewEntry>;
}

export interface CliTraceEntry {
  id: number;
  timestamp: string;
  command: string;
  exitCode: number;
  durationMs: number;
  summary: string;
}

const DEFAULT_PREFERENCES: DevOpsPreferences = {
  preferredRepos: [],
  worklogPreset: {
    initialized: false,
    type: 'reality',
    dailyHours: 8,
    skipWeekend: true,
    submitForReview: false,
    extraFields: {},
  },
  teamSettings: {
    worklogMode: 'daily',
    gitOnlySelfCommits: true,
    aiMatchExecution: 'chat',
  },
  aiModel: {
    enabled: true,
    source: 'dsh',
    dshModel: {
      followDefault: true,
      provider: '',
      model: '',
      reasoningEffort: '',
    },
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    autoIntervalMinutes: 120,
  },
  teamTaskDefaults: {
    defaultAssigneeCurrentUser: true,
    extraValues: {},
  },
  codeSettings: {
    defaultTargetBranch: 'main',
    onlyPreferredRepos: false,
    extraWorkspacePaths: [],
  },
  pipeSettings: {
    onlyLinkedRepo: true,
    overviewPreferFavorites: true,
  },
};

/** Persists user preferences in `${PLUGIN_DATA}/preferences.json` and keeps a recent CLI trace log. */
export class PreferencesStore {
  private readonly dataDir: string;
  private readonly filePath: string;
  private readonly cachePath: string;
  private readonly traces: CliTraceEntry[] = [];
  private memoryPrefs: DevOpsPreferences | null = null;
  private memoryCache: DevOpsCache | null = null;
  private prefsWriteChain: Promise<unknown> = Promise.resolve();
  private cacheWriteChain: Promise<unknown> = Promise.resolve();
  private writeSeq = 0;
  private traceSeq = 0;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'preferences.json');
    this.cachePath = path.join(dataDir, 'cache.json');
  }

  async load(): Promise<DevOpsPreferences> {
    if (this.memoryPrefs) return structuredClone(this.memoryPrefs);
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DevOpsPreferences>;
      const normalized: DevOpsPreferences = {
        ...DEFAULT_PREFERENCES,
        ...parsed,
        preferredRepos: Array.isArray(parsed.preferredRepos) ? parsed.preferredRepos : [],
        worklogPreset: {
          ...DEFAULT_PREFERENCES.worklogPreset,
          ...(parsed.worklogPreset ?? {}),
          extraFields: {
            ...(parsed.worklogPreset?.extraFields ?? {}),
          },
        },
        teamSettings: {
          ...DEFAULT_PREFERENCES.teamSettings,
          ...(parsed.teamSettings ?? {}),
        },
        aiModel: {
          ...DEFAULT_PREFERENCES.aiModel,
          ...(parsed.aiModel ?? {}),
          source: parsed.aiModel?.source === 'direct_api' ? 'direct_api' : 'dsh',
          dshModel: {
            ...DEFAULT_PREFERENCES.aiModel.dshModel,
            ...(parsed.aiModel?.dshModel ?? {}),
            followDefault: parsed.aiModel?.dshModel?.followDefault !== false,
            provider:
              typeof parsed.aiModel?.dshModel?.provider === 'string'
                ? parsed.aiModel.dshModel.provider.trim()
                : '',
            model: typeof parsed.aiModel?.dshModel?.model === 'string' ? parsed.aiModel.dshModel.model.trim() : '',
            reasoningEffort:
              typeof parsed.aiModel?.dshModel?.reasoningEffort === 'string'
                ? parsed.aiModel.dshModel.reasoningEffort.trim()
                : '',
          },
          autoIntervalMinutes:
            typeof parsed.aiModel?.autoIntervalMinutes === 'number' && parsed.aiModel.autoIntervalMinutes >= 0
              ? parsed.aiModel.autoIntervalMinutes
              : DEFAULT_PREFERENCES.aiModel.autoIntervalMinutes,
        },
        teamTaskDefaults: {
          ...DEFAULT_PREFERENCES.teamTaskDefaults,
          ...(parsed.teamTaskDefaults ?? {}),
          extraValues: {
            ...(parsed.teamTaskDefaults?.extraValues ?? {}),
          },
        },
        codeSettings: {
          ...DEFAULT_PREFERENCES.codeSettings,
          ...(parsed.codeSettings ?? {}),
          extraWorkspacePaths: Array.isArray(parsed.codeSettings?.extraWorkspacePaths)
            ? parsed.codeSettings.extraWorkspacePaths.map((p) => String(p).trim()).filter(Boolean)
            : [],
        },
        pipeSettings: {
          ...DEFAULT_PREFERENCES.pipeSettings,
          ...(parsed.pipeSettings ?? {}),
        },
      };
      this.memoryPrefs = normalized;
      return structuredClone(normalized);
    } catch {
      const fallback = structuredClone(DEFAULT_PREFERENCES);
      this.memoryPrefs = fallback;
      return structuredClone(fallback);
    }
  }

  async update(
    updater: (current: DevOpsPreferences) => DevOpsPreferences,
  ): Promise<DevOpsPreferences> {
    const run = async () => {
      const current = await this.load();
      const next = updater(current);
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${++this.writeSeq}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8');
      await fs.rename(tmpPath, this.filePath);
      this.memoryPrefs = structuredClone(next);
      return next;
    };
    const pending = this.prefsWriteChain.then(run, run);
    this.prefsWriteChain = pending.catch(() => {});
    return pending;
  }

  async loadCache(): Promise<DevOpsCache> {
    if (this.memoryCache) return this.memoryCache;
    try {
      const raw = await fs.readFile(this.cachePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DevOpsCache>;
      this.memoryCache = {
        auth: parsed.auth,
        tenants: parsed.tenants,
        spacesByTenant: parsed.spacesByTenant ?? {},
        storiesByKey: parsed.storiesByKey ?? {},
        itemTypesBySpace: parsed.itemTypesBySpace ?? {},
        sprintsBySpace: parsed.sprintsBySpace ?? {},
        reposByKey: parsed.reposByKey ?? {},
        pipelinesByKey: parsed.pipelinesByKey ?? {},
        pipelineRunsByKey: parsed.pipelineRunsByKey ?? {},
        overviewByKey: parsed.overviewByKey ?? {},
      };
      return this.memoryCache;
    } catch {
      this.memoryCache = {
        spacesByTenant: {},
        storiesByKey: {},
        itemTypesBySpace: {},
        sprintsBySpace: {},
        reposByKey: {},
        pipelinesByKey: {},
        pipelineRunsByKey: {},
        overviewByKey: {},
      };
      return this.memoryCache;
    }
  }

  async updateCache(updater: (current: DevOpsCache) => DevOpsCache): Promise<DevOpsCache> {
    const run = async () => {
      const current = await this.loadCache();
      const next = updater(current);
      this.memoryCache = next;
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmpPath = `${this.cachePath}.${process.pid}.${++this.writeSeq}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8');
      await fs.rename(tmpPath, this.cachePath);
      return next;
    };
    const pending = this.cacheWriteChain.then(run, run);
    this.cacheWriteChain = pending.catch(() => {});
    return pending;
  }

  async clearCache(): Promise<void> {
    await this.cacheWriteChain.catch(() => {});
    this.memoryCache = null;
    await fs.rm(this.cachePath, { force: true }).catch(() => {});
  }

  recordTrace(entry: Omit<CliTraceEntry, 'id' | 'timestamp'>): CliTraceEntry {
    this.traceSeq += 1;
    const item: CliTraceEntry = {
      id: this.traceSeq,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.traces.unshift(item);
    if (this.traces.length > 40) {
      this.traces.length = 40;
    }
    return item;
  }

  getTraces(): CliTraceEntry[] {
    return [...this.traces];
  }
}

export function maskSecretValue(secret?: string): string {
  const trimmed = (secret ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`;
}

/** Strips raw API keys before returning preferences to MCP model tools or UI snapshot payloads. */
export function redactPreferencesSecrets(prefs: DevOpsPreferences): Omit<DevOpsPreferences, 'aiModel'> & {
  aiModel: Omit<AiModelSettings, 'apiKey'> & { apiKeyConfigured: boolean; apiKeyMasked: string };
} {
  const { apiKey, ...restModel } = prefs.aiModel;
  return {
    ...prefs,
    aiModel: {
      ...restModel,
      apiKeyConfigured: Boolean(apiKey?.trim()),
      apiKeyMasked: maskSecretValue(apiKey),
    },
  };
}
