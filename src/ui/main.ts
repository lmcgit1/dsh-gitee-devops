import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { enhanceAllSelects, enhanceSelect, syncSelect } from './custom-select.js';
import {
  Activity,
  ArrowLeft,
  Building2,
  CalendarRange,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  createIcons,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Layers,
  LogOut,
  Plus,
  PlusCircle,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Terminal,
  Zap,
} from 'lucide';

const LUCIDE_ICONS = {
  Activity,
  ArrowLeft,
  Building2,
  CalendarRange,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Layers,
  LogOut,
  Plus,
  PlusCircle,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Terminal,
  Zap,
};

function renderLucideIcons() {
  createIcons({ icons: LUCIDE_ICONS, attrs: { 'stroke-width': 1.8 } });
}

interface SnapshotState {
  auth: {
    loggedIn: boolean;
    profile?: string;
    host?: string;
    tenantId?: string;
    tenantName?: string;
    rawError?: string;
  };
  preferences: {
    lastHost?: string;
    activeTenantId?: string;
    activeTenantName?: string;
    activeSpace?: { uuid: string; workspaceKey: string; name: string };
    preferredRepos: string[];
    activeRepo?: string;
    activePipelineId?: string;
    worklogPreset: {
      initialized: boolean;
      type: 'reality' | 'prospect';
      dailyHours: number;
      skipWeekend: boolean;
      submitForReview: boolean;
      extraFields: Record<string, string | number | boolean>;
    };
    teamSettings?: {
      worklogMode: 'daily' | 'weekly';
      gitOnlySelfCommits: boolean;
      aiMatchExecution?: 'direct_api' | 'chat' | 'silent';
    };
    aiModel?: {
      enabled: boolean;
      source?: 'dsh' | 'direct_api';
      dshModel?: {
        followDefault: boolean;
        provider: string;
        model: string;
        reasoningEffort: string;
      };
      baseUrl: string;
      model: string;
      autoIntervalMinutes: number;
      apiKeyConfigured: boolean;
      apiKeyMasked: string;
    };
    teamTaskDefaults: {
      defaultAssigneeCurrentUser: boolean;
      priority?: string;
      view_project?: string;
      Dropdown2?: string;
      Dropdown_task?: string;
      suoshutuandui?: string;
      suoshuchanpin?: string;
      view_project_1697623679961?: string;
      extraValues: Record<string, unknown>;
    };
    codeSettings: {
      defaultTargetBranch: string;
      onlyPreferredRepos: boolean;
      extraWorkspacePaths?: string[];
      activeWorkspacePath?: string;
    };
    pipeSettings: {
      onlyLinkedRepo: boolean;
      overviewPreferFavorites: boolean;
    };
    taskDraft?: {
      mode?: 'daily' | 'weekly';
      sprintId?: string;
      workspaceKey?: string;
      generatedAt: string;
      sourceSummary: string;
      commitFingerprint?: string;
      candidates: Array<{
        parentKey?: string;
        parentTitle?: string;
        title: string;
        startDate: string;
        endDate: string;
        workloadDays?: number;
        reason?: string;
      }>;
      activeIndex: number;
    };
    weeklyCreation?: {
      weekStart: string;
      workloadDays: number;
      keys: string[];
      updatedAt: string;
      completed?: boolean;
    };
  };
  git: {
    isGitRepo: boolean;
    repoRoot?: string;
    branch?: string;
    repoFullPath?: string;
    aheadCount?: number;
    statusLines: string[];
  };
  traces: Array<{
    id: number;
    timestamp: string;
    command: string;
    exitCode: number;
    durationMs: number;
    summary: string;
  }>;
  cachedOverview?: OverviewResponse;
}

type PageMode = 'login' | 'setup-tenant' | 'setup-space' | 'workspace';

const DEFAULT_GITEE_HOST = 'https://osc.gitee.work';
const app = new App({ name: 'Gitee DevOps', version: '0.2.1' }, {});

let state: SnapshotState | null = null;
let currentTab = 'overview';
const loadedTabs = new Set<string>(['overview']);
interface PipelineRunItem {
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

interface OverviewResponse {
  ok: boolean;
  code: {
    repoFullPath?: string;
    isGitRepo: boolean;
    workspaceName?: string;
    configuredWorkspaceCount?: number;
    branch?: string;
    targetBranch?: string;
    dirtyCount: number;
    aheadCount: number;
    currentBranchPr: { number?: string; title?: string; state?: string; url?: string } | null;
  };
  team: {
    workspaceKey?: string;
    currentSprint?: { sprintId: string; name: string; status: string; startDate?: string; endDate?: string };
    remainingDays?: number;
    myTaskCount: number;
    taskApproval: {
      totalTasks: number;
      approvedCount: number;
      checkingCount: number;
      todoCount: number;
      approvalState: 'no_tasks' | 'approved' | 'checking' | 'partial_approved' | 'todo';
    };
    taskDefaultsConfigured: boolean;
  };
  pipe: {
    pipelines: Array<{ id: string; name: string }>;
    usedAllFallback: boolean;
    activePipelineId?: string;
    runs: PipelineRunItem[];
    error?: string;
  };
}

let tenantsCache: Array<{ id: string; name: string; current: boolean }> = [];
let tenantsRequestSeq = 0;
let spacesCache: Array<{ name: string; uuid: string; workspaceKey: string; collect?: boolean }> = [];
const spacesByTenantCache = new Map<string, typeof spacesCache>();
let spacesRequestSeq = 0;
let ovRunsRequestSeq = 0;
let reposCache: Array<{ fullPath: string; name: string }> = [];
let storiesCache: Array<{ key: string; name: string; status: string }> = [];
let storiesRequestSeq = 0;
let storySearchTimer: number | undefined;
let pipelinesCache: Array<{ id: string; name: string }> = [];
let taskFieldOptionsCache: {
  currentUser?: { userId?: string; username?: string; nickname?: string };
  fields: Record<string, { key: string; name: string; options: Array<{ label: string; value: string }> }>;
} | null = null;
type WorklogMode = 'daily' | 'weekly';
type AiMatchExecutionMode = 'direct_api' | 'chat' | 'silent';
type AiModelSource = 'dsh' | 'direct_api';
interface DshModelEffort {
  id: string;
  name: string;
  description?: string;
}
interface DshModelCatalogModel {
  provider: string;
  id: string;
  name: string;
  description?: string;
  contextWindow?: number;
  reasoningEfforts: DshModelEffort[];
  defaultReasoningEffort?: string;
  noReasoning?: boolean;
}
interface DshModelCatalog {
  available: boolean;
  error: string | null;
  default: { provider: string; model: string; name?: string; reasoningEffort?: string } | null;
  providers: Array<{ id: string; name: string; models: DshModelCatalogModel[]; error?: string }>;
}
interface WeeklyDraftRow {
  checked: boolean;
  parentKey: string;
  parentTitle?: string;
  title: string;
  startDate: string;
  endDate: string;
  workloadDays: number;
  reason?: string;
}

let favoritedOnly = false;
let canMessageHost = false;
let currentPage: PageMode = 'login';
let currentWorklogMode: WorklogMode = 'daily';
let modeInitializedFromPrefs = false;
let weeklyRows: WeeklyDraftRow[] = [];
let lastAppliedDraftSig = '';
let lastAppliedWeeklySig = '';
let silentMatchSeq = 0;
let persistCodeSettings: ((overridePaths?: string[]) => Promise<void>) | null = null;
let dshModelCatalog: DshModelCatalog | null = null;
let dshModelCatalogLoading: Promise<DshModelCatalog | null> | null = null;

function getWeekBoundsStrings(): { monday: string; friday: string; today: string; effectiveEnd: string; elapsedWorkdays: number } {
  const now = new Date();
  const today = now.toLocaleDateString('sv-SE');
  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now);
  mon.setDate(now.getDate() + diffToMon);
  const fri = new Date(mon);
  fri.setDate(mon.getDate() + 4);
  const monday = mon.toLocaleDateString('sv-SE');
  const friday = fri.toLocaleDateString('sv-SE');
  const effectiveEnd = today < monday ? monday : today > friday ? friday : today;
  const elapsedWorkdays = day === 0 || day === 6 ? 5 : Math.min(5, Math.max(1, day));
  return {
    monday,
    friday,
    today,
    effectiveEnd,
    elapsedWorkdays,
  };
}

function makeDefaultWeeklyRow(workloadDays?: number): WeeklyDraftRow {
  const { monday, effectiveEnd, elapsedWorkdays } = getWeekBoundsStrings();
  return {
    checked: true,
    parentKey: '',
    title: '',
    startDate: monday,
    endDate: effectiveEnd,
    workloadDays: workloadDays ?? elapsedWorkdays,
  };
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showError(msg?: string) {
  const bannerId = currentPage === 'login'
    ? 'login-banner'
    : currentPage === 'workspace'
      ? 'banner'
      : 'setup-banner';

  ['login-banner', 'setup-banner', 'banner'].forEach((id) => {
    const el = $(id);
    if (id === bannerId && msg) {
      el.textContent = msg;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  });
}

async function callAppTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
  timeoutMs?: number,
): Promise<T> {
  const res = await app.callServerTool(
    { name, arguments: args },
    timeoutMs ? { timeout: timeoutMs } : undefined,
  );
  const sc = (res.structuredContent ?? {}) as T & { error?: string };
  if (res.isError) {
    const text = sc.error || res.content?.map((c) => ('text' in c ? c.text : '')).join('\n') || 'Tool call failed';
    const err = new Error(text) as Error & { data?: unknown };
    err.data = sc;
    throw err;
  }
  return sc;
}

function setPage(mode: PageMode) {
  currentPage = mode;
  document.getElementById('boot-shell')?.classList.add('hidden');
  $('login-page').classList.toggle('hidden', mode !== 'login');
  $('setup-page').classList.toggle('hidden', mode !== 'setup-tenant' && mode !== 'setup-space');
  $('workspace-shell').classList.toggle('hidden', mode !== 'workspace');

  if (mode === 'login') {
    const canReturn = Boolean(state?.auth.loggedIn && state?.preferences.activeSpace);
    $('btn-login-back').classList.toggle('hidden', !canReturn);
  } else if (mode === 'setup-tenant' || mode === 'setup-space') {
    const canCancel = Boolean(state?.preferences.activeSpace);
    $('btn-setup-cancel').classList.toggle('hidden', !canCancel);
    const crumb1 = $('step-crumb-1') as HTMLButtonElement;
    const crumb2 = $('step-crumb-2');
    if (mode === 'setup-tenant') {
      crumb1.className = 'pt-crumb-item active';
      crumb1.disabled = true;
      crumb1.title = '当前步骤：选择企业租户';
      crumb2.className = 'pt-crumb-item';
    } else {
      crumb1.className = 'pt-crumb-item done';
      crumb1.disabled = false;
      crumb1.title = '点击返回重选租户';
      crumb2.className = 'pt-crumb-item active';
    }
    $('setup-step-tenant').classList.toggle('hidden', mode !== 'setup-tenant');
    $('setup-step-space').classList.toggle('hidden', mode !== 'setup-space');
  }
  showError();
}

function renderTraces(traces: SnapshotState['traces']) {
  $('logs-tab-count').textContent = String(traces.length);
  $('trace-list').innerHTML = traces.length
    ? traces
        .map(
          (t) => `
      <div class="trace-item">
        <div class="row-between">
          <span class="mono strong truncate">${escapeHtml(t.command)}</span>
          <span class="${t.exitCode === 0 ? 'pt-tag-success' : 'pt-tag-danger'}">${t.exitCode} · ${t.durationMs}ms</span>
        </div>
        <div class="pt-muted truncate">${escapeHtml(t.summary)}</div>
      </div>`,
        )
        .join('')
    : '<div class="pt-muted">暂无执行记录</div>';
}

function applySnapshot(snapshot: SnapshotState, autoRoute = true) {
  state = snapshot;
  const { auth, preferences, git, traces } = snapshot;

  const tenantLabel = preferences.activeTenantName ?? preferences.activeTenantId ?? auth.tenantName ?? '未选租户';
  const spaceLabel = preferences.activeSpace?.name ?? '未选空间';
  $('ctx-tenant-label').textContent = tenantLabel;
  $('ctx-space-label').textContent = spaceLabel;

  $('auth-dot').className = auth.loggedIn ? 'pt-status-dot ok' : 'pt-status-dot';
  $('set-auth-account').textContent = auth.loggedIn
    ? `${auth.profile || 'default'} · ${auth.host || preferences.lastHost || ''}`.replace(/ · $/, '')
    : '未登录';
  $('set-auth-context').textContent = `${tenantLabel} / ${spaceLabel}`;

  const hostInput = $('login-host') as HTMLInputElement;
  if (!hostInput.value.trim()) {
    const preferredHost = preferences.lastHost?.trim() || (auth.loggedIn ? auth.host?.trim() : '');
    hostInput.value = preferredHost || DEFAULT_GITEE_HOST;
  }
  if (auth.profile) {
    ($('login-profile') as HTMLInputElement).value = auth.profile;
  }

  const activeRepo = preferences.activeRepo ?? git.repoFullPath;
  const ovRepoBadge = $('ov-repo-badge');
  ovRepoBadge.textContent = activeRepo ? activeRepo.split('/').pop() || activeRepo : '未选仓库';
  ovRepoBadge.title = activeRepo || '';

  const hasDefaults = Boolean(
    preferences.teamTaskDefaults?.priority ||
    preferences.teamTaskDefaults?.view_project ||
    preferences.teamTaskDefaults?.Dropdown_task ||
    preferences.teamTaskDefaults?.suoshutuandui,
  );
  $('ov-task-defaults-badge').textContent = hasDefaults ? '已配默认字段' : '待配默认字段';
  $('ov-task-defaults-badge').className = hasDefaults ? 'pt-tag-success' : 'pt-tag-muted';

  syncSettingsForm(preferences);
  if (!modeInitializedFromPrefs) {
    modeInitializedFromPrefs = true;
    applyWorklogModeUI(preferences.teamSettings?.worklogMode ?? 'daily', false);
  }
  renderTaskDraft(preferences.taskDraft);
  restoreWeeklyCreationState();
  renderTraces(traces);

  if (snapshot.cachedOverview?.ok && auth.loggedIn && preferences.activeSpace) {
    renderOverviewData(snapshot.cachedOverview);
  }

  if (autoRoute) {
    if (!auth.loggedIn) {
      setPage('login');
    } else if (!preferences.activeSpace) {
      openContextSetup();
    } else {
      setPage('workspace');
    }
  }
}

async function openContextSetup() {
  setPage('setup-tenant');
  await loadTenants();
}

async function openSpaceSwitchWizard() {
  const tenantId = state?.preferences.activeTenantId;
  if (!tenantId) {
    await openContextSetup();
    return;
  }
  $('setup-chosen-tenant').textContent = state?.preferences.activeTenantName ?? tenantId;
  setPage('setup-space');
  await loadSpaces(tenantId, true);
}

function showTenantsSkeleton() {
  $('setup-tenant-list').innerHTML = `
    <div class="pt-muted">正在加载企业租户...</div>
    <div class="pt-skel-card"></div>
    <div class="pt-skel-card"></div>
    <div class="pt-skel-card"></div>
  `;
}

function showSpacesSkeleton() {
  $('setup-space-list').innerHTML = `
    <div class="pt-muted">正在加载空间列表...</div>
    <div class="pt-skel-card"></div>
    <div class="pt-skel-card"></div>
    <div class="pt-skel-card"></div>
  `;
}

function renderSpaceSetupList() {
  const keyword = ($('setup-space-search') as HTMLInputElement).value.trim().toLowerCase();
  const activeUuid = state?.preferences.activeSpace?.uuid;
  const activeKey = state?.preferences.activeSpace?.workspaceKey;
  const filtered = spacesCache.filter(
    (s) =>
      !keyword ||
      s.name.toLowerCase().includes(keyword) ||
      s.workspaceKey.toLowerCase().includes(keyword) ||
      s.uuid.toLowerCase().includes(keyword),
  );

  const collectedOnly = ($('setup-space-collected-only') as HTMLInputElement).checked;
  const listEl = $('setup-space-list');
  listEl.innerHTML = filtered.length
    ? filtered
        .map((s) => {
          const idx = spacesCache.indexOf(s);
          const selected = Boolean((activeUuid && s.uuid === activeUuid) || (activeKey && s.workspaceKey === activeKey));
          const starIcon = s.collect ? '<i data-lucide="star" class="icon-xs"></i>' : '';
          return `
            <button class="choice-card ${selected ? 'selected' : ''}" data-space-idx="${idx}">
              <div class="choice-left">
                <span class="radio-dot"></span>
                <div class="min-w-0">
                  <div class="row gap-xs strong truncate">${starIcon}<span class="truncate">${escapeHtml(s.name)}</span></div>
                  <div class="choice-tags">
                    <span class="pt-tag-muted mono">Team: ${escapeHtml(s.workspaceKey || '-')}</span>
                    <span class="pt-tag-muted mono">Pipe: ${escapeHtml(s.uuid || '-')}</span>
                  </div>
                </div>
              </div>
              <span class="choice-arrow row gap-xs">
                <span>${selected ? '当前' : '进入'}</span>
                <i data-lucide="chevron-right" class="icon-xs"></i>
              </span>
            </button>`;
        })
        .join('')
    : collectedOnly
      ? `<div class="pt-muted">暂无收藏的空间，可取消勾选「仅已收藏」查看全部空间</div>`
      : '<div class="pt-muted">未找到匹配的工作空间</div>';

  renderLucideIcons();

  listEl.querySelectorAll<HTMLButtonElement>('[data-space-idx]').forEach((btn) => {
    btn.onclick = async () => {
      const space = spacesCache[Number(btn.dataset.spaceIdx)];
      if (!space) return;
      const res = await callAppTool<{ preferences: SnapshotState['preferences'] }>('app_select_space', space);
      if (state && res.preferences) {
        applySnapshot({ ...state, preferences: res.preferences }, false);
      }
      loadedTabs.clear();
      storiesCache = [];
      pipelinesCache = [];
      reposCache = [];
      setPage('workspace');
      await refreshDomainData(true);
    };
  });
}

function renderTenantSetupList() {
  const activeTenantId = state?.preferences.activeTenantId;
  const currentTenant = (activeTenantId ? tenantsCache.find((t) => t.id === activeTenantId) : undefined)
    ?? tenantsCache.find((t) => t.current)
    ?? tenantsCache[0];
  $('setup-chosen-tenant').textContent = state?.preferences.activeTenantName ?? currentTenant?.name ?? '当前租户';

  const listEl = $('setup-tenant-list');
  listEl.innerHTML = tenantsCache.length
    ? tenantsCache
        .map((t) => {
          const isCurrent = activeTenantId ? t.id === activeTenantId : t.current;
          return `
            <button class="choice-card ${isCurrent ? 'selected' : ''}" data-tenant-id="${escapeHtml(t.id)}" data-tenant-name="${escapeHtml(t.name)}">
              <div class="choice-left">
                <span class="radio-dot"></span>
                <div class="min-w-0">
                  <div class="strong truncate">${escapeHtml(t.name)}</div>
                  <div class="choice-tags">
                    <span class="pt-tag-muted mono">${escapeHtml(t.id)}</span>
                  </div>
                </div>
              </div>
              <span class="choice-arrow row gap-xs">
                <span>${isCurrent ? '当前 · 下一步' : '选择'}</span>
                <i data-lucide="chevron-right" class="icon-xs"></i>
              </span>
            </button>`;
        })
        .join('')
    : '<div class="pt-muted">当前账号未关联企业租户</div>';

  renderLucideIcons();

  listEl.querySelectorAll<HTMLButtonElement>('[data-tenant-id]').forEach((btn) => {
    btn.onclick = async () => {
      const tenantId = btn.dataset.tenantId!;
      const tenantName = btn.dataset.tenantName || tenantId;
      const alreadyActive = state?.preferences.activeTenantId === tenantId
        && tenantsCache.some((t) => t.id === tenantId && t.current);

      $('setup-chosen-tenant').textContent = tenantName;
      setPage('setup-space');

      const cacheKey = `${tenantId}:${($('setup-space-collected-only') as HTMLInputElement).checked ? '1' : '0'}`;
      const cached = spacesByTenantCache.get(cacheKey);
      if (cached) {
        spacesCache = cached;
        renderSpaceSetupList();
      } else {
        spacesCache = [];
        showSpacesSkeleton();
      }

      if (!alreadyActive) {
        try {
          const sw = await callAppTool<{ preferences: SnapshotState['preferences'] }>('app_switch_tenant', {
            tenantId,
            tenantName,
          });
          if (state && sw.preferences) {
            state = { ...state, preferences: sw.preferences };
          }
          tenantsCache = tenantsCache.map((t) => ({ ...t, current: t.id === tenantId }));
        } catch (err) {
          showError((err as Error).message);
          return;
        }
      }

      await loadSpaces(tenantId, false);
    };
  });
}

async function loadTenants(forceRefresh = false) {
  if (tenantsCache.length === 0 || forceRefresh) {
    showTenantsSkeleton();
  }
  const reqId = ++tenantsRequestSeq;
  try {
    const res = await callAppTool<{ tenants: typeof tenantsCache }>('app_list_tenants', { forceRefresh });
    if (reqId !== tenantsRequestSeq) return;
    tenantsCache = res.tenants ?? [];
    renderTenantSetupList();
  } catch (err) {
    if (reqId !== tenantsRequestSeq) return;
    showError((err as Error).message);
    if (tenantsCache.length === 0) {
      $('setup-tenant-list').innerHTML = '<div class="pt-muted">加载租户失败，请点击右上角刷新重试</div>';
    }
  }
}

async function loadSpaces(tenantIdOverride?: string, showLoadingOnUncached = false, forceRefresh = false) {
  const collectedOnly = ($('setup-space-collected-only') as HTMLInputElement).checked;
  const activeTenant = tenantIdOverride || state?.preferences.activeTenantId;
  const cacheKey = activeTenant ? `${activeTenant}:${collectedOnly ? '1' : '0'}` : '';
  const cached = !forceRefresh && cacheKey ? spacesByTenantCache.get(cacheKey) : undefined;

  if (cached && showLoadingOnUncached) {
    spacesCache = cached;
    renderSpaceSetupList();
  } else if (forceRefresh || showLoadingOnUncached || spacesCache.length === 0) {
    showSpacesSkeleton();
  }

  const reqId = ++spacesRequestSeq;
  try {
    const res = await callAppTool<{
      spaces: typeof spacesCache;
      fallbackToAll?: boolean;
      warning?: string;
    }>('app_list_spaces', { collectedOnly, forceRefresh });
    if (reqId !== spacesRequestSeq) return;
    spacesCache = res.spaces ?? [];
    if (res.fallbackToAll) {
      ($('setup-space-collected-only') as HTMLInputElement).checked = false;
    }
    const effectiveKey = activeTenant ? `${activeTenant}:${res.fallbackToAll ? '0' : (collectedOnly ? '1' : '0')}` : '';
    if (effectiveKey) {
      spacesByTenantCache.set(effectiveKey, spacesCache);
    }

    renderSpaceSetupList();
  } catch (err) {
    if (reqId !== spacesRequestSeq) return;
    showError((err as Error).message);
    if (spacesCache.length === 0) {
      $('setup-space-list').innerHTML = '<div class="pt-muted">加载空间失败，请重试</div>';
    }
  }
}

async function loadRepos(forceRefresh = false) {
  try {
    const res = await callAppTool<{ repos: typeof reposCache }>('app_list_repos', {
      type: favoritedOnly ? 'favorited' : 'all',
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    reposCache = res.repos ?? [];
    const activeRepo = state?.preferences.activeRepo ?? state?.git.repoFullPath;
    const settingsRepoSel = $('set-code-repo') as HTMLSelectElement;
    settingsRepoSel.innerHTML = `<option value="">跟随当前 Git 工作区</option>${reposCache
      .map((r) => `<option value="${escapeHtml(r.fullPath)}" ${r.fullPath === activeRepo ? 'selected' : ''}>${escapeHtml(r.fullPath)}</option>`)
      .join('')}`;
    syncSelect(settingsRepoSel);
    updateStarButton();
  } catch (err) {
    showError((err as Error).message);
  }
}

interface CodeWorkspaceSummary {
  repoRoot: string;
  name: string;
  branch?: string;
  branches?: string[];
  targetBranches?: string[];
  sameBranch?: boolean;
  originUrl?: string;
  repoFullPath?: string;
  targetBranch: string;
  dirtyCount: number;
  aheadCount: number;
  statusLines: string[];
  aheadCommits: string[];
  recentCommits: string[];
  diffStat?: string;
  diffExcerpt?: string;
  currentBranchPr?: { number?: string; title?: string; state?: string; url?: string } | null;
}

let activeCodeWorkspace: CodeWorkspaceSummary | null = null;

function getSelectedTargetBranch(): string {
  const el = $('pr-target-branch') as HTMLSelectElement;
  return el?.value?.trim() || state?.preferences.codeSettings?.defaultTargetBranch || 'main';
}

function setTargetBranchOptions(branches: string[], selectedBranch: string) {
  const targetSel = $('pr-target-branch') as HTMLSelectElement;
  const list = Array.from(new Set([selectedBranch, ...branches].filter(Boolean)));
  targetSel.innerHTML = list
    .map((b) => `<option value="${escapeHtml(b)}" ${b === selectedBranch ? 'selected' : ''}>${escapeHtml(b)}</option>`)
    .join('');
  targetSel.value = selectedBranch;
  syncSelect(targetSel);
}

function syncPrStoryOptions() {
  const prStorySel = $('pr-story-select') as HTMLSelectElement;
  if (!prStorySel) return;
  const prev = prStorySel.value;
  prStorySel.innerHTML = [
    '<option value="">不关联迭代 Story</option>',
    ...storiesCache.map(
      (s) =>
        `<option value="${escapeHtml(s.key)}" data-sub="${escapeHtml(`${s.key} · ${s.status}`)}" ${
          s.key === prev ? 'selected' : ''
        }>${escapeHtml(s.name)}</option>`,
    ),
  ].join('');
  syncSelect(prStorySel);
}

function updateCodeModeUI(active: CodeWorkspaceSummary | null) {
  const genBtn = $('btn-generate-pr-draft') as HTMLButtonElement;
  const submitBtn = $('btn-submit-auto-pr') as HTMLButtonElement;
  if (!active) {
    genBtn.disabled = true;
    submitBtn.disabled = true;
    return;
  }

  const sameBranch = Boolean(active.sameBranch ?? (active.branch && active.branch === active.targetBranch));
  const pushEnabled = sameBranch ? ($('pr-push-same-branch') as HTMLInputElement).checked : true;

  $('pr-story-field').classList.toggle('hidden', sameBranch);
  $('pr-title-wrap').classList.toggle('hidden', sameBranch);
  $('pr-body-wrap').classList.toggle('hidden', sameBranch);
  $('pr-remove-source-wrap').classList.toggle('hidden', sameBranch);
  $('pr-push-switch-wrap').classList.toggle('hidden', !sameBranch);

  const cleanNote = $('pr-commit-clean-note');
  if (sameBranch && active.dirtyCount === 0) {
    cleanNote.textContent = active.aheadCount > 0
      ? `工作区干净，已有 ${active.aheadCount} 个本地提交；开启「同时推送到远端」即可直接推送。`
      : '当前工作区干净，且暂无待提交或待推送的变更。';
    cleanNote.classList.remove('hidden');
  } else {
    cleanNote.classList.add('hidden');
  }

  $('pr-card2-title').textContent = sameBranch ? 'AI 一键提交 Commit' : 'AI 智能创建 PR';
  $('pr-draft-btn-label').textContent = sameBranch ? 'AI 生成 Commit Message' : 'AI 生成 Commit 与 PR 草稿';
  $('pr-draft-source-hint').textContent = sameBranch
    ? '生成符合规范的一句话提交信息，按需开启推送开关执行提交'
    : '先预览确认提交清单与内容，再推送到远端创建 PR';
  $('pr-submit-btn-label').textContent = sameBranch
    ? pushEnabled
      ? '提交 Commit 并推送'
      : '一键提交 Commit'
    : '确认推送并创建 PR';

  if (sameBranch) {
    genBtn.disabled = active.dirtyCount === 0;
    submitBtn.disabled = active.dirtyCount === 0 && !(pushEnabled && active.aheadCount > 0);
  } else {
    genBtn.disabled = active.dirtyCount === 0 && active.aheadCount === 0;
    submitBtn.disabled = active.dirtyCount === 0 && active.aheadCount === 0;
  }
}

function renderCodeWorkspace(
  localWorkspaces: Array<{
    repoRoot: string;
    name: string;
    repoFullPath?: string;
    branch?: string;
    dirtyCount: number;
    aheadCount: number;
  }>,
  active: CodeWorkspaceSummary | null,
) {
  activeCodeWorkspace = active;
  const localSel = $('select-local-repo') as HTMLSelectElement;
  localSel.innerHTML = localWorkspaces.length
    ? localWorkspaces
        .map(
          (w) =>
            `<option value="${escapeHtml(w.repoRoot)}" data-sub="${escapeHtml(`${w.branch || '-'} · ${w.repoRoot}`)}" ${
              active?.repoRoot === w.repoRoot ? 'selected' : ''
            }>${escapeHtml(w.name)}</option>`,
        )
        .join('')
    : '<option value="">未检测到本地 Git 仓库</option>';
  syncSelect(localSel);

  const branchSel = $('select-local-branch') as HTMLSelectElement;
  const localBranches = active?.branches?.length
    ? active.branches
    : active?.branch
      ? [active.branch]
      : [];
  branchSel.innerHTML = localBranches.length
    ? localBranches
        .map((b) => `<option value="${escapeHtml(b)}" ${b === active?.branch ? 'selected' : ''}>${escapeHtml(b)}</option>`)
        .join('')
    : '<option value="">暂无分支</option>';
  branchSel.disabled = localBranches.length === 0;
  syncSelect(branchSel);

  const defaultTarget = state?.preferences.codeSettings?.defaultTargetBranch || 'main';
  setTargetBranchOptions(active?.targetBranches ?? [defaultTarget], active?.targetBranch || defaultTarget);

  const emptyHint = $('code-ws-empty-hint');
  const statusBar = $('code-ws-status-bar');
  const commitWrap = $('pr-commit-wrap');
  const sameBranchWarn = $('code-same-branch-warn');
  const remoteBadge = $('code-remote-badge');

  if (!active) {
    emptyHint.classList.remove('hidden');
    statusBar.classList.add('hidden');
    commitWrap.classList.add('hidden');
    sameBranchWarn.classList.add('hidden');
    remoteBadge.classList.add('hidden');
    updateCodeModeUI(null);
    updateStarButton();
    return;
  }

  emptyHint.classList.add('hidden');
  statusBar.classList.remove('hidden');
  $('code-branch-badge').textContent = active.branch || 'detached';
  $('code-target-badge').textContent = active.targetBranch || 'main';
  if (active.repoFullPath) {
    remoteBadge.textContent = active.repoFullPath;
    remoteBadge.classList.remove('hidden');
  } else {
    remoteBadge.textContent = '';
    remoteBadge.classList.add('hidden');
  }

  const sameBranch = Boolean(active.sameBranch ?? (active.branch && active.branch === active.targetBranch));
  if (sameBranch) {
    $('code-same-branch-name').textContent = active.branch || '';
    sameBranchWarn.classList.remove('hidden');
  } else {
    sameBranchWarn.classList.add('hidden');
  }

  const badges: string[] = [];
  badges.push(
    active.dirtyCount > 0
      ? `<span class="pt-tag-accent">未提交 ${active.dirtyCount} 项</span>`
      : '<span class="pt-tag-success">工作区干净</span>',
  );
  badges.push(
    active.aheadCount > 0
      ? `<span class="pt-tag-accent">待合入 ${active.aheadCount} 个提交</span>`
      : '<span class="pt-tag-muted">无额外提交</span>',
  );
  $('code-ws-badges').innerHTML = badges.join('');

  if (active.dirtyCount > 0) {
    commitWrap.classList.remove('hidden');
    $('pr-commit-label').textContent = sameBranch
      ? `Commit Message（检测到 ${active.dirtyCount} 项未提交改动）`
      : `Commit Message（检测到 ${active.dirtyCount} 项未提交改动，推送前统一提交）`;
  } else {
    commitWrap.classList.add('hidden');
  }

  updateCodeModeUI(active);

  const previewParts: string[] = [];
  if (active.statusLines.length > 0) {
    previewParts.push(`工作区改动 (${active.statusLines.length}):\n${active.statusLines.slice(0, 12).join('\n')}`);
  }
  if (active.aheadCommits.length > 0) {
    previewParts.push(`待合入提交 (${active.aheadCommits.length}):\n${active.aheadCommits.slice(0, 8).join('\n')}`);
  }
  const previewEl = $('code-diff-preview');
  if (previewParts.length > 0) {
    previewEl.textContent = previewParts.join('\n\n');
    previewEl.classList.remove('hidden');
  } else {
    previewEl.textContent = '';
    previewEl.classList.add('hidden');
  }

  const existingEl = $('code-existing-pr-banner');
  if (active.currentBranchPr?.number || active.currentBranchPr?.title) {
    const pr = active.currentBranchPr;
    const linkHtml = pr.url
      ? `<a class="pt-pr-link" href="${escapeHtml(pr.url)}" target="_blank" rel="noopener">打开 PR</a>`
      : '';
    existingEl.innerHTML = `
      <span>当前分支已有开启中 PR <strong>#${escapeHtml(pr.number || '')}</strong> · ${escapeHtml(pr.title || '')}</span>
      <div class="row gap-xs">${linkHtml}</div>
    `;
    existingEl.classList.remove('hidden');
  } else {
    existingEl.innerHTML = '';
    existingEl.classList.add('hidden');
  }

  updateStarButton();
}

async function loadCodeWorkspace(overridePath?: string, syncOverviewAndPipe = false) {
  try {
    const targetBranch = getSelectedTargetBranch();
    const res = await callAppTool<{
      localWorkspaces: Array<{
        repoRoot: string;
        name: string;
        repoFullPath?: string;
        branch?: string;
        dirtyCount: number;
        aheadCount: number;
      }>;
      activeWorkspace: CodeWorkspaceSummary | null;
    }>('app_inspect_code_workspace', {
      workspacePath: overridePath ?? (($('select-local-repo') as HTMLSelectElement)?.value || undefined),
      targetBranch,
    });
    renderCodeWorkspace(res.localWorkspaces ?? [], res.activeWorkspace ?? null);
    if (syncOverviewAndPipe && res.activeWorkspace?.repoFullPath) {
      await refreshState(false);
      void loadOverview();
      if (($('ci-linked-only') as HTMLInputElement).checked) {
        void loadPipelines();
      }
    }
  } catch (err) {
    showError((err as Error).message);
  }
}

function updateStarButton() {
  const starBtn = $('btn-toggle-star');
  const active = activeCodeWorkspace?.repoFullPath || state?.preferences.activeRepo || '';
  if (!active) {
    starBtn.classList.add('hidden');
    return;
  }
  starBtn.classList.remove('hidden');
  const starred = Boolean(state?.preferences.preferredRepos.includes(active));
  $('repo-star-label').textContent = starred ? '已收藏' : '收藏仓库';
}

async function loadSprintsAndStories(forceRefresh = false) {
  const key = state?.preferences.activeSpace?.workspaceKey;
  if (!key) return;
  try {
    const spRes = await callAppTool<{
      sprints: Array<{ sprintId: string; name: string; status: string; startDate?: string; endDate?: string }>;
    }>('app_list_sprints', {
      workspaceKey: key,
      includeCompleted: false,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    const sprints = spRes.sprints ?? [];
    const nowMs = Date.now();
    const matched =
      sprints.find((s) => {
        if (!s.startDate || !s.endDate) return false;
        const st = Date.parse(s.startDate);
        const en = Date.parse(s.endDate);
        return !Number.isNaN(st) && !Number.isNaN(en) && st <= nowMs && nowMs <= en;
      }) ?? sprints.find((s) => s.status === 'active');

    const spSel = $('select-sprint') as HTMLSelectElement;
    spSel.innerHTML = sprints.length
      ? sprints
          .map((s) => {
            const range = s.startDate && s.endDate
              ? `${formatShortDate(s.startDate)} ~ ${formatShortDate(s.endDate)}`
              : s.status;
            const selected = matched ? s.sprintId === matched.sprintId : false;
            return `<option value="${escapeHtml(s.sprintId)}" data-sub="${escapeHtml(range)}" ${selected ? 'selected' : ''}>${escapeHtml(s.name)}</option>`;
          })
          .join('')
      : '<option value="">无进行中迭代</option>';
    await loadStories(spSel.value || undefined, forceRefresh);
  } catch (err) {
    showError((err as Error).message);
  }
}

async function loadStories(sprintId?: string, forceRefresh = false) {
  const key = state?.preferences.activeSpace?.workspaceKey;
  if (!key) return;
  const reqId = ++storiesRequestSeq;
  const keyword = ($('story-search') as HTMLInputElement).value.trim() || undefined;

  const sel = $('select-story') as HTMLSelectElement;
  const weeklySelects = Array.from(
    $('weekly-task-list')?.querySelectorAll<HTMLSelectElement>('select.weekly-story-select') ?? [],
  );
  $('story-loading-tag').classList.remove('hidden');
  sel.disabled = true;
  sel.innerHTML = '<option value="">正在加载 Story 列表...</option>';
  syncSelect(sel);
  $('new-task-parent-badge').textContent = '加载 Story 中...';
  weeklySelects.forEach((wSel) => {
    wSel.disabled = true;
    wSel.innerHTML = '<option value="">正在加载 Story 列表...</option>';
    syncSelect(wSel);
  });

  try {
    const res = await callAppTool<{ stories: typeof storiesCache }>('app_list_stories', {
      workspaceKey: key,
      sprintId: sprintId || undefined,
      keyword,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    if (reqId !== storiesRequestSeq) return;

    storiesCache = res.stories ?? [];
    sel.innerHTML = storiesCache.length
      ? storiesCache
          .map((s) => `<option value="${escapeHtml(s.key)}" data-sub="${escapeHtml(`${s.key} · ${s.status}`)}">${escapeHtml(s.name)}</option>`)
          .join('')
      : '<option value="">未找到 Story</option>';
    const activeDraft = state?.preferences.taskDraft;
    const activeCandidate = activeDraft?.candidates?.[activeDraft.activeIndex ?? 0];
    if (activeCandidate?.parentKey) {
      const matched = storiesCache.find((s) => s.key.toLowerCase() === activeCandidate.parentKey!.toLowerCase());
      if (matched) {
        sel.value = matched.key;
      } else {
        const opt = document.createElement('option');
        opt.value = activeCandidate.parentKey;
        opt.textContent = activeCandidate.parentTitle
          ? `${activeCandidate.parentTitle} (${activeCandidate.parentKey})`
          : activeCandidate.parentKey;
        opt.selected = true;
        sel.prepend(opt);
        sel.value = activeCandidate.parentKey;
      }
    }
    sel.disabled = false;
    syncSelect(sel);
    const chosenKey = sel.value;
    $('new-task-parent-badge').textContent = chosenKey ? `挂载于 ${chosenKey}` : '未选 Story';
    weeklySelects.forEach((wSel) => {
      wSel.disabled = false;
    });
    populateWeeklyStorySelects();
    syncPrStoryOptions();
  } catch (err) {
    if (reqId !== storiesRequestSeq) return;
    sel.disabled = false;
    sel.innerHTML = '<option value="">加载失败，请切换迭代重试</option>';
    syncSelect(sel);
    $('new-task-parent-badge').textContent = '加载失败';
    weeklySelects.forEach((wSel) => {
      wSel.disabled = false;
    });
    populateWeeklyStorySelects();
    showError((err as Error).message);
  } finally {
    if (reqId === storiesRequestSeq) {
      $('story-loading-tag').classList.add('hidden');
    }
  }
}

function buildStoryOptionsHtml(selectedKey = '', selectedTitle = ''): string {
  const placeholder = '<option value="">请选择归属 Story...</option>';
  const matchedInCache = selectedKey
    ? storiesCache.find((s) => s.key.toLowerCase() === selectedKey.toLowerCase())
    : undefined;
  const normalizedSelected = matchedInCache?.key ?? selectedKey;
  const fallbackOption =
    normalizedSelected && !matchedInCache
      ? `<option value="${escapeHtml(normalizedSelected)}" selected>${escapeHtml(
          selectedTitle ? `${selectedTitle} (${normalizedSelected})` : normalizedSelected,
        )}</option>`
      : '';
  const opts = storiesCache
    .map(
      (s) =>
        `<option value="${escapeHtml(s.key)}" data-sub="${escapeHtml(`${s.key} · ${s.status}`)}" ${
          s.key === normalizedSelected ? 'selected' : ''
        }>${escapeHtml(s.name)}</option>`,
    )
    .join('');
  return placeholder + fallbackOption + opts;
}

function populateWeeklyStorySelects() {
  const listEl = $('weekly-task-list');
  if (!listEl) return;
  listEl.querySelectorAll<HTMLElement>('.pt-weekly-item').forEach((cardEl, idx) => {
    const sel = cardEl.querySelector<HTMLSelectElement>('select.weekly-story-select');
    if (!sel) return;
    const row = weeklyRows[idx];
    const selectedKey = row?.parentKey ?? sel.value ?? '';
    const matched = selectedKey
      ? storiesCache.find((s) => s.key.toLowerCase() === selectedKey.toLowerCase())
      : undefined;
    if (matched && row) {
      row.parentKey = matched.key;
      row.parentTitle = matched.name;
    }
    sel.innerHTML = buildStoryOptionsHtml(row?.parentKey ?? selectedKey, row?.parentTitle);
    const effectiveKey = row?.parentKey ?? selectedKey;
    if (effectiveKey && Array.from(sel.options).some((o) => o.value === effectiveKey)) {
      sel.value = effectiveKey;
    }
    cardEl.classList.toggle('needs-story', Boolean(row?.checked && !effectiveKey));
    syncSelect(sel);
  });
}

function updateWeeklySummaryBar() {
  const { elapsedWorkdays } = getWeekBoundsStrings();
  const checkedRows = weeklyRows.filter((r) => r.checked);
  const totalDays = checkedRows.reduce((sum, r) => sum + (Number.isFinite(r.workloadDays) ? r.workloadDays : 0), 0);
  const formatted = Number(totalDays.toFixed(1)).toString();
  const badge = $('weekly-total-badge');
  const targetNote = elapsedWorkdays < 5 ? `（本周第 ${elapsedWorkdays} 个工作日）` : '';
  badge.textContent = `已选 ${checkedRows.length} 条 · 合计 ${formatted} / 5 人天${targetNote}`;
  if (checkedRows.length === 0 || totalDays <= 0) {
    badge.className = 'pt-tag-muted mono';
  } else if (Math.abs(totalDays - 5) < 0.01) {
    badge.className = 'pt-tag-success mono';
  } else if (elapsedWorkdays < 5 && Math.abs(totalDays - elapsedWorkdays) < 0.01) {
    badge.className = 'pt-tag-accent mono';
  } else {
    badge.className = 'pt-tag-warn mono';
  }
  const submitBtn = $('btn-create-weekly-tasks') as HTMLButtonElement;
  submitBtn.disabled = checkedRows.length === 0;
  $('weekly-submit-label').textContent = `一键创建已选 ${checkedRows.length} 条并提交核对`;
}

function renderWeeklyRows() {
  if (weeklyRows.length === 0) {
    if (getCurrentWeeklyCreation()) return;
    weeklyRows = [makeDefaultWeeklyRow(5)];
  }
  const listEl = $('weekly-task-list');
  const canDelete = weeklyRows.length > 1;
  listEl.innerHTML = weeklyRows
    .map(
      (row, idx) => `
      <div class="pt-weekly-item ${row.checked ? '' : 'is-unchecked'} ${row.checked && !row.parentKey ? 'needs-story' : ''}" data-weekly-idx="${idx}">
        <div class="pt-weekly-item-top">
          <label class="pt-weekly-check">
            <input type="checkbox" class="weekly-check-input" ${row.checked ? 'checked' : ''} />
            <span>Task ${idx + 1}</span>
          </label>
          <div class="pt-weekly-story-wrap">
            <select class="weekly-story-select" data-searchable="true">
              ${buildStoryOptionsHtml(row.parentKey, row.parentTitle)}
            </select>
          </div>
          ${
            canDelete
              ? `<button type="button" class="pt-pill-btn weekly-remove-btn" title="移除此条">×</button>`
              : ''
          }
        </div>
        <label class="field">
          <span class="field-label">Task 标题 *</span>
          <input type="text" class="weekly-title-input" value="${escapeHtml(row.title)}" placeholder="填写本条 Task 完成的工作内容" />
        </label>
        <div class="grid-3">
          <label class="field">
            <span class="field-label">开始日期</span>
            <input type="date" class="weekly-start-input" value="${escapeHtml(row.startDate)}" />
          </label>
          <label class="field">
            <span class="field-label">结束日期</span>
            <input type="date" class="weekly-end-input" value="${escapeHtml(row.endDate)}" />
          </label>
          <label class="field">
            <span class="field-label">人天</span>
            <input type="number" class="weekly-workload-input" step="0.5" min="0.5" value="${row.workloadDays}" />
          </label>
        </div>
        ${row.reason ? `<div class="pt-muted">${escapeHtml(row.reason)}</div>` : ''}
      </div>`,
    )
    .join('');

  listEl.querySelectorAll<HTMLElement>('.pt-weekly-item').forEach((cardEl, idx) => {
    const checkInput = cardEl.querySelector<HTMLInputElement>('.weekly-check-input')!;
    const storySel = cardEl.querySelector<HTMLSelectElement>('select.weekly-story-select')!;
    const titleInput = cardEl.querySelector<HTMLInputElement>('.weekly-title-input')!;
    const startInput = cardEl.querySelector<HTMLInputElement>('.weekly-start-input')!;
    const endInput = cardEl.querySelector<HTMLInputElement>('.weekly-end-input')!;
    const workloadInput = cardEl.querySelector<HTMLInputElement>('.weekly-workload-input')!;
    const rmBtn = cardEl.querySelector<HTMLButtonElement>('.weekly-remove-btn');

    enhanceSelect(storySel);
    if (weeklyRows[idx].parentKey && Array.from(storySel.options).some((o) => o.value === weeklyRows[idx].parentKey)) {
      storySel.value = weeklyRows[idx].parentKey;
      syncSelect(storySel);
    }

    checkInput.onchange = () => {
      weeklyRows[idx].checked = checkInput.checked;
      cardEl.classList.toggle('is-unchecked', !checkInput.checked);
      cardEl.classList.toggle('needs-story', checkInput.checked && !weeklyRows[idx].parentKey);
      updateWeeklySummaryBar();
    };
    storySel.onchange = () => {
      weeklyRows[idx].parentKey = storySel.value;
      cardEl.classList.toggle('needs-story', weeklyRows[idx].checked && !storySel.value);
    };
    titleInput.oninput = () => {
      weeklyRows[idx].title = titleInput.value;
    };
    startInput.onchange = () => {
      weeklyRows[idx].startDate = startInput.value;
    };
    endInput.onchange = () => {
      weeklyRows[idx].endDate = endInput.value;
    };
    workloadInput.oninput = () => {
      const val = Number(workloadInput.value);
      weeklyRows[idx].workloadDays = Number.isFinite(val) && val > 0 ? val : 0.5;
      updateWeeklySummaryBar();
    };
    if (rmBtn) {
      rmBtn.onclick = () => {
        weeklyRows.splice(idx, 1);
        renderWeeklyRows();
      };
    }
  });

  updateWeeklySummaryBar();
}

type WeeklyCreationState = NonNullable<SnapshotState['preferences']['weeklyCreation']>;

function getCurrentWeeklyCreation(): WeeklyCreationState | null {
  const record = state?.preferences.weeklyCreation;
  if (!record) return null;
  const { monday } = getWeekBoundsStrings();
  if (record.weekStart !== monday) return null;
  if (!Array.isArray(record.keys) || record.keys.length === 0) return null;
  return record;
}

function formatWorkloadDays(value: number): string {
  return Number(value.toFixed(2)).toString();
}

function showWeeklyCompletion(
  record: WeeklyCreationState,
  warning = '',
  failedCount = 0,
  scroll = false,
): void {
  weeklyRows = [];
  $('weekly-edit-card').classList.add('hidden');
  const card = $('weekly-created-card');
  card.classList.remove('hidden');
  const workload = Number.isFinite(record.workloadDays) ? record.workloadDays : 0;
  const completed = workload >= 5;
  const badge = $('weekly-created-badge');
  badge.textContent = `本周已录入 ${formatWorkloadDays(workload)} / 5 人天`;
  badge.className = completed ? 'pt-tag-success mono' : 'pt-tag-accent mono';
  const summary = completed
    ? `本周工时已录满，共创建 ${record.keys.length} 条 Task。`
    : `本周已创建 ${record.keys.length} 条 Task，还差 ${formatWorkloadDays(Math.max(0, 5 - workload))} 人天。`;
  const warningText = failedCount > 0 || warning
    ? ` ${failedCount > 0 ? `${failedCount} 条后续处理失败，请在 Gitee Team 中检查。` : warning}`
    : '';
  $('weekly-created-summary').textContent = `${summary}${warningText}`;
  $('weekly-created-keys').innerHTML = record.keys.length
    ? record.keys.map((key) => `<span class="pt-tag-muted mono">${escapeHtml(key)}</span>`).join('')
    : '<span class="pt-muted">未返回 Task 编号</span>';
  const copyBtn = $('btn-copy-weekly-keys') as HTMLButtonElement;
  copyBtn.onclick = () => void copyTextWithFeedback(record.keys.join(', '), copyBtn);
  $('weekly-batch-result').textContent = '';
  renderLucideIcons();
  if (scroll) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function showWeeklyEditor(): void {
  $('weekly-created-card').classList.add('hidden');
  $('weekly-edit-card').classList.remove('hidden');
}

function restoreWeeklyCreationState(): void {
  if (currentWorklogMode !== 'weekly') return;
  if (state?.preferences.taskDraft) return;
  if (weeklyRows.length > 0) return;
  const record = getCurrentWeeklyCreation();
  if (!record) return;
  showWeeklyCompletion(record);
}

function startWeeklySupplement(): void {
  showWeeklyEditor();
  const { effectiveEnd } = getWeekBoundsStrings();
  weeklyRows = [{
    checked: true,
    parentKey: '',
    title: '',
    startDate: effectiveEnd,
    endDate: effectiveEnd,
    workloadDays: 1,
  }];
  lastAppliedWeeklySig = '';
  $('weekly-draft-bar').classList.add('hidden');
  $('weekly-batch-result').textContent = '';
  renderWeeklyRows();
  $('weekly-edit-card').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function applyWorklogModeUI(mode: WorklogMode, persist = false) {
  currentWorklogMode = mode;
  $('btn-mode-daily').classList.toggle('active', mode === 'daily');
  $('btn-mode-weekly').classList.toggle('active', mode === 'weekly');

  const isWeekly = mode === 'weekly';
  $('team-step1-title').textContent = isWeekly ? '选择迭代' : '选择迭代与 Story';
  $('agent-match-label').textContent = isWeekly ? 'AI 识别本周工作' : 'AI 识别今日工作';
  $('team-story-search-wrap').classList.toggle('hidden', isWeekly);
  $('team-story-select-wrap').classList.toggle('hidden', isWeekly);
  $('team-step1-row').classList.toggle('grid-2', !isWeekly);
  $('team-daily-panel').classList.toggle('hidden', isWeekly);
  $('team-weekly-panel').classList.toggle('hidden', !isWeekly);

  if (isWeekly) {
    renderWeeklyRows();
    restoreWeeklyCreationState();
  }

  if (persist) {
    const modeSel = $('set-team-worklog-mode') as HTMLSelectElement;
    modeSel.value = mode;
    syncSelect(modeSel);
    const gitOnlySelfCommits = ($('set-team-git-self-only') as HTMLInputElement).checked;
    const aiMatchExecution = (($('set-team-ai-exec') as HTMLSelectElement).value || 'chat') as AiMatchExecutionMode;
    void callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_save_settings', {
      teamSettings: { worklogMode: mode, gitOnlySelfCommits, aiMatchExecution },
    }).then((res) => {
      if (state && res.preferences) {
        state = { ...state, preferences: res.preferences };
      }
    });
  }
}

function formatShortDate(raw?: string | number): string {
  if (raw === undefined || raw === null || raw === '') return '';
  const d = typeof raw === 'number' ? new Date(raw) : new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function formatDateTime(raw?: string | number): string {
  if (raw === undefined || raw === null || raw === '') return '';
  const d = typeof raw === 'number' ? new Date(raw) : new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || ms <= 0) return '';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

async function copyTextWithFeedback(text: string, el: HTMLElement) {
  if (!text) return;
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    ta.remove();
  }
  if (!copied) return;

  const labelSpan = el.querySelector<HTMLElement>('.copy-btn-text');
  const prevText = labelSpan?.textContent ?? '';
  el.classList.add('copied');
  if (labelSpan) labelSpan.textContent = '已复制';
  setTimeout(() => {
    el.classList.remove('copied');
    if (labelSpan) labelSpan.textContent = prevText;
  }, 1400);
}

function renderImageRowsHtml(urls: string[]): string {
  return urls
    .map(
      (url) => `
      <div class="ov-image-row">
        <span class="ov-image-url mono truncate" title="${escapeHtml(url)}">${escapeHtml(url)}</span>
        <button type="button" class="ov-copy-pill" data-copy="${escapeHtml(url)}" title="复制镜像地址">
          <i data-lucide="copy" class="icon-xs"></i>
          <span class="copy-btn-text">复制镜像</span>
        </button>
      </div>`,
    )
    .join('');
}

function renderPipelineRunRows(
  listEl: HTMLElement,
  runs: PipelineRunItem[],
  limit = 5,
  errorMsg?: string,
) {
  if (errorMsg && !runs.length) {
    listEl.innerHTML = `<div class="pt-muted">${escapeHtml(errorMsg)}</div>`;
    return;
  }
  if (!runs.length) {
    listEl.innerHTML = '<div class="pt-muted">该流水线暂无最近构建记录</div>';
    return;
  }

  listEl.innerHTML = runs
    .slice(0, limit)
    .map((r) => {
      const timeStr = formatDateTime(r.startTime);
      const durStr = formatDuration(r.durationMs);
      const metaParts = [timeStr, durStr, r.triggerUser].filter(Boolean);
      const imageRows = renderImageRowsHtml(r.imageUrls ?? []);

      return `
        <div class="ov-build-row">
          <div class="ov-build-top">
            <div class="row gap-sm min-w-0">
              <span class="${statusTagClass(r.status)}">${escapeHtml(r.status)}</span>
              <button type="button" class="ov-copy-pill" data-copy="${escapeHtml(r.buildNumber)}" title="复制构建号 ${escapeHtml(r.buildNumber)}">
                <span class="copy-btn-text">#${escapeHtml(r.buildNumber)}</span>
                <i data-lucide="copy" class="icon-xs"></i>
              </button>
            </div>
            <span class="pt-muted mono">${escapeHtml(metaParts.join(' · ') || '—')}</span>
          </div>
          ${imageRows}
        </div>`;
    })
    .join('');

  renderLucideIcons();
  listEl.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((btn) => {
    btn.onclick = () => copyTextWithFeedback(btn.dataset.copy ?? '', btn);
  });
}

function renderOverviewPipelineRuns(runs: PipelineRunItem[], errorMsg?: string) {
  renderPipelineRunRows($('ov-ci-runs-list'), runs, 5, errorMsg);
}

async function loadOverviewPipelineRuns(pipelineId: string, forceRefresh = false) {
  if (!pipelineId) {
    renderOverviewPipelineRuns([]);
    return;
  }
  const reqId = ++ovRunsRequestSeq;
  $('ov-ci-runs-list').innerHTML = '<div class="pt-muted">正在加载最近 5 次构建与镜像地址...</div>';
  try {
    const res = await callAppTool<{ runs: PipelineRunItem[]; error?: string }>('app_get_pipeline_runs', {
      pipelineId,
      limit: 5,
      includeImages: true,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    if (reqId !== ovRunsRequestSeq) return;
    renderOverviewPipelineRuns(res.runs ?? [], res.error);
  } catch (err) {
    if (reqId !== ovRunsRequestSeq) return;
    renderOverviewPipelineRuns([], (err as Error).message);
  }
}

function renderOverviewData(ov: OverviewResponse) {
  const { code, team, pipe } = ov;

  // 1. Code & PR card (read-only stats)
  const repoBadge = $('ov-repo-badge');
  repoBadge.textContent = code.repoFullPath ? code.repoFullPath.split('/').pop() || code.repoFullPath : '未选仓库';
  repoBadge.title = code.repoFullPath || '';

  if (code.isGitRepo) {
    const wsLabel = code.workspaceName || '本地仓库';
    const wsCountBadge =
      (code.configuredWorkspaceCount ?? 0) > 1
        ? `<span class="pt-tag-muted mono">共 ${code.configuredWorkspaceCount} 仓</span>`
        : '';
    const targetStr = code.targetBranch ? `→ ${code.targetBranch}` : '';
    $('ov-code-stats').innerHTML = `
      <div class="ov-stat-row">
        <span class="ov-stat-label">本地工作区</span>
        <span class="ov-stat-value min-w-0">
          <span class="truncate" title="${escapeHtml(wsLabel)}">${escapeHtml(wsLabel)}</span>
          ${wsCountBadge}
        </span>
      </div>
      <div class="ov-stat-row">
        <span class="ov-stat-label">当前分支</span>
        <span class="ov-stat-value min-w-0">
          <span class="mono truncate">${escapeHtml(code.branch || 'HEAD')}</span>
          ${targetStr ? `<span class="pt-muted mono">${escapeHtml(targetStr)}</span>` : ''}
        </span>
      </div>
      <div class="ov-stat-row">
        <span class="ov-stat-label">工作区改动</span>
        <span class="ov-stat-value">
          <span class="${code.dirtyCount > 0 ? 'pt-tag-warn' : 'pt-tag-muted'} mono">${code.dirtyCount} 项未提交</span>
        </span>
      </div>
      <div class="ov-stat-row">
        <span class="ov-stat-label">待推送提交</span>
        <span class="ov-stat-value">
          <span class="${code.aheadCount > 0 ? 'pt-tag-accent' : 'pt-tag-muted'} mono">${code.aheadCount} 个</span>
        </span>
      </div>`;
  } else {
    $('ov-code-stats').innerHTML = `
      <div class="ov-stat-row">
        <span class="ov-stat-label">本地工作区</span>
        <span class="pt-muted">尚未配置本地 Git 目录</span>
      </div>`;
  }

  const prPill = $('ov-pr-status-pill');
  if (code.currentBranchPr) {
    const prNum = code.currentBranchPr.number ? `!${code.currentBranchPr.number}` : 'PR';
    const prState = (code.currentBranchPr.state ?? 'opened').toUpperCase();
    prPill.textContent = `${prNum} ${prState}`;
    prPill.className = `${statusTagClass(prState)} truncate`;
    prPill.title = code.currentBranchPr.title ?? '';
  } else if (code.isGitRepo && code.branch && code.targetBranch && code.branch === code.targetBranch) {
    prPill.textContent = '同分支直推模式';
    prPill.className = 'pt-tag-muted truncate';
    prPill.title = '';
  } else {
    prPill.textContent = code.isGitRepo ? '当前分支暂无 PR' : '前往设置绑定目录';
    prPill.className = 'pt-tag-muted truncate';
    prPill.title = '';
  }

  // 2. Team sprint + user's Tasks + workflow worklog check status
  const sprint = team.currentSprint;
  const ap = team.taskApproval;
  $('ov-task-defaults-badge').textContent = team.taskDefaultsConfigured ? '已配默认字段' : '待配默认字段';
  $('ov-task-defaults-badge').className = team.taskDefaultsConfigured ? 'pt-tag-success' : 'pt-tag-muted';

  const teamStatusPill = $('ov-team-status-pill');
  if (sprint) {
    const remainHtml = typeof team.remainingDays === 'number'
      ? `<span class="${team.remainingDays <= 3 ? 'pt-tag-warn' : 'pt-tag-accent'} mono">${team.remainingDays} 天</span>`
      : '<span class="pt-muted">—</span>';

    let approvalTagClass = 'pt-tag-muted';
    let approvalText = '暂无 Task';
    let footerPillText = '暂无 Task';
    switch (ap.approvalState) {
      case 'approved':
        approvalTagClass = 'pt-tag-success';
        approvalText = `全部已审批（${ap.approvedCount}/${ap.totalTasks}）`;
        footerPillText = '工时已核对完成';
        break;
      case 'checking':
        approvalTagClass = 'pt-tag-warn';
        approvalText = `工时核对中（${ap.checkingCount}/${ap.totalTasks} 待审核）`;
        footerPillText = '等待审批通过';
        break;
      case 'partial_approved':
        approvalTagClass = 'pt-tag-accent';
        approvalText = ap.checkingCount > 0
          ? `${ap.approvedCount} 已审 · ${ap.checkingCount} 核对中`
          : `${ap.approvedCount} 已审 · ${ap.todoCount} 待提交`;
        footerPillText = '部分工时待确认';
        break;
      case 'todo':
        approvalTagClass = 'pt-tag-warn';
        approvalText = `待提交核对（${ap.todoCount}/${ap.totalTasks}）`;
        footerPillText = '待填报/提交核对';
        break;
      case 'no_tasks':
      default:
        approvalTagClass = 'pt-tag-muted';
        approvalText = '无我的 Task';
        footerPillText = '本迭代暂无 Task';
        break;
    }

    teamStatusPill.textContent = footerPillText;
    teamStatusPill.className = `${approvalTagClass} truncate`;

    $('ov-team-stats').innerHTML = `
      <div class="ov-stat-row">
        <span class="ov-stat-label">迭代名称</span>
        <span class="ov-stat-value strong" title="${escapeHtml(sprint.name)}">${escapeHtml(sprint.name)}</span>
      </div>
      <div class="ov-stat-row">
        <span class="ov-stat-label">剩余天数</span>
        <span class="ov-stat-value">${remainHtml}</span>
      </div>
      <div class="ov-stat-row">
        <span class="ov-stat-label">我的 Task</span>
        <span class="ov-stat-value"><span class="pt-tag-muted mono">${team.myTaskCount} 个</span></span>
      </div>
      <div class="ov-stat-row">
        <span class="ov-stat-label">工时审批</span>
        <span class="ov-stat-value"><span class="${approvalTagClass}">${escapeHtml(approvalText)}</span></span>
      </div>`;
  } else {
    teamStatusPill.textContent = '无进行中迭代';
    teamStatusPill.className = 'pt-tag-muted truncate';
    $('ov-team-stats').innerHTML = `<div class="pt-muted">当前空间暂无进行中迭代</div>`;
  }

  // 3. Favorite pipelines card
  const sourceBadge = $('ov-ci-source-badge');
  if (pipe.usedAllFallback) {
    sourceBadge.textContent = '全部流水线（暂无收藏）';
    sourceBadge.className = 'pt-tag-warn';
    $('ov-ci-title').textContent = '流水线 · 最近 5 次构建';
  } else {
    sourceBadge.textContent = `已收藏 ${pipe.pipelines.length} 条`;
    sourceBadge.className = 'pt-tag-accent';
    $('ov-ci-title').textContent = '收藏流水线 · 最近 5 次构建';
  }

  const ovSel = $('ov-select-pipeline') as HTMLSelectElement;
  ovSel.innerHTML = pipe.pipelines.length
    ? pipe.pipelines
        .map(
          (p) => `<option value="${escapeHtml(p.id)}" data-sub="#${escapeHtml(p.id)}" ${p.id === pipe.activePipelineId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`,
        )
        .join('')
    : '<option value="">暂无可用流水线</option>';
  syncSelect(ovSel);

  renderOverviewPipelineRuns(pipe.runs ?? [], pipe.error);
}

async function loadOverview(forceRefresh = false) {
  if (!state?.auth.loggedIn || !state?.preferences.activeSpace) return;
  try {
    const resolvedPath =
      activeCodeWorkspace?.repoRoot ||
      state.git.repoRoot ||
      state.preferences.codeSettings?.activeWorkspacePath ||
      state.preferences.codeSettings?.extraWorkspacePaths?.[0];
    const ov = await callAppTool<OverviewResponse>('app_get_overview', {
      workspacePath: resolvedPath,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    renderOverviewData(ov);
  } catch (err) {
    showError((err as Error).message);
  }
}

async function loadPipelines(forceRefresh = false) {
  try {
    const onlyLinkedRepo = ($('ci-linked-only') as HTMLInputElement).checked;
    const favoritesOnly = ($('ci-favorites-only') as HTMLInputElement).checked;
    const repoFullPath = activeCodeWorkspace?.repoFullPath || state?.preferences.activeRepo;
    const res = await callAppTool<{ pipelines: typeof pipelinesCache }>('app_list_pipelines', {
      onlyLinkedRepo,
      favoritesOnly,
      repoFullPath,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    pipelinesCache = res.pipelines ?? [];
    const activePipe = state?.preferences.activePipelineId;
    const sel = $('select-pipeline') as HTMLSelectElement;
    sel.innerHTML = pipelinesCache.length
      ? pipelinesCache
          .map((p) => `<option value="${escapeHtml(p.id)}" data-sub="#${escapeHtml(p.id)}" ${p.id === activePipe ? 'selected' : ''}>${escapeHtml(p.name)}</option>`)
          .join('')
      : '<option value="">暂无匹配流水线</option>';
    syncSelect(sel);
    const setPipeSel = $('set-pipe-default') as HTMLSelectElement;
    setPipeSel.innerHTML = `<option value="">自动选第一条</option>${pipelinesCache
      .map((p) => `<option value="${escapeHtml(p.id)}" data-sub="#${escapeHtml(p.id)}" ${p.id === activePipe ? 'selected' : ''}>${escapeHtml(p.name)}</option>`)
      .join('')}`;
    syncSelect(setPipeSel);
    if (sel.value) {
      await loadPipelineRuns(sel.value, false, forceRefresh);
    } else {
      $('ci-latest-num').textContent = '—';
      $('ci-latest-status').textContent = '—';
      $('ci-latest-status').className = 'pt-tag-muted';
      $('ci-latest-meta').textContent = favoritesOnly
        ? '暂无已收藏或匹配当前过滤条件的流水线'
        : '请选择流水线';
      $('ci-latest-images').innerHTML = '';
      $('ci-latest-images').classList.add('hidden');
      $('ci-history-list').innerHTML = '<div class="pt-muted">暂无数据</div>';
      $('ci-more-wrap').classList.add('hidden');
      ciRunsCache = [];
    }
  } catch (err) {
    showError((err as Error).message);
  }
}

function statusTagClass(status: string): string {
  const s = status.toUpperCase();
  if (s.includes('SUCC') || s.includes('PASS') || s === 'OPENED' || s === 'MERGED') return 'pt-tag-success';
  if (s.includes('FAIL') || s.includes('ERROR') || s === 'CLOSED') return 'pt-tag-danger';
  if (s.includes('RUN') || s.includes('WAIT') || s.includes('PEND') || s === 'DRAFTED') return 'pt-tag-warn';
  return 'pt-tag-muted';
}

let ciRunsRequestSeq = 0;
let ciRunsCache: PipelineRunItem[] = [];
const CI_RUNS_PAGE_SIZE = 5;

async function loadPipelineRuns(pipelineId: string, append = false, forceRefresh = false) {
  if (!pipelineId) return;
  const reqId = ++ciRunsRequestSeq;
  const offset = append ? ciRunsCache.length : 0;
  const moreWrap = $('ci-more-wrap');
  const moreBtn = $('btn-ci-load-more') as HTMLButtonElement;
  const moreCount = $('ci-more-count');

  if (!append) {
    ciRunsCache = [];
    moreWrap.classList.add('hidden');
    $('ci-history-list').innerHTML = '<div class="pt-muted">正在加载最近 5 条构建记录与镜像地址...</div>';
  } else {
    moreBtn.disabled = true;
    moreBtn.textContent = '加载中...';
  }

  try {
    const res = await callAppTool<{ runs: PipelineRunItem[]; hasMore?: boolean; error?: string }>('app_get_pipeline_runs', {
      pipelineId,
      limit: CI_RUNS_PAGE_SIZE,
      offset,
      includeImages: true,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    if (reqId !== ciRunsRequestSeq) return;

    const batch = res.runs ?? [];
    if (append) {
      const seen = new Set(ciRunsCache.map((r) => r.buildId || r.buildNumber));
      for (const r of batch) {
        const key = r.buildId || r.buildNumber;
        if (seen.has(key)) continue;
        seen.add(key);
        ciRunsCache.push(r);
      }
    } else {
      ciRunsCache = batch;
      const latest = ciRunsCache[0];
      const latestImagesEl = $('ci-latest-images');
      if (latest) {
        const timeStr = formatDateTime(latest.startTime);
        const durStr = formatDuration(latest.durationMs);
        const metaParts = [timeStr, durStr, latest.triggerUser].filter(Boolean);
        $('ci-latest-num').textContent = `#${latest.buildNumber || '—'}`;
        $('ci-latest-status').textContent = latest.status || 'UNKNOWN';
        $('ci-latest-status').className = statusTagClass(latest.status || '');
        $('ci-latest-meta').textContent = metaParts.join(' · ') || '暂无详细耗时';

        const urls = latest.imageUrls ?? (latest.imageUrl ? [latest.imageUrl] : []);
        if (urls.length > 0) {
          latestImagesEl.innerHTML = renderImageRowsHtml(urls);
          latestImagesEl.classList.remove('hidden');
          renderLucideIcons();
          latestImagesEl.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((btn) => {
            btn.onclick = () => copyTextWithFeedback(btn.dataset.copy ?? '', btn);
          });
        } else {
          latestImagesEl.innerHTML = '';
          latestImagesEl.classList.add('hidden');
        }
      } else {
        $('ci-latest-num').textContent = '—';
        $('ci-latest-status').textContent = '无记录';
        $('ci-latest-status').className = 'pt-tag-muted';
        $('ci-latest-meta').textContent = res.error || '暂无构建记录';
        latestImagesEl.innerHTML = '';
        latestImagesEl.classList.add('hidden');
      }
    }

    renderPipelineRunRows($('ci-history-list'), ciRunsCache, ciRunsCache.length || CI_RUNS_PAGE_SIZE, res.error);

    const hasMore = Boolean(res.hasMore ?? batch.length >= CI_RUNS_PAGE_SIZE);
    if (ciRunsCache.length > 0 && hasMore) {
      moreCount.textContent = `已加载 ${ciRunsCache.length} 条记录`;
      moreBtn.textContent = `展开更多（+${CI_RUNS_PAGE_SIZE} 条）`;
      moreWrap.classList.remove('hidden');
    } else if (ciRunsCache.length > CI_RUNS_PAGE_SIZE) {
      moreCount.textContent = `已展示全部已加载的 ${ciRunsCache.length} 条记录`;
      moreBtn.textContent = '已无更多';
      moreWrap.classList.remove('hidden');
      moreBtn.disabled = true;
      return;
    } else {
      moreWrap.classList.add('hidden');
    }
    moreBtn.disabled = false;
  } catch (err) {
    if (reqId !== ciRunsRequestSeq) return;
    moreBtn.disabled = false;
    moreBtn.textContent = `展开更多（+${CI_RUNS_PAGE_SIZE} 条）`;
    showError((err as Error).message);
  }
}

async function refreshState(autoRoute = true, forceRefresh = false) {
  const snapshot = await callAppTool<SnapshotState>('app_get_state', {
    ...(forceRefresh ? { forceRefresh: true } : {}),
  });
  applySnapshot(snapshot, autoRoute);
}

async function loadTabData(tab: string, forceRefresh = false) {
  if (!state?.auth.loggedIn || !state?.preferences.activeSpace) return;
  if (!forceRefresh && loadedTabs.has(tab)) return;
  loadedTabs.add(tab);
  if (tab === 'overview') {
    await loadOverview(forceRefresh);
    return;
  }
  if (tab === 'pr') {
    await loadCodeWorkspace(undefined, false);
    if (storiesCache.length === 0) {
      void loadSprintsAndStories(false);
    }
    return;
  }
  if (tab === 'team') {
    await loadSprintsAndStories(forceRefresh);
    return;
  }
  if (tab === 'ci') {
    await loadPipelines(forceRefresh);
    return;
  }
  if (tab === 'settings') {
    await Promise.all([
      loadRepos(forceRefresh),
      taskFieldOptionsCache && !forceRefresh ? Promise.resolve() : Promise.resolve(loadTaskFieldOptions(forceRefresh)),
    ]);
  }
}

async function refreshDomainData(forceRefresh = false) {
  if (!state?.auth.loggedIn || !state?.preferences.activeSpace) return;
  if (forceRefresh) {
    loadedTabs.clear();
  }
  await Promise.all([
    forceRefresh ? loadTenants(true) : Promise.resolve(),
    forceRefresh ? loadSpaces(undefined, false, true) : Promise.resolve(),
    loadOverview(forceRefresh),
    currentTab !== 'overview' ? loadTabData(currentTab, forceRefresh) : Promise.resolve(),
  ]);
}

function switchTab(tab: string) {
  currentTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.pt-tab').forEach((btn) => {
    if (btn.dataset.tab === tab) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });
  ['overview', 'pr', 'team', 'ci', 'settings', 'logs'].forEach((t) => {
    $(`tab-${t}`).classList.toggle('hidden', t !== tab);
  });
  if (state?.auth.loggedIn && state?.preferences.activeSpace) {
    if (tab === 'pr') {
      void loadCodeWorkspace(undefined, false);
      if (storiesCache.length === 0) void loadSprintsAndStories(false);
    } else {
      void loadTabData(tab, false);
    }
  }
  if (tab === 'settings') void loadDshModels(false);
}

function populateSelectWithSaved(
  selectId: string,
  options: Array<{ label: string; value: string }>,
  savedValue?: string,
  emptyLabel = '暂不设置（留空）',
) {
  const sel = $(selectId) as HTMLSelectElement;
  const rows = [...options];
  if (savedValue && !rows.some((o) => o.value === savedValue)) {
    rows.unshift({ label: `${savedValue}（已保存）`, value: savedValue });
  }
  sel.innerHTML = [
    `<option value="">${escapeHtml(emptyLabel)}</option>`,
    ...rows.map(
      (o) => `<option value="${escapeHtml(o.value)}" ${o.value === savedValue ? 'selected' : ''}>${escapeHtml(o.label)}</option>`,
    ),
  ].join('');
  syncSelect(sel);
}

function getAiModelSource(am: SnapshotState['preferences']['aiModel'] | undefined): AiModelSource {
  return am?.source === 'direct_api' ? 'direct_api' : 'dsh';
}

function isAiModelUsable(am: SnapshotState['preferences']['aiModel'] | undefined): boolean {
  if (!am) return false;
  return getAiModelSource(am) === 'dsh' ? true : Boolean(am.apiKeyConfigured);
}

function applyAiModelVisibility(source: AiModelSource): void {
  document.querySelectorAll<HTMLElement>('[data-ai-dsh-row]').forEach((el) => {
    el.classList.toggle('hidden', source !== 'dsh');
  });
  document.querySelectorAll<HTMLElement>('[data-ai-direct-row]').forEach((el) => {
    el.classList.toggle('hidden', source !== 'direct_api');
  });
}

function getNoReasoningProviders(): DshModelCatalog['providers'] {
  if (!dshModelCatalog?.available) return [];
  return (dshModelCatalog.providers ?? [])
    .map((provider) => ({
      ...provider,
      models: provider.models.filter((model) => model.noReasoning === true),
    }))
    .filter((provider) => provider.models.length > 0);
}

function populateDshSelects(pref?: { provider?: string; model?: string }): void {
  const providerSel = $('set-ai-dsh-provider') as HTMLSelectElement;
  const modelSel = $('set-ai-dsh-model') as HTMLSelectElement;
  const providers = getNoReasoningProviders();
  if (!dshModelCatalog || providers.length === 0) {
    providerSel.innerHTML = '<option value="">无可用无推理模型</option>';
    modelSel.innerHTML = '<option value="">无可用无推理模型</option>';
    syncSelect(providerSel);
    syncSelect(modelSel);
    return;
  }
  let providerId = pref?.provider?.trim() || '';
  if (!providers.some((provider) => provider.id === providerId)) providerId = providers[0].id;
  providerSel.innerHTML = providers
    .map((provider) => `<option value="${escapeHtml(provider.id)}">${escapeHtml(provider.name)} (${escapeHtml(provider.id)})</option>`)
    .join('');
  providerSel.value = providerId;
  syncSelect(providerSel);

  const group = providers.find((provider) => provider.id === providerId) ?? providers[0];
  let modelId = pref?.model?.trim() || '';
  if (!group.models.some((model) => model.id === modelId)) modelId = group.models[0].id;
  modelSel.innerHTML = group.models
    .map((model) => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.name || model.id)}</option>`)
    .join('');
  modelSel.value = modelId;
  syncSelect(modelSel);
}

function updateDshModelStatus(): void {
  const status = $('set-ai-dsh-status');
  if (!status) return;
  if (!dshModelCatalog) {
    status.textContent = dshModelCatalogLoading ? '正在读取 DSH 模型目录...' : '尚未读取 DSH 模型目录。';
    return;
  }
  if (!dshModelCatalog.available) {
    status.textContent = dshModelCatalog.error || 'DSH 当前没有可用模型。';
    return;
  }
  const providers = getNoReasoningProviders();
  if (providers.length === 0) {
    status.textContent = 'DSH 当前没有支持关闭思考的可用模型。请在 DSH 模型设置中启用带「off」的模型（如 kimi-k3.1-pro 或 DeepSeek 官方模型）。';
    return;
  }
  const provider = ($('set-ai-dsh-provider') as HTMLSelectElement).value;
  const modelId = ($('set-ai-dsh-model') as HTMLSelectElement).value;
  const model = providers
    .flatMap((group) => group.models)
    .find((item) => item.provider === provider && item.id === modelId);
  status.textContent = model
    ? `已选：${model.name || model.id} · ${provider} · 推理已关闭（直出结果）。${model.contextWindow ? ` 上下文 ${model.contextWindow.toLocaleString()} tokens。` : ''}`
    : '请选择一个支持关闭思考的 DSH 模型。';
}

async function loadDshModels(force = false): Promise<DshModelCatalog | null> {
  if (!force && dshModelCatalog) return dshModelCatalog;
  if (dshModelCatalogLoading) return dshModelCatalogLoading;
  dshModelCatalogLoading = (async () => {
    try {
      const res = await callAppTool<DshModelCatalog>('app_get_dsh_models', {});
      dshModelCatalog = res;
    } catch (err) {
      dshModelCatalog = {
        available: false,
        error: (err as Error).message || '无法读取 DSH 模型目录。',
        default: null,
        providers: [],
      };
    } finally {
      dshModelCatalogLoading = null;
    }
    if (state?.preferences) {
      populateDshSelects(state.preferences.aiModel?.dshModel);
      updateDshModelStatus();
    }
    return dshModelCatalog;
  })();
  return dshModelCatalogLoading;
}

function syncSettingsForm(preferences: SnapshotState['preferences']) {
  const ts = preferences.teamSettings ?? { worklogMode: 'daily', gitOnlySelfCommits: true, aiMatchExecution: 'chat' };
  const modeSel = $('set-team-worklog-mode') as HTMLSelectElement;
  modeSel.value = ts.worklogMode;
  syncSelect(modeSel);
  const aiExecSel = $('set-team-ai-exec') as HTMLSelectElement;
  aiExecSel.value = ts.aiMatchExecution ?? 'chat';
  syncSelect(aiExecSel);
  ($('set-team-git-self-only') as HTMLInputElement).checked = ts.gitOnlySelfCommits;

  const am = preferences.aiModel ?? {
    enabled: true,
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    autoIntervalMinutes: 120,
    apiKeyConfigured: false,
    apiKeyMasked: '',
  };
  ($('set-ai-auto-enabled') as HTMLInputElement).checked = am.enabled;
  const intervalSel = $('set-ai-interval') as HTMLSelectElement;
  const intervalMin = am.autoIntervalMinutes || 120;
  intervalSel.value = String(intervalMin);
  syncSelect(intervalSel);
  ($('set-ai-base-url') as HTMLInputElement).value = am.baseUrl || 'https://api.deepseek.com/v1';
  ($('set-ai-model') as HTMLInputElement).value = am.model || 'deepseek-chat';
  const keyInput = $('set-ai-api-key') as HTMLInputElement;
  keyInput.value = '';
  keyInput.placeholder = am.apiKeyConfigured
    ? `已配置 (${am.apiKeyMasked})，输入可覆盖`
    : '输入 API Key (sk-...)';
  $('set-ai-key-status').textContent = am.apiKeyConfigured ? `已配置 (${am.apiKeyMasked})` : '未配置';
  $('btn-clear-ai-key').classList.toggle('hidden', !am.apiKeyConfigured);
  const aiSource = getAiModelSource(am);
  const aiSourceLabel = aiSource === 'dsh' ? 'DSH 模型' : '直连模型';
  const aiModelReady = isAiModelUsable(am);
  const sourceSel = $('set-ai-model-source') as HTMLSelectElement;
  sourceSel.value = aiSource;
  syncSelect(sourceSel);
  applyAiModelVisibility(aiSource);
  if (aiSource === 'dsh') {
    if (dshModelCatalog) populateDshSelects(am.dshModel);
    else if (!dshModelCatalogLoading) void loadDshModels(false);
    updateDshModelStatus();
  }
  $('pr-ai-mode-tag').textContent = aiModelReady
    ? (aiSource === 'dsh' ? 'DSH 模型 · AI 拟稿' : '直连模型 1~2 秒直出')
    : '未配模型 · 规则拟稿';
  $('pr-ai-mode-tag').className = aiModelReady ? 'pt-tag-accent' : 'pt-tag-muted';
  if (!canMessageHost) {
    const hintEl = $('team-global-hint');
    if (aiModelReady) {
      const intervalText = intervalMin >= 60 && intervalMin % 60 === 0 ? `${intervalMin / 60} 小时` : `${intervalMin} 分钟`;
      hintEl.textContent = am.enabled
        ? `✓ 已接入${aiSourceLabel}并开启后台每 ${intervalText} 自动总结，结果将自动更新到下方`
        : `✓ 已配置${aiSourceLabel}，点击右上角 AI 按钮即可 1~2 秒生成草稿`;
      hintEl.classList.remove('hidden');
    } else {
      hintEl.innerHTML = '当前未配置可用模型，识别将走本地 Git 规则匹配；<button type="button" class="pt-link-btn" id="btn-global-go-ai-settings">前往配置模型</button>';
      hintEl.classList.remove('hidden');
      $('btn-global-go-ai-settings').onclick = () => switchTab('settings');
    }
  }

  const td = preferences.teamTaskDefaults ?? { defaultAssigneeCurrentUser: true, extraValues: {} };
  ($('set-task-assignee-self') as HTMLInputElement).checked = td.defaultAssigneeCurrentUser;
  ($('set-task-extra-json') as HTMLInputElement).value = JSON.stringify(td.extraValues ?? {});

  const fields = taskFieldOptionsCache?.fields ?? {};
  populateSelectWithSaved('set-task-priority', fields.priority?.options ?? [], td.priority);
  populateSelectWithSaved('set-task-cost-owner', fields.Dropdown2?.options ?? [], td.Dropdown2);
  populateSelectWithSaved('set-task-category', fields.Dropdown_task?.options ?? [], td.Dropdown_task);
  populateSelectWithSaved('set-task-product', fields.suoshuchanpin?.options ?? [], td.suoshuchanpin);
  populateSelectWithSaved('set-task-team', fields.suoshutuandui?.options ?? [], td.suoshutuandui);
  populateSelectWithSaved('set-task-project', fields.view_project?.options ?? [], td.view_project);
  populateSelectWithSaved(
    'set-task-customer',
    fields.view_project_1697623679961?.options ?? [],
    td.view_project_1697623679961,
  );

  const cs = preferences.codeSettings ?? { defaultTargetBranch: 'main', onlyPreferredRepos: false, extraWorkspacePaths: [] };
  ($('set-code-target-branch') as HTMLInputElement).value = cs.defaultTargetBranch || 'main';
  setTargetBranchOptions(activeCodeWorkspace?.targetBranches ?? [cs.defaultTargetBranch || 'main'], cs.defaultTargetBranch || 'main');
  ($('set-code-fav-only') as HTMLInputElement).checked = cs.onlyPreferredRepos;
  renderExtraRepoPaths(cs.extraWorkspacePaths ?? []);
  favoritedOnly = cs.onlyPreferredRepos;

  const ps = preferences.pipeSettings ?? { onlyLinkedRepo: true, overviewPreferFavorites: true };
  ($('set-pipe-linked-only') as HTMLInputElement).checked = ps.onlyLinkedRepo;
  ($('ci-linked-only') as HTMLInputElement).checked = ps.onlyLinkedRepo;
  ($('set-pipe-overview-fav') as HTMLInputElement).checked = ps.overviewPreferFavorites;
  ($('ci-favorites-only') as HTMLInputElement).checked = ps.overviewPreferFavorites;
}

function renderExtraRepoPaths(paths: string[]) {
  ($('set-code-extra-paths') as HTMLInputElement).value = paths.join(', ');
  $('set-code-extra-picker-label').textContent = paths.length
    ? `继续选择目录（已配 ${paths.length} 个）`
    : '点击选择本地仓库目录...';

  const container = $('set-code-extra-chips');
  if (!paths.length) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  container.classList.remove('hidden');
  container.innerHTML = paths
    .map((p, idx) => {
      const folderName = p.split('/').filter(Boolean).pop() || p;
      return `
        <span class="pt-path-chip" title="${escapeHtml(p)}">
          <i data-lucide="folder-git-2" class="icon-xs pt-muted-icon"></i>
          <span class="pt-path-chip-name">${escapeHtml(folderName)}</span>
          <span class="pt-path-chip-full mono truncate">${escapeHtml(p)}</span>
          <button type="button" class="pt-path-chip-rm" data-rm-path-idx="${idx}" title="移除 ${escapeHtml(p)}">×</button>
        </span>`;
    })
    .join('');

  container.querySelectorAll<HTMLButtonElement>('[data-rm-path-idx]').forEach((btn) => {
    btn.onclick = async () => {
      const idx = Number(btn.dataset.rmPathIdx);
      const next = paths.filter((_, i) => i !== idx);
      await persistCodeSettings?.(next);
    };
  });
  renderLucideIcons();
}

function renderTaskDraft(draft?: SnapshotState['preferences']['taskDraft'], forceApply = false) {
  const dailyBar = $('task-draft-bar');
  const weeklyBar = $('weekly-draft-bar');
  if (!draft || !draft.candidates?.length) {
    dailyBar.classList.add('hidden');
    weeklyBar.classList.add('hidden');
    lastAppliedDraftSig = '';
    lastAppliedWeeklySig = '';
    return;
  }

  const draftMode: WorklogMode = draft.mode ?? currentWorklogMode;
  if (draftMode === 'weekly') {
    dailyBar.classList.add('hidden');
    if (currentWorklogMode !== 'weekly') {
      applyWorklogModeUI('weekly', false);
    }
    $('weekly-created-card').classList.add('hidden');
    $('weekly-edit-card').classList.remove('hidden');
    weeklyBar.classList.remove('hidden');
    $('weekly-draft-source').textContent = draft.sourceSummary || '';
    const weeklyReasonEl = $('weekly-draft-reason');
    if (draft.sourceSummary.startsWith('暂未检测到')) {
      weeklyReasonEl.innerHTML = `${escapeHtml(draft.candidates[0]?.reason || '可在设置中配置本地 Git 仓库路径后重试')} <button type="button" class="pt-link-btn" id="btn-weekly-draft-go-settings">去配置仓库目录</button>`;
      $('btn-weekly-draft-go-settings').onclick = () => switchTab('settings');
    } else {
      weeklyReasonEl.textContent = '已按提交日期与 Story 拆分，可在下方逐条确认归属 Story、起止日期与人天';
    }

    if (forceApply || draft.generatedAt !== lastAppliedWeeklySig) {
      lastAppliedWeeklySig = draft.generatedAt;
      if (draft.sprintId) {
        const spSel = $('select-sprint') as HTMLSelectElement;
        if (Array.from(spSel.options).some((o) => o.value === draft.sprintId) && spSel.value !== draft.sprintId) {
          spSel.value = draft.sprintId;
          syncSelect(spSel);
          void loadStories(draft.sprintId);
        }
      }
      weeklyRows = draft.candidates.map((c) => ({
        checked: true,
        parentKey: c.parentKey || '',
        parentTitle: c.parentTitle,
        title: c.title,
        startDate: c.startDate || getWeekBoundsStrings().monday,
        endDate: c.endDate || getWeekBoundsStrings().friday,
        workloadDays: typeof c.workloadDays === 'number' && c.workloadDays > 0 ? c.workloadDays : 1,
        reason: c.reason,
      }));
      renderWeeklyRows();
    }
    return;
  }

  weeklyBar.classList.add('hidden');
  const bar = dailyBar;

  bar.classList.remove('hidden');
  $('task-draft-source').textContent = draft.sourceSummary || '';
  const activeIdx = Math.max(0, Math.min(draft.activeIndex ?? 0, draft.candidates.length - 1));
  const active = draft.candidates[activeIdx];

  $('task-draft-pills').innerHTML = draft.candidates
    .map((c, idx) => {
      const label = c.parentTitle || c.parentKey || c.title;
      const badge = idx === 0 ? (c.parentKey ? ' · 推荐' : ' · 候选') : '';
      return `
        <button type="button" class="pt-draft-pill ${idx === activeIdx ? 'active' : ''}" data-draft-idx="${idx}">
          <span class="mono">${idx + 1}</span>
          <span class="truncate">${escapeHtml(label)}${badge}</span>
        </button>`;
    })
    .join('');

  const reasonEl = $('task-draft-reason');
  if (draft.sourceSummary.startsWith('暂未检测到今日')) {
    reasonEl.innerHTML = `${escapeHtml(active?.reason || '可在设置中配置本地 Git 仓库路径后重试')} <button type="button" class="pt-link-btn" id="btn-draft-go-settings">去配置仓库目录</button>`;
    $('btn-draft-go-settings').onclick = () => switchTab('settings');
  } else {
    const prefix = active?.parentKey ? '匹配依据：' : '识别来源：';
    reasonEl.textContent = active?.reason ? `${prefix}${active.reason}` : '';
  }

  $('task-draft-pills').querySelectorAll<HTMLButtonElement>('[data-draft-idx]').forEach((btn) => {
    btn.onclick = async () => {
      const idx = Number(btn.dataset.draftIdx);
      const res = await callAppTool<{ preferences?: SnapshotState['preferences']; taskDraft?: SnapshotState['preferences']['taskDraft'] }>(
        'app_select_draft_candidate',
        { activeIndex: idx },
      );
      if (state && res.preferences) {
        state = { ...state, preferences: res.preferences };
      }
      renderTaskDraft(res.taskDraft ?? state?.preferences.taskDraft, true);
    };
  });

  const sig = `${draft.generatedAt}:${activeIdx}`;
  if ((forceApply || sig !== lastAppliedDraftSig) && active) {
    lastAppliedDraftSig = sig;
    if (draft.sprintId) {
      const spSel = $('select-sprint') as HTMLSelectElement;
      if (Array.from(spSel.options).some((o) => o.value === draft.sprintId) && spSel.value !== draft.sprintId) {
        spSel.value = draft.sprintId;
        syncSelect(spSel);
        void loadStories(draft.sprintId);
      }
    }
    if (active.parentKey) {
      const stSel = $('select-story') as HTMLSelectElement;
      const matchedOpt = Array.from(stSel.options).find(
        (o) => o.value.toLowerCase() === active.parentKey!.toLowerCase(),
      );
      if (matchedOpt) {
        stSel.value = matchedOpt.value;
      } else {
        const opt = document.createElement('option');
        opt.value = active.parentKey;
        opt.textContent = active.parentTitle ? `${active.parentTitle} (${active.parentKey})` : active.parentKey;
        opt.selected = true;
        stSel.prepend(opt);
        stSel.value = active.parentKey;
      }
      syncSelect(stSel);
      $('new-task-parent-badge').textContent = `挂载于 ${stSel.value}`;
    }
    ($('new-task-title') as HTMLInputElement).value = active.title;
    if (active.startDate) ($('new-task-start') as HTMLInputElement).value = active.startDate;
    if (active.endDate) ($('new-task-end') as HTMLInputElement).value = active.endDate;
    if (active.workloadDays) ($('new-task-workload') as HTMLInputElement).value = String(active.workloadDays);
    $('new-task-time-preview').textContent = active.startDate && active.endDate
      ? `计划/实际时间同步填入: ${active.startDate} ~ ${active.endDate} · 工作量: ${active.workloadDays ?? 1} 人天`
      : '请选择开始与结束日期';
  }
}

async function loadTaskFieldOptions(showSpinner = true) {
  const btn = $('btn-load-task-fields') as HTMLButtonElement;
  const label = $('task-fields-load-label');
  if (showSpinner) {
    btn.disabled = true;
    btn.classList.add('is-spinning');
    label.textContent = '拉取中...';
  }
  try {
    const res = await callAppTool<NonNullable<typeof taskFieldOptionsCache>>('app_get_task_field_options', {});
    taskFieldOptionsCache = { currentUser: res.currentUser, fields: res.fields ?? {} };
    if (res.currentUser?.username) {
      const nick = res.currentUser.nickname ? `${res.currentUser.nickname}(${res.currentUser.username})` : res.currentUser.username;
      $('set-task-user-hint').textContent = nick;
    }
    if (state?.preferences) {
      syncSettingsForm(state.preferences);
    }
    if (showSpinner) {
      label.textContent = '已拉取';
      setTimeout(() => {
        if (label.textContent === '已拉取') label.textContent = '拉取空间选项';
      }, 1500);
    }
  } catch (err) {
    showError((err as Error).message);
    if (showSpinner) label.textContent = '拉取空间选项';
  } finally {
    if (showSpinner) {
      btn.disabled = false;
      btn.classList.remove('is-spinning');
    }
  }
}

async function withRefreshFeedback(
  btn: HTMLButtonElement,
  labelEl: HTMLElement,
  idleText: string,
  task: () => Promise<void>,
) {
  btn.disabled = true;
  btn.classList.add('is-spinning');
  labelEl.textContent = '刷新中...';
  try {
    await task();
    labelEl.textContent = '已刷新';
    setTimeout(() => {
      if (labelEl.textContent === '已刷新') labelEl.textContent = idleText;
    }, 1500);
  } catch (err) {
    labelEl.textContent = idleText;
    throw err;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-spinning');
  }
}

function bindEvents() {
  document.querySelectorAll<HTMLButtonElement>('.pt-tab').forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab!);
  });

  $('btn-ov-go-pr').onclick = () => switchTab('pr');
  $('btn-ov-go-team').onclick = () => switchTab('team');
  $('btn-ov-go-ci').onclick = () => switchTab('ci');
  $('ov-select-pipeline').onchange = (e) => loadOverviewPipelineRuns((e.target as HTMLSelectElement).value);
  $('btn-ov-refresh-ci').onclick = () => loadOverviewPipelineRuns(($('ov-select-pipeline') as HTMLSelectElement).value, true);

  $('btn-open-login').onclick = () => setPage('login');
  $('btn-login-back').onclick = () => setPage('workspace');
  $('btn-setup-switch-account').onclick = () => setPage('login');
  $('btn-setup-cancel').onclick = () => setPage('workspace');
  $('step-crumb-1').onclick = () => {
    renderTenantSetupList();
    setPage('setup-tenant');
  };
  $('setup-space-search').oninput = () => renderSpaceSetupList();
  $('setup-space-collected-only').onchange = () => {
    showError();
    loadSpaces(undefined, true);
  };

  $('btn-setup-refresh').onclick = async () => {
    showError();
    await withRefreshFeedback(
      $('btn-setup-refresh') as HTMLButtonElement,
      $('setup-refresh-label'),
      '刷新列表',
      async () => {
        if (currentPage === 'setup-tenant') {
          tenantsCache = [];
          await loadTenants(true);
        } else if (currentPage === 'setup-space') {
          spacesByTenantCache.clear();
          await loadSpaces(undefined, true, true);
        }
      },
    );
  };
  $('btn-context-crumb').onclick = () => openSpaceSwitchWizard();
  $('btn-settings-switch-context').onclick = () => openContextSetup();
  $('btn-refresh').onclick = async () => {
    showError();
    await withRefreshFeedback(
      $('btn-refresh') as HTMLButtonElement,
      $('workspace-refresh-label'),
      '刷新数据',
      async () => {
        await refreshState(false, true);
        await refreshDomainData(true);
      },
    );
  };

  $('btn-do-login').onclick = async () => {
    const host = ($('login-host') as HTMLInputElement).value.trim();
    const token = ($('login-token') as HTMLInputElement).value.trim();
    const profile = ($('login-profile') as HTMLInputElement).value.trim() || 'personal';
    const method = ($('login-method') as HTMLSelectElement).value as 'pat' | 'oauth' | 'enterprise';
    const insecureStorage = ($('login-insecure') as HTMLInputElement).checked;
    if (!host || !token) {
      showError('请填写 Gitee 服务地址与访问令牌');
      return;
    }
    const btn = $('btn-do-login') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = '正在验证登录...';
    try {
      showError();
      await callAppTool('app_auth_login', { host, token, profile, method, insecureStorage });
      ($('login-token') as HTMLInputElement).value = '';
      tenantsCache = [];
      spacesByTenantCache.clear();
      await refreshState(false);
      await openContextSetup();
    } catch (err) {
      showError((err as Error).message);
    } finally {
      btn.disabled = false;
      btn.textContent = '登录并继续';
    }
  };

  $('btn-toggle-star').onclick = async () => {
    const repo = activeCodeWorkspace?.repoFullPath || state?.preferences.activeRepo;
    if (!repo) return;
    await callAppTool('app_toggle_preferred_repo', { fullPath: repo });
    await refreshState(false);
    await loadRepos();
  };

  $('btn-code-go-settings').onclick = () => switchTab('settings');
  $('btn-pr-go-settings').onclick = () => switchTab('settings');
  $('btn-refresh-code-ws').onclick = () => loadCodeWorkspace(undefined, false);
  $('select-local-repo').onchange = (e) => loadCodeWorkspace((e.target as HTMLSelectElement).value, true);
  $('pr-target-branch').onchange = () => loadCodeWorkspace(undefined, false);

  const openNewBranchBar = () => {
    $('code-new-branch-bar').classList.remove('hidden');
    const input = $('code-new-branch-input') as HTMLInputElement;
    input.focus();
  };
  const closeNewBranchBar = () => {
    $('code-new-branch-bar').classList.add('hidden');
    ($('code-new-branch-input') as HTMLInputElement).value = '';
  };
  $('btn-toggle-new-branch').onclick = () => {
    if ($('code-new-branch-bar').classList.contains('hidden')) {
      openNewBranchBar();
    } else {
      closeNewBranchBar();
    }
  };
  $('btn-quick-new-branch').onclick = openNewBranchBar;
  $('btn-cancel-new-branch').onclick = closeNewBranchBar;

  const runBranchSwitch = async (branch: string, create: boolean) => {
    if (!activeCodeWorkspace?.repoRoot) return;
    showError();
    const res = await callAppTool<{
      switchedTo?: string;
      localWorkspaces?: Array<{
        repoRoot: string;
        name: string;
        repoFullPath?: string;
        branch?: string;
        dirtyCount: number;
        aheadCount: number;
      }>;
      activeWorkspace?: CodeWorkspaceSummary | null;
    }>('app_switch_code_branch', {
      workspacePath: activeCodeWorkspace.repoRoot,
      branch,
      create,
      targetBranch: getSelectedTargetBranch(),
    });
    if (res.localWorkspaces) {
      renderCodeWorkspace(res.localWorkspaces, res.activeWorkspace ?? null);
    } else {
      await loadCodeWorkspace(activeCodeWorkspace.repoRoot, false);
    }
    if (create) closeNewBranchBar();
  };

  $('select-local-branch').onchange = async (e) => {
    const nextBranch = (e.target as HTMLSelectElement).value;
    if (!nextBranch || nextBranch === activeCodeWorkspace?.branch) return;
    try {
      await runBranchSwitch(nextBranch, false);
    } catch (err) {
      showError((err as Error).message);
      await loadCodeWorkspace(activeCodeWorkspace?.repoRoot, false);
    }
  };

  $('btn-confirm-new-branch').onclick = async () => {
    const branchName = ($('code-new-branch-input') as HTMLInputElement).value.trim();
    if (!branchName) {
      showError('请输入新分支名称（例如 feat/xxx）');
      return;
    }
    const btn = $('btn-confirm-new-branch') as HTMLButtonElement;
    btn.disabled = true;
    try {
      await runBranchSwitch(branchName, true);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      btn.disabled = false;
    }
  };

  $('btn-generate-pr-draft').onclick = async () => {
    if (!activeCodeWorkspace?.repoRoot) {
      showError('请先在设置中配置本地 Git 仓库目录并选择仓库');
      return;
    }
    const sameBranch = Boolean(activeCodeWorkspace.sameBranch ?? (activeCodeWorkspace.branch && activeCodeWorkspace.branch === activeCodeWorkspace.targetBranch));
    const btn = $('btn-generate-pr-draft') as HTMLButtonElement;
    const labelEl = $('pr-draft-btn-label');
    const prev = labelEl.textContent || (sameBranch ? 'AI 生成 Commit Message' : 'AI 生成 Commit 与 PR 草稿');
    btn.disabled = true;
    labelEl.textContent = 'AI 分析改动中...';
    try {
      showError();
      const targetBranch = getSelectedTargetBranch();
      const repoFullPath = activeCodeWorkspace.repoFullPath || state?.preferences.activeRepo || undefined;
      const prStorySel = $('pr-story-select') as HTMLSelectElement;
      const linkedTaskKey = sameBranch ? undefined : prStorySel.value || undefined;
      const linkedTaskTitle = linkedTaskKey ? prStorySel.selectedOptions[0]?.textContent?.trim() : undefined;
      const res = await callAppTool<{
        workspace?: CodeWorkspaceSummary;
        draft?: { commitMessage: string; title: string; body: string; usedLlm: boolean };
      }>('app_generate_pr_draft', {
        workspacePath: activeCodeWorkspace.repoRoot,
        targetBranch,
        repoFullPath,
        linkedTaskKey,
        linkedTaskTitle,
        commitOnly: sameBranch,
      });
      if (res.workspace) {
        activeCodeWorkspace = res.workspace;
      }
      if (res.draft) {
        if (res.draft.commitMessage) {
          ($('pr-commit-message') as HTMLInputElement).value = res.draft.commitMessage;
        }
        if (!sameBranch) {
          ($('pr-title') as HTMLInputElement).value = res.draft.title;
          ($('pr-body') as HTMLTextAreaElement).value = res.draft.body;
        }
        $('pr-draft-source-hint').textContent = res.draft.usedLlm
          ? sameBranch
            ? '✓ 直连模型已生成 Commit Message，确认后即可提交'
            : '✓ 直连模型已生成草稿，请确认或微调后推送创建 PR'
          : '✓ 已根据本地改动生成草稿（配置直连模型 Key 后可获得智能语义总结）';
      }
    } catch (err) {
      showError((err as Error).message);
    } finally {
      btn.disabled = false;
      labelEl.textContent = prev;
      updateCodeModeUI(activeCodeWorkspace);
    }
  };

  $('pr-push-same-branch').onchange = () => updateCodeModeUI(activeCodeWorkspace);

  const executeAutoPrOrCommit = async (skipAuditHook = false) => {
    if (!activeCodeWorkspace?.repoRoot) {
      showError('请先选择本地 Git 仓库目录');
      return;
    }
    const sameBranch = Boolean(activeCodeWorkspace.sameBranch ?? (activeCodeWorkspace.branch && activeCodeWorkspace.branch === activeCodeWorkspace.targetBranch));
    const pushChanges = sameBranch ? ($('pr-push-same-branch') as HTMLInputElement).checked : true;
    const title = ($('pr-title') as HTMLInputElement).value.trim();
    if (!sameBranch && !title) {
      showError('请先填写 PR 标题（或点击上方 AI 生成草稿）');
      return;
    }
    const commitMessage = ($('pr-commit-message') as HTMLInputElement).value.trim();
    if (activeCodeWorkspace.dirtyCount > 0 && !commitMessage) {
      showError('检测到未提交改动，请先填写 Commit Message');
      return;
    }

    const btn = $('btn-submit-auto-pr') as HTMLButtonElement;
    const retryBtn = $('btn-retry-skip-audit') as HTMLButtonElement;
    const labelEl = $('pr-submit-btn-label');
    const prev = labelEl.textContent || '确认提交';
    btn.disabled = true;
    retryBtn.disabled = true;
    labelEl.textContent = pushChanges
      ? sameBranch
        ? '提交并推送中（等待钩子检测）...'
        : '推送并创建 PR 中（等待钩子检测）...'
      : '执行 Git Commit 中...';
    const resultEl = $('pr-created-result');
    const hookConfirmEl = $('pr-hook-confirm-bar');
    const hookLogEl = $('pr-hook-log-box');
    resultEl.classList.add('hidden');
    hookConfirmEl.classList.add('hidden');
    hookLogEl.classList.add('hidden');

    try {
      showError();
      const targetBranch = getSelectedTargetBranch();
      const repoFullPath = activeCodeWorkspace.repoFullPath || state?.preferences.activeRepo || undefined;
      const body = ($('pr-body') as HTMLTextAreaElement).value.trim() || undefined;
      const removeSourceBranch = ($('pr-remove-source') as HTMLInputElement).checked;
      const res = await callAppTool<{
        ok?: boolean;
        commitOnly?: boolean;
        committed?: boolean;
        pushed?: boolean;
        branch?: string;
        targetBranch?: string;
        hookOutput?: string;
        needsHookConfirmation?: boolean;
        error?: string;
        pr?: { number?: string; title?: string; url?: string; state?: string };
      }>(
        'app_submit_auto_pr',
        {
          workspacePath: activeCodeWorkspace.repoRoot,
          title: sameBranch ? undefined : title,
          body: sameBranch ? undefined : body,
          targetBranch,
          repoFullPath,
          commitMessage: commitMessage || undefined,
          removeSourceBranch: sameBranch ? false : removeSourceBranch,
          commitOnly: sameBranch,
          pushChanges,
          skipAuditHook,
        },
        320_000,
      );

      if (res.hookOutput?.trim()) {
        hookLogEl.textContent = res.hookOutput.trim();
        hookLogEl.classList.remove('hidden');
      }

      if (res.needsHookConfirmation) {
        $('pr-hook-confirm-msg').textContent = res.committed
          ? '本地 Commit 已完成，但推送触发的安全审计钩子发现漏洞提示（非终端无法交互 y/N）。是否忽略审计提示并继续推送？'
          : '推送触发的安全审计钩子发现漏洞提示（非终端无法交互 y/N）。是否忽略审计提示并继续推送？';
        hookConfirmEl.classList.remove('hidden');
        void loadCodeWorkspace(activeCodeWorkspace.repoRoot, false);
        return;
      }

      if (res.commitOnly) {
        const summaryTitle = res.committed && res.pushed
          ? `Commit 已提交并推送至 origin/${res.branch || activeCodeWorkspace.branch || ''}`
          : res.committed
            ? `Commit 已提交到当前分支 ${res.branch || activeCodeWorkspace.branch || ''}`
            : `已将本地提交推送至 origin/${res.branch || activeCodeWorkspace.branch || ''}`;
        resultEl.innerHTML = `
          <div class="pt-draft-header">
            <div class="pt-draft-title">
              <i data-lucide="check" class="icon-xs"></i>
              <span class="strong">${escapeHtml(summaryTitle)}</span>
            </div>
          </div>
          ${commitMessage && res.committed ? `<div class="pt-draft-summary mono">${escapeHtml(commitMessage)}</div>` : ''}
        `;
        resultEl.classList.remove('hidden');
        if (res.committed) {
          ($('pr-commit-message') as HTMLInputElement).value = '';
        }
        renderLucideIcons();
        void loadCodeWorkspace(activeCodeWorkspace.repoRoot, false);
        void loadOverview();
        return;
      }

      const prNum = res.pr?.number ? `#${res.pr.number}` : '';
      const prUrl = res.pr?.url || '';
      const commitNote = res.committed ? '已提交并推送代码' : '已推送本地提交';
      resultEl.innerHTML = `
        <div class="pt-draft-header">
          <div class="pt-draft-title">
            <i data-lucide="check" class="icon-xs"></i>
            <span class="strong">PR ${escapeHtml(prNum)} 创建成功（${escapeHtml(commitNote)}）</span>
          </div>
          ${prUrl ? '<button type="button" id="btn-copy-created-pr" class="pt-pill-btn"><i data-lucide="copy" class="icon-xs"></i><span>复制链接</span></button>' : ''}
        </div>
        <div class="pt-draft-summary">${escapeHtml(res.pr?.title || title)}</div>
        ${prUrl ? `<div><a class="pt-pr-link" href="${escapeHtml(prUrl)}" target="_blank" rel="noopener">${escapeHtml(prUrl)}</a></div>` : ''}
      `;
      resultEl.classList.remove('hidden');
      if (res.committed) {
        ($('pr-commit-message') as HTMLInputElement).value = '';
      }
      if (prUrl) {
        $('btn-copy-created-pr').onclick = async () => {
          await navigator.clipboard.writeText(prUrl);
          $('btn-copy-created-pr').innerHTML = '<i data-lucide="check" class="icon-xs"></i><span>已复制</span>';
          renderLucideIcons();
        };
      }
      renderLucideIcons();
      void loadCodeWorkspace(activeCodeWorkspace.repoRoot, false);
      void loadOverview();
    } catch (err) {
      const e = err as Error & { data?: { hookOutput?: string; committed?: boolean } };
      if (e.data?.hookOutput?.trim()) {
        hookLogEl.textContent = e.data.hookOutput.trim();
        hookLogEl.classList.remove('hidden');
      }
      if (e.data?.committed) {
        void loadCodeWorkspace(activeCodeWorkspace.repoRoot, false);
      }
      showError(e.message);
    } finally {
      btn.disabled = false;
      retryBtn.disabled = false;
      labelEl.textContent = prev;
      updateCodeModeUI(activeCodeWorkspace);
    }
  };

  $('btn-submit-auto-pr').onclick = () => executeAutoPrOrCommit(false);
  $('btn-retry-skip-audit').onclick = () => executeAutoPrOrCommit(true);
  $('btn-cancel-hook-confirm').onclick = () => {
    $('pr-hook-confirm-bar').classList.add('hidden');
  };

  $('select-sprint').onchange = (e) => loadStories((e.target as HTMLSelectElement).value);
  $('story-search').oninput = () => {
    window.clearTimeout(storySearchTimer);
    storySearchTimer = window.setTimeout(() => {
      void loadStories(($('select-sprint') as HTMLSelectElement).value);
    }, 220);
  };
  $('select-story').onchange = (e) => {
    const key = (e.target as HTMLSelectElement).value;
    $('new-task-parent-badge').textContent = key ? `挂载于 ${key}` : '未选 Story';
  };

  $('btn-mode-daily').onclick = () => applyWorklogModeUI('daily', true);
  $('btn-mode-weekly').onclick = () => applyWorklogModeUI('weekly', true);

  const runIndependentDraft = async (btnEl: HTMLButtonElement) => {
    const prevHtml = btnEl.innerHTML;
    btnEl.disabled = true;
    btnEl.textContent = '识别中...';
    try {
      showError();
      const res = await callAppTool<{
        preferences?: SnapshotState['preferences'];
        taskDraft?: SnapshotState['preferences']['taskDraft'];
      }>('app_auto_draft_task', {
        workspacePath: state?.git?.repoRoot,
        mode: currentWorklogMode,
      });
      if (state && res.preferences) {
        state = { ...state, preferences: res.preferences };
      }
      renderTaskDraft(res.taskDraft, true);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      btnEl.disabled = false;
      btnEl.innerHTML = prevHtml;
      renderLucideIcons();
    }
  };

  $('btn-agent-match-story').onclick = async () => {
    const btn = $('btn-agent-match-story') as HTMLButtonElement;
    const sprintId = ($('select-sprint') as HTMLSelectElement).value;
    const isWeekly = currentWorklogMode === 'weekly';
    const rawExecMode: AiMatchExecutionMode =
      state?.preferences.teamSettings?.aiMatchExecution ??
      ((($('set-team-ai-exec') as HTMLSelectElement).value || 'chat') as AiMatchExecutionMode);
    const execMode: AiMatchExecutionMode =
      rawExecMode === 'direct_api' || (!canMessageHost && isAiModelUsable(state?.preferences.aiModel))
        ? 'direct_api'
        : rawExecMode;
    const statusTarget = isWeekly ? $('weekly-batch-result') : $('new-task-result');
    const modeTag = isWeekly ? 'weekly' : 'daily';

    if (execMode === 'direct_api') {
      const mySeq = ++silentMatchSeq;
      const prevHtml = btn.innerHTML;
      btn.disabled = true;
      $('agent-match-label').textContent = '模型总结中...';
      statusTarget.textContent = '正在调用模型快速总结 Git 提交与匹配 Story...';
      try {
        showError();
        const res = await callAppTool<{
          ok: boolean;
          reused?: boolean;
          durationMs?: number;
          taskDraft?: SnapshotState['preferences']['taskDraft'];
          preferences?: SnapshotState['preferences'];
        }>('app_run_direct_ai_draft', {
          workspacePath: state?.git?.repoRoot,
          mode: modeTag,
          sprintId: sprintId || undefined,
          force: true,
        });
        if (state && res.preferences) {
          state = { ...state, preferences: res.preferences };
        }
        renderTaskDraft(res.taskDraft, true);
        const secs = Math.max(0.1, Math.round((res.durationMs ?? 0) / 100) / 10);
        statusTarget.textContent = `✓ 模型识别完成 (${secs}s)`;
      } catch (err) {
        statusTarget.textContent = '';
        showError((err as Error).message);
      } finally {
        if (mySeq === silentMatchSeq) {
          btn.disabled = false;
          btn.innerHTML = prevHtml;
          $('agent-match-label').textContent = isWeekly ? 'AI 识别本周工作' : 'AI 识别今日工作';
          renderLucideIcons();
        }
      }
      return;
    }

    if (!canMessageHost) {
      await runIndependentDraft(btn);
      return;
    }

    const isSilent = execMode === 'silent';

    const mySeq = ++silentMatchSeq;
    const prevGeneratedAt = state?.preferences.taskDraft?.generatedAt ?? '';
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    $('agent-match-label').textContent = '准备 Git 上下文...';
    statusTarget.textContent = '正在极速读取本地 Git 提交与迭代 Story...';

    try {
      showError();
      const [prep] = await Promise.all([
        callAppTool<{
          activity: {
            mode: WorklogMode;
            date: string;
            weekStart: string;
            weekEnd: string;
            effectiveEnd: string;
            elapsedWorkdays: number;
            sourceSummary: string;
            localRepos: Array<{
              repoRoot: string;
              branch?: string;
              todayCommits: string[];
              todayCommitStats?: string;
            }>;
          };
          commitFingerprint: string;
        }>('app_prepare_ai_context', {
          workspacePath: state?.git?.repoRoot,
          mode: modeTag,
          sprintId,
        }),
        storiesCache.length === 0 ? loadStories(sprintId || undefined) : Promise.resolve(),
      ]);

      const { activity, commitFingerprint } = prep;
      const totalCommits = activity.localRepos.reduce((sum, r) => sum + r.todayCommits.length, 0);
      if (totalCommits === 0) {
        await runIndependentDraft(btn);
        statusTarget.textContent = isWeekly ? '暂未检测到本周 Git 提交' : '暂未检测到今日 Git 提交';
        return;
      }

      if (
        state?.preferences.taskDraft &&
        state.preferences.taskDraft.commitFingerprint === commitFingerprint
      ) {
        renderTaskDraft(state.preferences.taskDraft, true);
        statusTarget.textContent = '✓ 提交无新增变化，已秒复用上次识别结果（点清除/重置可重算）';
        return;
      }

      const repoBlocks = activity.localRepos
        .filter((r) => r.todayCommits.length > 0)
        .map((r) => {
          const statLines = (r.todayCommitStats || '').split('\n').slice(0, 35).join('\n');
          return [
            `仓库: ${r.repoRoot} (分支: ${r.branch || '-'})`,
            `提交:\n${r.todayCommits.map((c) => `- ${c}`).join('\n')}`,
            statLines ? `文件改动统计:\n${statLines}` : '',
          ]
            .filter(Boolean)
            .join('\n');
        })
        .join('\n\n')
        .slice(0, 2800);

      const storyLines = storiesCache.length
        ? storiesCache.map((s) => `- ${s.key}: ${s.name} [${s.status}]`).join('\n')
        : '（暂无 Story 列表，请直接总结标题）';

      const ruleBlock = isWeekly
        ? [
            `模式: weekly（本周 ${activity.weekStart} ~ ${activity.effectiveEnd}，已过 ${activity.elapsedWorkdays} 个工作日）`,
            `拆分规则: **必须按「提交日期 + Story」拆分**，每条 Task 只能覆盖一天（startDate=endDate，workloadDays 为当天 1 人天的分摊）；同一个 Story 跨多天必须逐日拆，同一天匹配多个不同 Story 时每个 Story 各生成 1 条，禁止把所有提交都归到同一个 Story。parentKey 必须是该 Task 对应提交真实匹配的 Story，没有明确匹配时留空；不虚构未来日期；最多 5 条。`,
          ].join('\n')
        : `模式: daily（今日 ${activity.date}），匹配 1~3 个候选 Story 并生成精简 Task 标题（建议人天 1）。`;

      const promptText = [
        `请直接根据以下已收集好的 Git 提交与迭代 Story 生成工时草稿（sprintId: ${sprintId || '当前迭代'}）：`,
        ruleBlock,
        ``,
        `## Git 提交与文件变更`,
        repoBlocks,
        ``,
        `## 当前迭代可选 Story`,
        storyLines,
        ``,
        `重要：**请勿**再调用 team_collect_today_activity、team_list_sprint_stories、open_devops_panel 或任何终端/git 命令。请直接分析上方信息，**仅调用 1 次 \`team_stage_task_draft\`**（参数需带 \`mode: "${modeTag}"\`, \`sprintId: "${sprintId || ''}"\`, \`sourceSummary: ${JSON.stringify(activity.sourceSummary)}\`, \`commitFingerprint: ${JSON.stringify(commitFingerprint)}\`）保存草稿，并用一句话简要答复匹配结果即可。`,
      ].join('\n');

      $('agent-match-label').textContent = isSilent ? '后台识别中...' : 'AI 识别中...';
      statusTarget.textContent = isSilent
        ? '已启动后台静默识别（不插入当前对话），完成后自动回填...'
        : '已发送给当前对话模型（1 轮直填中），完成后将自动回填草稿...';

      const sendParams = isSilent
        ? ({
            role: 'user',
            content: [{ type: 'text', text: promptText }],
            _meta: { 'com.google.antigravity/message': { target: 'new' } },
          } as Parameters<typeof app.sendMessage>[0])
        : {
            role: 'user' as const,
            content: [{ type: 'text' as const, text: promptText }],
          };

      const sendRes = await app.sendMessage(sendParams);
      if (sendRes?.isError) {
        throw new Error(
          isSilent
            ? '启动后台静默会话失败，可在「设置 → AI 识别执行方式」切换为当前对话模式重试'
            : '发送给当前对话失败，请稍后重试',
        );
      }

      const meta = (sendRes as { _meta?: Record<string, { conversationId?: string }> })?._meta;
      const bgConversationId = isSilent ? meta?.['com.google.antigravity/message']?.conversationId : undefined;

      // Poll lightweight preferences store (0.2ms/tick) so panel updates the moment team_stage_task_draft writes
      const deadline = Date.now() + (isSilent ? 90_000 : 60_000);
      let filled = false;
      while (Date.now() < deadline && mySeq === silentMatchSeq) {
        await new Promise((r) => setTimeout(r, 800));
        if (mySeq !== silentMatchSeq) return;
        const polled = await callAppTool<{
          taskDraft?: SnapshotState['preferences']['taskDraft'];
          preferences?: SnapshotState['preferences'];
        }>('app_poll_task_draft', {});
        const nextGen = polled.taskDraft?.generatedAt;
        if (nextGen && nextGen !== prevGeneratedAt) {
          if (state && polled.preferences) {
            state = { ...state, preferences: polled.preferences };
          }
          renderTaskDraft(polled.taskDraft, true);
          let cleanupNote = '';
          if (bgConversationId) {
            const cleanRes = await callAppTool<{ ok?: boolean }>(
              'app_cleanup_conversation',
              { conversationId: bgConversationId },
            ).catch(() => ({ ok: false }));
            if (cleanRes?.ok) cleanupNote = '（已自动清理临时会话）';
          }
          statusTarget.textContent = `✓ AI 识别完成并已回填草稿${cleanupNote}`;
          filled = true;
          break;
        }
      }
      if (!filled && mySeq === silentMatchSeq) {
        statusTarget.textContent = '识别耗时较长，完成后可点击右上角「刷新数据」查看回填结果';
      }
    } catch (err) {
      showError((err as Error).message);
      statusTarget.textContent = '';
    } finally {
      if (mySeq === silentMatchSeq) {
        btn.disabled = false;
        btn.innerHTML = prevHtml;
        $('agent-match-label').textContent = isWeekly ? 'AI 识别本周工作' : 'AI 识别今日工作';
        renderLucideIcons();
      }
    }
  };

  $('btn-clear-draft').onclick = async () => {
    silentMatchSeq += 1;
    const res = await callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_clear_task_draft', {});
    if (state && res.preferences) {
      state = { ...state, preferences: res.preferences };
    }
    renderTaskDraft(undefined);
  };

  const today = new Date().toISOString().slice(0, 10);
  // New Task under Story (single start/end date -> fills Planned & Actual date regions + optional auto-transition)
  ($('new-task-start') as HTMLInputElement).value = today;
  ($('new-task-end') as HTMLInputElement).value = today;
  let workloadManuallyEdited = false;

  function calcWeekdays(startStr: string, endStr: string): number {
    if (!startStr || !endStr || endStr < startStr) return 1;
    const s = new Date(`${startStr}T00:00:00Z`);
    const e = new Date(`${endStr}T00:00:00Z`);
    let count = 0;
    const cur = new Date(s);
    while (cur <= e && count < 60) {
      const d = cur.getUTCDay();
      if (d !== 0 && d !== 6) count += 1;
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return count || 1;
  }

  function updateNewTaskPreview() {
    const startDate = ($('new-task-start') as HTMLInputElement).value;
    const endDate = ($('new-task-end') as HTMLInputElement).value;
    if (!workloadManuallyEdited && startDate && endDate) {
      ($('new-task-workload') as HTMLInputElement).value = String(calcWeekdays(startDate, endDate));
    }
    const workload = ($('new-task-workload') as HTMLInputElement).value || '1';
    const autoTrans = ($('new-task-auto-transition') as HTMLInputElement).checked;
    const flowNote = autoTrans ? ' · 自动流转 → 工时核对中' : '';
    $('new-task-time-preview').textContent = startDate && endDate
      ? `计划/实际时间同步填入: ${startDate} ~ ${endDate} · 工作量: ${workload} 人天${flowNote}`
      : '请选择开始与结束日期';
  }

  $('btn-date-today').onclick = () => {
    const t = new Date().toISOString().slice(0, 10);
    ($('new-task-start') as HTMLInputElement).value = t;
    ($('new-task-end') as HTMLInputElement).value = t;
    workloadManuallyEdited = false;
    updateNewTaskPreview();
  };

  $('btn-date-week').onclick = () => {
    const now = new Date();
    const day = now.getDay() || 7;
    const monday = new Date(now);
    monday.setDate(now.getDate() - day + 1);
    const friday = new Date(monday);
    friday.setDate(monday.getDate() + 4);
    ($('new-task-start') as HTMLInputElement).value = monday.toISOString().slice(0, 10);
    ($('new-task-end') as HTMLInputElement).value = friday.toISOString().slice(0, 10);
    workloadManuallyEdited = false;
    updateNewTaskPreview();
  };

  $('new-task-start').onchange = updateNewTaskPreview;
  $('new-task-end').onchange = updateNewTaskPreview;
  $('new-task-auto-transition').onchange = updateNewTaskPreview;
  $('new-task-workload').oninput = () => {
    workloadManuallyEdited = true;
    updateNewTaskPreview();
  };
  updateNewTaskPreview();

  $('btn-go-task-settings').onclick = () => switchTab('settings');
  $('btn-weekly-go-settings').onclick = () => switchTab('settings');

  $('btn-weekly-add-row').onclick = () => {
    const usedDays = weeklyRows
      .filter((r) => r.checked)
      .reduce((sum, r) => sum + (Number.isFinite(r.workloadDays) ? r.workloadDays : 0), 0);
    const remain = Math.max(0.5, Number((5 - usedDays).toFixed(1)));
    weeklyRows.push(makeDefaultWeeklyRow(remain));
    renderWeeklyRows();
  };

  $('btn-weekly-continue').onclick = () => startWeeklySupplement();

  $('btn-clear-weekly-draft').onclick = async () => {
    silentMatchSeq += 1;
    const res = await callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_clear_task_draft', {});
    if (state && res.preferences) {
      state = { ...state, preferences: res.preferences };
    }
    weeklyRows = [makeDefaultWeeklyRow(5)];
    lastAppliedWeeklySig = '';
    $('weekly-draft-bar').classList.add('hidden');
    $('weekly-batch-result').textContent = '';
    renderWeeklyRows();
  };

  $('btn-create-weekly-tasks').onclick = async () => {
    const sprintId = ($('select-sprint') as HTMLSelectElement).value || undefined;
    const autoTransitionToCheck = ($('weekly-auto-transition') as HTMLInputElement).checked;
    const selected = weeklyRows
      .map((r, idx) => ({ ...r, idx }))
      .filter((r) => r.checked);

    if (selected.length === 0) {
      showError('请至少勾选一条需要创建的 Task');
      return;
    }
    for (const row of selected) {
      if (!row.parentKey) {
        showError(`请为已勾选的 Task ${row.idx + 1} 选择归属 Story`);
        return;
      }
      if (!row.title.trim() || !row.startDate || !row.endDate) {
        showError(`请补全 Task ${row.idx + 1} 的标题与起止日期`);
        return;
      }
    }

    const btn = $('btn-create-weekly-tasks') as HTMLButtonElement;
    btn.disabled = true;
    $('weekly-submit-label').textContent = autoTransitionToCheck ? '批量创建并流转中...' : '批量创建中...';
    try {
      showError();
      const res = await callAppTool<{
        ok: boolean;
        createdCount: number;
        failedCount: number;
        results: Array<{ index: number; ok: boolean; key?: string; error?: string }>;
        preferences?: SnapshotState['preferences'];
      }>('app_create_tasks_batch', {
        tasks: selected.map((r) => ({
          title: r.title.trim(),
          parentKey: r.parentKey || undefined,
          sprintId,
          startDate: r.startDate,
          endDate: r.endDate,
          workloadDays: r.workloadDays,
          autoTransitionToCheck,
        })),
      });
      if (state && res.preferences) {
        state = { ...state, preferences: res.preferences };
      }

      const createdKeys = res.results
        .filter((r) => Boolean(r.key))
        .map((r) => r.key as string);
      const createdIndices = new Set<number>();
      res.results.forEach((result, resultIndex) => {
        if (!result.key) return;
        const selectedRow = selected[resultIndex];
        if (selectedRow) createdIndices.add(selectedRow.idx);
      });
      const remainingRows = weeklyRows.filter((_, idx) => !createdIndices.has(idx));
      const firstErr = res.results.find((r) => !r.ok)?.error;
      if (firstErr) showError(firstErr);

      if (remainingRows.length === 0 && createdKeys.length > 0) {
        const record = res.preferences?.weeklyCreation ?? getCurrentWeeklyCreation();
        showWeeklyCompletion(
          record ?? {
            weekStart: getWeekBoundsStrings().monday,
            workloadDays: Number(
              selected.reduce((sum, row) => sum + (Number.isFinite(row.workloadDays) ? row.workloadDays : 0), 0).toFixed(2),
            ),
            keys: createdKeys,
            updatedAt: new Date().toISOString(),
          },
          '',
          res.failedCount,
          true,
        );
      } else {
        weeklyRows = remainingRows;
        showWeeklyEditor();
        $('weekly-draft-bar').classList.add('hidden');
        if (res.failedCount > 0) {
          $('weekly-batch-result').textContent =
            createdKeys.length > 0
              ? `已创建 ${createdKeys.length} 条，失败 ${res.failedCount} 条；已创建项已从列表移除`
              : `创建失败 ${res.failedCount} 条，请根据错误修改后重试`;
        } else if (remainingRows.length > 0) {
          $('weekly-batch-result').textContent = `✓ 已创建 ${createdKeys.length} 条；${remainingRows.length} 条仍保留在下方`;
        }
        renderWeeklyRows();
      }
      await Promise.all([refreshState(false), loadOverview()]);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      btn.disabled = false;
      updateWeeklySummaryBar();
    }
  };

  $('btn-create-task').onclick = async () => {
    const title = ($('new-task-title') as HTMLInputElement).value.trim();
    const parentKey = ($('select-story') as HTMLSelectElement).value || undefined;
    const sprintId = ($('select-sprint') as HTMLSelectElement).value || undefined;
    const startDate = ($('new-task-start') as HTMLInputElement).value;
    const endDate = ($('new-task-end') as HTMLInputElement).value;
    const workloadDays = Number(($('new-task-workload') as HTMLInputElement).value || '1');
    const autoTransitionToCheck = ($('new-task-auto-transition') as HTMLInputElement).checked;
    if (!title || !startDate || !endDate) {
      showError('请填写 Task 标题并选择起止日期');
      return;
    }
    const btn = $('btn-create-task') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = autoTransitionToCheck ? '创建并流转中...' : '创建中...';
    try {
      showError();
      const res = await callAppTool<{
        item?: Record<string, unknown>;
        transition?: { ok: boolean; targetStatusName?: string };
      }>('app_create_task', {
        title,
        parentKey,
        sprintId,
        startDate,
        endDate,
        workloadDays,
        autoTransitionToCheck,
      });
      const createdKey = String(res.item?.key ?? res.item?.itemKey ?? '');
      const statusText = autoTransitionToCheck ? '（已流转至「工时核对中」）' : '';
      $('new-task-result').textContent = createdKey
        ? `✓ 已创建 ${createdKey}${statusText}`
        : `✓ Task 已创建${statusText}`;
      ($('new-task-title') as HTMLInputElement).value = '';
      workloadManuallyEdited = false;
      await Promise.all([refreshState(false), loadOverview()]);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<i data-lucide="check" class="icon-xs"></i><span>创建 Task 并提交核对</span>';
      renderLucideIcons();
    }
  };

  // Settings Tab handlers (auto-save on toggle/select + explicit Save button)
  $('btn-load-task-fields').onclick = () => loadTaskFieldOptions(true);

  const flashSaved = (elId: string, msg = '✓ 已保存') => {
    const el = $(elId);
    el.textContent = msg;
    setTimeout(() => {
      if (el.textContent === msg) el.textContent = '';
    }, 1800);
  };

  const saveAiModelSettings = async (clearApiKey = false) => {
    showError();
    const enabled = ($('set-ai-auto-enabled') as HTMLInputElement).checked;
    const baseUrl = ($('set-ai-base-url') as HTMLInputElement).value.trim() || 'https://api.deepseek.com/v1';
    const directModel = ($('set-ai-model') as HTMLInputElement).value.trim() || 'deepseek-chat';
    const autoIntervalMinutes = Number(($('set-ai-interval') as HTMLSelectElement).value || '120');
    const rawKey = ($('set-ai-api-key') as HTMLInputElement).value.trim();
    const hadKey = Boolean(state?.preferences.aiModel?.apiKeyConfigured);
    const source: AiModelSource =
      ($('set-ai-model-source') as HTMLSelectElement).value === 'direct_api' ? 'direct_api' : 'dsh';
    let dshProvider = ($('set-ai-dsh-provider') as HTMLSelectElement).value.trim();
    let dshModelId = ($('set-ai-dsh-model') as HTMLSelectElement).value.trim();
    if (source === 'dsh' && (!dshProvider || !dshModelId)) {
      await loadDshModels(false);
      populateDshSelects(state?.preferences.aiModel?.dshModel);
      dshProvider = ($('set-ai-dsh-provider') as HTMLSelectElement).value.trim();
      dshModelId = ($('set-ai-dsh-model') as HTMLSelectElement).value.trim();
    }
    const currentExec = (($('set-team-ai-exec') as HTMLSelectElement).value || 'chat') as AiMatchExecutionMode;
    const nextExec: AiMatchExecutionMode = clearApiKey
      ? currentExec === 'direct_api'
        ? 'chat'
        : currentExec
      : !hadKey && rawKey
        ? 'direct_api'
        : currentExec;

    const worklogMode = ($('set-team-worklog-mode') as HTMLSelectElement).value as WorklogMode;
    const gitOnlySelfCommits = ($('set-team-git-self-only') as HTMLInputElement).checked;

    const res = await callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_save_settings', {
      teamSettings: { worklogMode, gitOnlySelfCommits, aiMatchExecution: nextExec },
      aiModel: {
        enabled,
        source,
        dshModel: {
          followDefault: false,
          provider: dshProvider,
          model: dshModelId,
          reasoningEffort: '',
        },
        baseUrl,
        model: directModel,
        autoIntervalMinutes,
        ...(rawKey ? { apiKey: rawKey } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
      },
    });
    if (state && res.preferences) {
      state = { ...state, preferences: res.preferences };
      syncSettingsForm(res.preferences);
    }
    flashSaved('set-ai-saved-msg', !hadKey && rawKey ? '✓ Key 已保存，已自动启用直连模式' : '✓ 已自动保存');
  };

  $('set-ai-auto-enabled').onchange = () => saveAiModelSettings(false);
  $('set-ai-interval').onchange = () => saveAiModelSettings(false);
  $('set-ai-base-url').onchange = () => saveAiModelSettings(false);
  $('set-ai-model').onchange = () => saveAiModelSettings(false);
  $('set-ai-model-source').onchange = async () => {
    const source: AiModelSource =
      ($('set-ai-model-source') as HTMLSelectElement).value === 'direct_api' ? 'direct_api' : 'dsh';
    applyAiModelVisibility(source);
    if (source === 'dsh') {
      if (!dshModelCatalog) await loadDshModels(false);
      populateDshSelects(state?.preferences.aiModel?.dshModel);
      updateDshModelStatus();
    }
    void saveAiModelSettings(false);
  };
  $('set-ai-dsh-provider').onchange = () => {
    populateDshSelects({ provider: ($('set-ai-dsh-provider') as HTMLSelectElement).value, model: '' });
    updateDshModelStatus();
    void saveAiModelSettings(false);
  };
  $('set-ai-dsh-model').onchange = () => {
    populateDshSelects({
      provider: ($('set-ai-dsh-provider') as HTMLSelectElement).value,
      model: ($('set-ai-dsh-model') as HTMLSelectElement).value,
    });
    updateDshModelStatus();
    void saveAiModelSettings(false);
  };
  $('set-ai-api-key').onchange = () => {
    if (($('set-ai-api-key') as HTMLInputElement).value.trim()) {
      void saveAiModelSettings(false);
    }
  };
  $('btn-clear-ai-key').onclick = () => saveAiModelSettings(true);

  $('btn-test-ai-model').onclick = async () => {
    const btn = $('btn-test-ai-model') as HTMLButtonElement;
    const labelEl = $('ai-test-label');
    const prev = labelEl.textContent || '测试连接';
    btn.disabled = true;
    labelEl.textContent = '测试中...';
    try {
      showError();
      const baseUrl = ($('set-ai-base-url') as HTMLInputElement).value.trim() || undefined;
      const directModel = ($('set-ai-model') as HTMLInputElement).value.trim() || undefined;
      const apiKey = ($('set-ai-api-key') as HTMLInputElement).value.trim() || undefined;
      const source: AiModelSource =
        ($('set-ai-model-source') as HTMLSelectElement).value === 'direct_api' ? 'direct_api' : 'dsh';
      if (source === 'dsh' && !dshModelCatalog) await loadDshModels(false);
      const res = await callAppTool<{ ok: boolean; latencyMs: number; error?: string }>('app_test_ai_model', {
        source,
        ...(source === 'dsh'
          ? {
              dshModel: {
                followDefault: false,
                provider: ($('set-ai-dsh-provider') as HTMLSelectElement).value.trim(),
                model: ($('set-ai-dsh-model') as HTMLSelectElement).value.trim(),
                reasoningEffort: '',
              },
            }
          : { baseUrl, apiKey, model: directModel }),
      });
      flashSaved('set-ai-saved-msg', `✓ 连接成功 (${res.latencyMs}ms)`);
    } catch (err) {
      showError(`模型连接失败：${(err as Error).message}`);
    } finally {
      btn.disabled = false;
      labelEl.textContent = prev;
    }
  };

  const saveTeamModeSettings = async (savedMsgId: 'set-task-saved-msg' | 'set-ai-saved-msg') => {
    showError();
    const worklogMode = ($('set-team-worklog-mode') as HTMLSelectElement).value as WorklogMode;
    const gitOnlySelfCommits = ($('set-team-git-self-only') as HTMLInputElement).checked;
    const aiMatchExecution = (($('set-team-ai-exec') as HTMLSelectElement).value || 'chat') as AiMatchExecutionMode;
    applyWorklogModeUI(worklogMode, false);
    const res = await callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_save_settings', {
      teamSettings: { worklogMode, gitOnlySelfCommits, aiMatchExecution },
    });
    if (state && res.preferences) {
      state = { ...state, preferences: res.preferences };
    }
    flashSaved(savedMsgId, '✓ 已自动保存');
  };

  $('set-team-worklog-mode').onchange = () => saveTeamModeSettings('set-task-saved-msg');
  $('set-team-ai-exec').onchange = () => saveTeamModeSettings('set-ai-saved-msg');
  $('set-team-git-self-only').onchange = () => saveTeamModeSettings('set-task-saved-msg');

  const saveTaskDefaults = async () => {
    let extraValues: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(($('set-task-extra-json') as HTMLInputElement).value || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        extraValues = parsed;
      }
    } catch {
      showError('其他默认字段 JSON 格式不合法');
      return;
    }
    showError();
    const res = await callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_save_settings', {
      teamTaskDefaults: {
        defaultAssigneeCurrentUser: ($('set-task-assignee-self') as HTMLInputElement).checked,
        priority: ($('set-task-priority') as HTMLSelectElement).value || undefined,
        Dropdown2: ($('set-task-cost-owner') as HTMLSelectElement).value || undefined,
        Dropdown_task: ($('set-task-category') as HTMLSelectElement).value || undefined,
        suoshuchanpin: ($('set-task-product') as HTMLSelectElement).value || undefined,
        suoshutuandui: ($('set-task-team') as HTMLSelectElement).value || undefined,
        view_project: ($('set-task-project') as HTMLSelectElement).value || undefined,
        view_project_1697623679961: ($('set-task-customer') as HTMLSelectElement).value || undefined,
        extraValues,
      },
    });
    if (state && res.preferences) {
      state = { ...state, preferences: res.preferences };
    }
    flashSaved('set-task-saved-msg', '✓ 已自动保存');
  };

  [
    'set-task-assignee-self',
    'set-task-priority',
    'set-task-cost-owner',
    'set-task-category',
    'set-task-product',
    'set-task-team',
    'set-task-project',
    'set-task-customer',
    'set-task-extra-json',
  ].forEach((id) => {
    $(id).onchange = saveTaskDefaults;
  });

  const parseExtraPathsInput = () =>
    ($('set-code-extra-paths') as HTMLInputElement).value
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  persistCodeSettings = async (overridePaths?: string[]) => {
    showError();
    const defaultTargetBranch = ($('set-code-target-branch') as HTMLInputElement).value.trim() || 'main';
    const onlyPreferredRepos = ($('set-code-fav-only') as HTMLInputElement).checked;
    const extraWorkspacePaths = overridePaths ?? parseExtraPathsInput();
    const activeRepo = ($('set-code-repo') as HTMLSelectElement).value;
    const res = await callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_save_settings', {
      codeSettings: { defaultTargetBranch, onlyPreferredRepos, extraWorkspacePaths },
      activeRepo,
    });
    if (state && res.preferences) {
      state = { ...state, preferences: res.preferences };
      syncSettingsForm(res.preferences);
    } else if (overridePaths) {
      renderExtraRepoPaths(overridePaths);
    }
    flashSaved('set-code-saved-msg', '✓ 已自动保存');
    void loadRepos();
    void loadCodeWorkspace(undefined, true);
  };

  $('set-code-fav-only').onchange = () => persistCodeSettings?.();
  $('set-code-repo').onchange = () => persistCodeSettings?.();
  $('set-code-extra-paths').onchange = () => persistCodeSettings?.();
  $('set-code-target-branch').onchange = () => persistCodeSettings?.();

  $('btn-toggle-manual-paths').onclick = () => {
    const manualBox = $('set-code-extra-manual');
    const isHidden = manualBox.classList.toggle('hidden');
    if (!isHidden) {
      ($('set-code-extra-paths') as HTMLInputElement).focus();
    }
  };

  $('btn-pick-extra-paths').onclick = async () => {
    const btn = $('btn-pick-extra-paths') as HTMLButtonElement;
    const labelEl = $('set-code-extra-picker-label');
    const prevLabel = labelEl.textContent || '点击选择本地仓库目录...';
    btn.disabled = true;
    labelEl.textContent = '请在系统窗口中选择文件夹...';
    try {
      showError();
      const res = await callAppTool<{
        ok?: boolean;
        canceled?: boolean;
        addedPaths?: string[];
        extraWorkspacePaths?: string[];
        preferences?: SnapshotState['preferences'];
      }>('app_pick_local_folders', {}, 180_000);

      if (res.preferences && state) {
        state = { ...state, preferences: res.preferences };
      }
      if (res.canceled) {
        labelEl.textContent = prevLabel;
        return;
      }
      const nextPaths = res.extraWorkspacePaths ?? res.preferences?.codeSettings.extraWorkspacePaths ?? [];
      renderExtraRepoPaths(nextPaths);
      const addedCount = res.addedPaths?.length ?? 0;
      flashSaved('set-code-saved-msg', addedCount > 0 ? `✓ 已添加 ${addedCount} 个目录` : '✓ 目录已存在');
    } catch (err) {
      labelEl.textContent = prevLabel;
      $('set-code-extra-manual').classList.remove('hidden');
      showError((err as Error).message);
    } finally {
      btn.disabled = false;
    }
  };

  const savePipeSettings = async () => {
    showError();
    const onlyLinkedRepo = ($('set-pipe-linked-only') as HTMLInputElement).checked;
    const overviewPreferFavorites = ($('set-pipe-overview-fav') as HTMLInputElement).checked;
    const activePipelineId = ($('set-pipe-default') as HTMLSelectElement).value;
    const res = await callAppTool<{ preferences?: SnapshotState['preferences'] }>('app_save_settings', {
      pipeSettings: { onlyLinkedRepo, overviewPreferFavorites },
      activePipelineId,
    });
    if (state && res.preferences) {
      state = { ...state, preferences: res.preferences };
      syncSettingsForm(res.preferences);
    }
    flashSaved('set-pipe-saved-msg', '✓ 已自动保存');
    void Promise.all([loadPipelines(), loadOverview()]);
  };

  $('set-pipe-default').onchange = savePipeSettings;
  $('set-pipe-linked-only').onchange = savePipeSettings;
  $('set-pipe-overview-fav').onchange = savePipeSettings;

  $('ci-favorites-only').onchange = () => loadPipelines();
  $('ci-linked-only').onchange = () => loadPipelines();
  $('select-pipeline').onchange = (e) => loadPipelineRuns((e.target as HTMLSelectElement).value, false);
  $('btn-refresh-ci').onclick = () => loadPipelineRuns(($('select-pipeline') as HTMLSelectElement).value, false, true);
  $('btn-ci-load-more').onclick = () => loadPipelineRuns(($('select-pipeline') as HTMLSelectElement).value, true);
  $('btn-copy-build').onclick = async () => {
    const num = $('ci-latest-num').textContent || '';
    if (num && num !== '—') {
      await navigator.clipboard?.writeText(num).catch(() => {});
      $('ci-latest-meta').textContent = `已复制 ${num}`;
    }
  };

  $('btn-refresh-logs').onclick = () => refreshState(false);
}

async function bootstrap() {
  let initialSnapshotResolved = false;
  let domainRefreshStarted = false;
  let resolveInitialSnapshot: (() => void) | null = null;
  const initialSnapshotPromise = new Promise<void>((resolve) => {
    resolveInitialSnapshot = resolve;
  });

  app.ontoolresult = (result) => {
    if (result.structuredContent && typeof result.structuredContent === 'object') {
      const sc = result.structuredContent as unknown as SnapshotState;
      if (sc.auth && sc.preferences) {
        const wasResolved = initialSnapshotResolved;
        initialSnapshotResolved = true;
        resolveInitialSnapshot?.();
        resolveInitialSnapshot = null;
        applySnapshot(sc, !wasResolved);
        if (!domainRefreshStarted && sc.auth.loggedIn && sc.preferences.activeSpace) {
          domainRefreshStarted = true;
          void refreshDomainData();
        }
      }
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  // Start MCP App postMessage handshake immediately while wiring DOM listeners concurrently
  const connectPromise = app.connect();

  enhanceAllSelects();
  bindEvents();
  renderLucideIcons();

  await connectPromise;
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  canMessageHost = Boolean(caps?.message);
  if (!canMessageHost) {
    $('team-global-hint').classList.remove('hidden');
  }

  // Wait briefly for entrypoint tool-result push (open_devops_panel) to avoid duplicate app_get_state RPC
  if (!initialSnapshotResolved) {
    await Promise.race([
      initialSnapshotPromise,
      new Promise<void>((resolve) => window.setTimeout(resolve, 90)),
    ]);
  }
  if (!initialSnapshotResolved) {
    initialSnapshotResolved = true;
    resolveInitialSnapshot = null;
    await refreshState(true);
  }
  if (!domainRefreshStarted && state?.auth.loggedIn && state?.preferences.activeSpace) {
    domainRefreshStarted = true;
    void refreshDomainData();
  }

  // Real-time auto-push listener: picks up background auto-summarized drafts whenever preferences update on server
  window.setInterval(async () => {
    if (document.hidden || !state?.auth.loggedIn || !state?.preferences.activeSpace) return;
    if (!state.preferences.aiModel?.enabled || !isAiModelUsable(state.preferences.aiModel)) return;
    try {
      const polled = await callAppTool<{
        taskDraft?: SnapshotState['preferences']['taskDraft'];
        preferences?: SnapshotState['preferences'];
      }>('app_poll_task_draft', {});
      const prevGen = state.preferences.taskDraft?.generatedAt ?? '';
      const nextGen = polled.taskDraft?.generatedAt ?? '';
      if (nextGen && nextGen !== prevGen) {
        if (polled.preferences) {
          state = { ...state, preferences: polled.preferences };
        }
        renderTaskDraft(polled.taskDraft, true);
        const msg = '✓ 后台已根据最新提交自动更新草稿';
        $('weekly-batch-result').textContent = msg;
        $('new-task-result').textContent = msg;
      }
    } catch {
      // Quiet background poll
    }
  }, 3500);
}

bootstrap().catch((err) => {
  setPage('login');
  showError(`初始化失败: ${(err as Error).message}`);
});
