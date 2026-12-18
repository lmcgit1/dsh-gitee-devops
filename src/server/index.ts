import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CliRunner, normalizeFolderPaths } from './cli.js';
import { GiteeDevOpsService } from './domain.js';
import { testDirectLlmConnection, type DshModelRuntime } from './llm.js';
import {
  redactPreferencesSecrets,
  PreferencesStore,
  type DshAiModelSettings,
} from './store.js';

const APP_URI = 'ui://gitee-devops/panel.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseDataDirArg(argv: string[]): string {
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
  }
  return process.env.PLUGIN_DATA || path.resolve(process.cwd(), '.plugin-data');
}

function resolveUiHtmlPath(): string {
  if (process.env.GITEE_DEVOPS_APP_HTML) {
    return process.env.GITEE_DEVOPS_APP_HTML;
  }
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(dir, '../assets/ui/index.html');
}

function jsonResult(text: string, structuredContent?: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(structuredContent ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function sanitizeAppPayload<T extends { preferences?: unknown }>(res: T): T {
  if (!res || typeof res !== 'object' || !res.preferences || typeof res.preferences !== 'object') {
    return res;
  }
  const prefs = res.preferences as Parameters<typeof redactPreferencesSecrets>[0];
  if (!('aiModel' in prefs) || !prefs.aiModel) {
    return res;
  }
  return { ...res, preferences: redactPreferencesSecrets(prefs) };
}

function appResult<T extends { ok: boolean; error?: string; preferences?: unknown }>(res: T) {
  const safe = sanitizeAppPayload(res);
  return jsonResult(
    safe.ok ? 'ok' : (safe.error || 'Operation failed'),
    safe as unknown as Record<string, unknown>,
    !safe.ok,
  );
}

function mergeDshAiModelSettings(
  current: DshAiModelSettings,
  incoming:
    | {
        followDefault?: boolean;
        provider?: string;
        model?: string;
        reasoningEffort?: string;
      }
    | undefined,
): DshAiModelSettings {
  if (!incoming) return current;
  return {
    followDefault: incoming.followDefault !== undefined ? incoming.followDefault : current.followDefault,
    provider: incoming.provider !== undefined ? incoming.provider.trim() : current.provider,
    model: incoming.model !== undefined ? incoming.model.trim() : current.model,
    reasoningEffort:
      incoming.reasoningEffort !== undefined
        ? incoming.reasoningEffort.trim()
        : current.reasoningEffort,
  };
}

export function createGiteeDevOpsServer(
  dataDir: string,
  options: { dshModel?: DshModelRuntime } = {},
) {
  const store = new PreferencesStore(dataDir);
  const cli = new CliRunner(store);
  const service = new GiteeDevOpsService(cli, store, options.dshModel);

  const server = new McpServer({
    name: 'gitee-devops',
    version: '0.2.1',
  });

  // Pre-warm local files (preferences, cache, UI HTML) in background without spawning CLI subprocesses
  let cachedPanelHtml: { path: string; text: string } | null = null;
  void Promise.all([
    store.load(),
    store.loadCache(),
    !process.env.GITEE_DEVOPS_APP_HTML
      ? fs.readFile(resolveUiHtmlPath(), 'utf8').then((text) => {
          cachedPanelHtml = { path: resolveUiHtmlPath(), text };
        })
      : Promise.resolve(),
  ]).catch(() => {});

  // 1. UI Resource for the Antigravity aux_pane / global view
  server.registerResource(
    'Gitee DevOps Panel',
    APP_URI,
    {
      mimeType: APP_MIME,
      description: 'Interactive side panel for Gitee Code/PR, Team sprint worklogs, and Pipe builds.',
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const htmlPath = resolveUiHtmlPath();
      const useCache = !process.env.GITEE_DEVOPS_APP_HTML;
      if (useCache && cachedPanelHtml?.path === htmlPath) {
        return {
          contents: [{ uri: APP_URI, mimeType: APP_MIME, text: cachedPanelHtml.text }],
        };
      }
      const html = await fs.readFile(htmlPath, 'utf8');
      if (useCache) {
        cachedPanelHtml = { path: htmlPath, text: html };
      }
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
          },
        ],
      };
    },
  );

  let lastWorkspacePath: string | undefined;

  // 2. Entrypoint Tool (Model + UI aux_pane + global)
  server.registerTool(
    'open_devops_panel',
    {
      title: 'Gitee DevOps',
      description: 'Open or refresh the Gitee DevOps side panel (context onboarding, Code/PR, Team worklog, Pipe builds).',
      inputSchema: {
        workspacePath: z.string().optional().describe('Optional local git repository directory to auto-detect context.'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'Gitee DevOps' },
          ],
        },
      },
    },
    async ({ workspacePath }) => {
      if (workspacePath) lastWorkspacePath = workspacePath;
      const snapshot = await service.getSnapshotState(workspacePath ?? lastWorkspacePath);
      const summaryLines = [
        `CLI loggedIn: ${snapshot.auth.loggedIn}${snapshot.auth.profile ? ` (${snapshot.auth.profile})` : ''}`,
        `Tenant: ${snapshot.preferences.activeTenantName ?? snapshot.auth.tenantName ?? 'unset'}`,
        `Space: ${snapshot.preferences.activeSpace?.name ?? 'unset'}`,
        `Repo: ${snapshot.preferences.activeRepo ?? snapshot.git.repoFullPath ?? 'unset'}`,
        `Worklog preset initialized: ${snapshot.preferences.worklogPreset.initialized}`,
      ];
      return jsonResult(summaryLines.join('\n'), snapshot as unknown as Record<string, unknown>);
    },
  );

  // 3. Model-callable tools for Agent chat orchestration
  server.registerTool(
    'get_devops_preferences',
    {
      title: 'Get Gitee DevOps Preferences',
      description: 'Read solidified tenant, space mapping, preferred repo, active pipeline, and worklog preset fields.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Optional workspace path to detect local git branch and origin.'),
      },
    },
    async ({ workspacePath }) => {
      const snapshot = await service.getSnapshotState(workspacePath);
      const payload = {
        ...snapshot,
        capabilities: {
          conversationService: cli.hasConversationService(),
        },
      };
      return jsonResult(JSON.stringify(payload, null, 2), payload as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'git_auto_pr_prepare',
    {
      title: 'Inspect Local Repo for Auto PR',
      description: 'Inspect git status, current branch, diff summary, recent commits, and origin remote before pushing and creating a PR.',
      inputSchema: {
        workspacePath: z.string().describe('Absolute path to the local git repository.'),
      },
    },
    async ({ workspacePath }) => {
      const git = await cli.inspectGitWorkspace(workspacePath);
      if (!git.isGitRepo || !git.repoRoot) {
        return jsonResult(`Not a git repository: ${workspacePath}`, { git }, true);
      }
      const diffStat = await cli.exec('git', ['diff', '--stat'], { cwd: git.repoRoot });
      const prefs = await store.load();
      const payload = {
        git,
        diffStat: diffStat.stdout.trim(),
        targetRepo: prefs.activeRepo ?? git.repoFullPath,
      };
      return jsonResult(JSON.stringify(payload, null, 2), payload);
    },
  );

  server.registerTool(
    'git_push_and_create_pr',
    {
      title: 'Commit, Push Branch, and Create Gitee PR',
      description: 'Stage/commit local changes if commitMessage is supplied, push branch to origin, and create a Gitee PR via gitee-cli.',
      inputSchema: {
        workspacePath: z.string().describe('Absolute path to the local git repository.'),
        title: z.string().describe('PR title.'),
        body: z.string().optional().describe('PR description body.'),
        targetBranch: z.string().default('main').describe('Target branch to merge into.'),
        repoFullPath: z.string().optional().describe('Gitee repository full_path or ID (defaults to activeRepo or git origin).'),
        commitMessage: z.string().optional().describe('If provided and working tree is dirty, stage all and commit with this message before pushing.'),
        generalReviewers: z.array(z.string()).optional().describe('Optional reviewer usernames.'),
      },
    },
    async (args) => {
      const result = await service.submitAutoPr({
        workspacePath: args.workspacePath,
        title: args.title,
        body: args.body,
        targetBranch: args.targetBranch,
        repoFullPath: args.repoFullPath,
        commitMessage: args.commitMessage,
        generalReviewers: args.generalReviewers,
      });
      if (!result.ok) {
        return jsonResult(result.error || 'PR creation failed', result as unknown as Record<string, unknown>, true);
      }
      return jsonResult(JSON.stringify(result.pr?.raw ?? result.pr, null, 2), {
        pr: result.pr?.raw ?? result.pr,
        branch: result.branch,
        repo: result.repo,
      });
    },
  );

  server.registerTool(
    'team_list_sprint_stories',
    {
      title: 'List Team Sprints and Stories',
      description: 'List active/current sprints and Stories in a workspace so the Agent can match the current feature to a Story and create a Task under it.',
      inputSchema: {
        workspaceKey: z.string().optional().describe('Team workspaceKey (defaults to solidified activeSpace.workspaceKey).'),
        sprintId: z.string().optional().describe('Optional sprintId to filter Stories.'),
        keyword: z.string().optional().describe('Optional keyword filter on Story title.'),
      },
    },
    async ({ workspaceKey, sprintId, keyword }) => {
      const prefs = await store.load();
      const key = workspaceKey ?? prefs.activeSpace?.workspaceKey;
      if (!key) {
        return jsonResult('No workspaceKey provided or saved in activeSpace.', undefined, true);
      }
      const [sprintsRes, storiesRes] = await Promise.all([
        service.listSprints(key, false),
        service.listSprintStories(key, sprintId, keyword, { itemTypePreference: 'story' }),
      ]);
      const payload = { workspaceKey: key, sprints: sprintsRes.sprints, stories: storiesRes.stories, iql: storiesRes.iql };
      return jsonResult(JSON.stringify(payload, null, 2), payload, !storiesRes.ok);
    },
  );

  server.registerTool(
    'team_submit_worklog_range',
    {
      title: 'Submit Team Worklogs Across Date Range',
      description: 'Submit daily worklogs for a Task over [startDate, endDate] using solidified preset extra fields.',
      inputSchema: {
        itemKey: z.string().describe('Team Task ID or key.'),
        startDate: z.string().describe('Start date YYYY-MM-DD.'),
        endDate: z.string().describe('End date YYYY-MM-DD.'),
        hoursPerDay: z.number().positive().optional().describe('Hours per eligible day (defaults to preset dailyHours).'),
        skipWeekend: z.boolean().optional().describe('Skip Saturday/Sunday (defaults to preset skipWeekend).'),
        type: z.enum(['reality', 'prospect']).optional(),
        extraFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        submitForReview: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      },
    },
    async (args) => {
      const result = await service.submitWorklogRange(args);
      return jsonResult(JSON.stringify(result, null, 2), result as unknown as Record<string, unknown>, !result.ok);
    },
  );

  server.registerTool(
    'team_create_task',
    {
      title: 'Create Team Task under Story & Submit Worklog Check',
      description: 'Create a Team Task under a matched Story using solidified default fields from Settings; automatically fills both Planned and Actual start/end timestamps plus workload, then transitions workflow state to 工时核对中 (awaiting PM approval).',
      inputSchema: {
        workspaceKey: z.string().optional().describe('Team workspaceKey (defaults to solidified activeSpace.workspaceKey).'),
        title: z.string().describe('Task title describing the completed work.'),
        startDate: z.string().describe('Start date YYYY-MM-DD (fills both Planned and Actual start dates).'),
        endDate: z.string().describe('End date YYYY-MM-DD (fills both Planned and Actual completion dates).'),
        workloadDays: z.number().positive().optional().describe('Workload in person-days (defaults to weekday count in [startDate, endDate]).'),
        sprintId: z.string().optional().describe('Optional sprint ID.'),
        parentKey: z.string().optional().describe('Matched parent Story key or ID.'),
        autoTransitionToCheck: z.boolean().optional().default(true).describe('Transition Task status to 工时核对中 automatically after creation.'),
      },
    },
    async (args) => {
      const result = await service.createTeamTask(args);
      return jsonResult(JSON.stringify(result, null, 2), result as unknown as Record<string, unknown>, !result.ok);
    },
  );

  server.registerTool(
    'team_collect_today_activity',
    {
      title: 'Collect Daily or Weekly Git Commits',
      description: 'Collect today (daily mode) or this week Monday-to-now (weekly mode) local git commit messages and file diff stats across current workspace and configured extraWorkspacePaths so the Agent can summarize work and match Sprint Stories.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Optional local git repository directory.'),
        date: z.string().optional().describe('Optional anchor date YYYY-MM-DD (defaults to today).'),
        mode: z.enum(['daily', 'weekly']).optional().describe('Optional scan window: daily (today) or weekly (Monday to today). Defaults to user setting.'),
      },
    },
    async ({ workspacePath, date, mode }) => {
      if (workspacePath) lastWorkspacePath = workspacePath;
      const result = await service.collectTodayWorkActivity(workspacePath ?? lastWorkspacePath, date, mode);
      return jsonResult(JSON.stringify(result, null, 2), result as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'team_stage_task_draft',
    {
      title: 'Stage AI-Matched Task Draft Candidates into Panel',
      description: 'Save AI-matched Story + generated Task candidates into preferences.taskDraft. In weekly mode, ALWAYS merge commits belonging to the same Story or same day into 1 card, never invent future dates past activity.effectiveEnd, and cap total workloadDays at activity.elapsedWorkdays (e.g. 1 card of 1 day on Monday).',
      inputSchema: {
        mode: z.enum(['daily', 'weekly']).optional().describe('Target worklog mode (daily or weekly).'),
        sprintId: z.string().optional().describe('Matched sprint ID.'),
        workspaceKey: z.string().optional().describe('Team workspaceKey.'),
        sourceSummary: z.string().describe('Short summary of analyzed Git signals (e.g. "2 commits").'),
        commitFingerprint: z.string().optional().describe('Optional commit fingerprint echoed from preloaded context for deduplication.'),
        activeIndex: z.number().int().min(0).max(4).optional().default(0),
        candidates: z.array(
          z.object({
            parentKey: z.string().optional().describe('Matched Story key (e.g. SourceShield-1150).'),
            parentTitle: z.string().optional().describe('Matched Story title.'),
            title: z.string().describe('Generated concise Task title.'),
            startDate: z.string().describe('Start date YYYY-MM-DD.'),
            endDate: z.string().describe('End date YYYY-MM-DD.'),
            workloadDays: z.number().positive().optional().describe('Suggested workload in person-days.'),
            reason: z.string().optional().describe('Why this Story & title match the commits.'),
          }),
        ).min(1).max(5),
      },
    },
    async (args) => {
      const result = await service.stageTaskDraft(args);
      const safe = sanitizeAppPayload(result);
      return jsonResult(JSON.stringify(safe, null, 2), safe as unknown as Record<string, unknown>, !safe.ok);
    },
  );

  server.registerTool(
    'team_transition_task',
    {
      title: 'Transition Team Task Workflow Status',
      description: 'Find shortest workflow path and transition a Team Task to a target status (defaults to 工时核对中).',
      inputSchema: {
        itemKey: z.string().describe('Team Task key or ID.'),
        targetStatusName: z.string().optional().default('工时核对中'),
      },
    },
    async ({ itemKey, targetStatusName }) => {
      const result = await service.transitionTaskToStatus(itemKey, targetStatusName);
      return jsonResult(JSON.stringify(result, null, 2), result as unknown as Record<string, unknown>, !result.ok);
    },
  );

  server.registerTool(
    'pipe_get_latest_runs',
    {
      title: 'Get Pipeline Latest Build & History',
      description: 'Query recent CI/CD runs for a Gitee Pipe pipeline ID.',
      inputSchema: {
        pipelineId: z.string().optional().describe('Pipeline ID (defaults to activePipelineId).'),
        limit: z.number().int().min(1).max(50).default(10),
      },
    },
    async ({ pipelineId, limit }) => {
      const prefs = await store.load();
      const id = pipelineId ?? prefs.activePipelineId;
      if (!id) {
        return jsonResult('No pipelineId provided or saved in preferences.', undefined, true);
      }
      const res = await service.getPipelineRuns(id, limit);
      return jsonResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>, !res.ok);
    },
  );

  // 4. App-only UI tools (zero LLM token cost for deterministic panel actions)
  const appOnly = { ui: { visibility: ['app'] as const } };

  server.registerTool(
    'app_get_state',
    {
      title: 'Get Panel State',
      inputSchema: {
        workspacePath: z.string().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ workspacePath, forceRefresh }) => {
      if (workspacePath) lastWorkspacePath = workspacePath;
      const snapshot = await service.getSnapshotState(workspacePath ?? lastWorkspacePath, { forceRefresh });
      return jsonResult('ok', snapshot as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'app_get_overview',
    {
      title: 'Get Overview Dashboard Stats',
      inputSchema: {
        workspacePath: z.string().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ workspacePath, forceRefresh }) => {
      if (workspacePath) lastWorkspacePath = workspacePath;
      return appResult(await service.getOverviewStats(workspacePath ?? lastWorkspacePath, { forceRefresh }));
    },
  );

  server.registerTool(
    'app_auth_login',
    {
      title: 'Login Gitee CLI',
      inputSchema: {
        host: z.string(),
        token: z.string(),
        profile: z.string().optional(),
        method: z.enum(['pat', 'oauth', 'enterprise']).optional(),
        insecureStorage: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async (args) => {
      const res = await service.login(args);
      return jsonResult(res.ok ? 'logged_in' : (res.error ?? 'login_failed'), res as unknown as Record<string, unknown>, !res.ok);
    },
  );

  server.registerTool(
    'app_list_tenants',
    {
      title: 'List Tenants',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ forceRefresh }) => appResult(await service.listTenants({ forceRefresh })),
  );

  server.registerTool(
    'app_switch_tenant',
    {
      title: 'Switch Tenant',
      inputSchema: { tenantId: z.string(), tenantName: z.string().optional() },
      _meta: appOnly,
    },
    async ({ tenantId, tenantName }) => appResult(await service.switchTenant(tenantId, tenantName)),
  );

  server.registerTool(
    'app_list_spaces',
    {
      title: 'List Aligned Spaces',
      inputSchema: {
        collectedOnly: z.boolean().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ collectedOnly, forceRefresh }) => appResult(await service.listAlignedSpaces({ collectedOnly, forceRefresh })),
  );

  server.registerTool(
    'app_select_space',
    {
      title: 'Select Space Mapping',
      inputSchema: { uuid: z.string(), workspaceKey: z.string(), name: z.string() },
      _meta: appOnly,
    },
    async (space) => {
      const preferences = await service.selectSpace(space);
      return jsonResult('ok', { preferences });
    },
  );

  server.registerTool(
    'app_list_repos',
    {
      title: 'List Code Repositories',
      inputSchema: {
        type: z.enum(['all', 'favorited', 'created']).optional(),
        search: z.string().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async (args) => appResult(await service.listRepos(args)),
  );

  server.registerTool(
    'app_select_repo',
    {
      title: 'Select Active Repository',
      inputSchema: { fullPath: z.string() },
      _meta: appOnly,
    },
    async ({ fullPath }) => {
      const preferences = await service.selectRepo(fullPath);
      return jsonResult('ok', { preferences });
    },
  );

  server.registerTool(
    'app_toggle_preferred_repo',
    {
      title: 'Toggle Preferred Repository',
      inputSchema: { fullPath: z.string() },
      _meta: appOnly,
    },
    async ({ fullPath }) => {
      const preferences = await service.togglePreferredRepo(fullPath);
      return jsonResult('ok', { preferences });
    },
  );

  server.registerTool(
    'app_inspect_code_workspace',
    {
      title: 'Inspect Local Code Workspaces & PR Status',
      inputSchema: {
        workspacePath: z.string().optional(),
        targetBranch: z.string().optional(),
        repoFullPath: z.string().optional(),
      },
      _meta: appOnly,
    },
    async (args) => appResult(await service.inspectCodeWorkspace(args)),
  );

  server.registerTool(
    'app_generate_pr_draft',
    {
      title: 'Generate Commit & PR Draft with AI',
      inputSchema: {
        workspacePath: z.string().optional(),
        targetBranch: z.string().optional(),
        repoFullPath: z.string().optional(),
        linkedTaskKey: z.string().optional(),
        linkedTaskTitle: z.string().optional(),
        commitOnly: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async (args) => appResult(await service.generatePrDraft(args)),
  );

  server.registerTool(
    'app_submit_auto_pr',
    {
      title: 'Commit Dirty Files, Push Branch, and Create Gitee PR',
      inputSchema: {
        workspacePath: z.string(),
        title: z.string().optional(),
        body: z.string().optional(),
        targetBranch: z.string().default('main'),
        repoFullPath: z.string().optional(),
        commitMessage: z.string().optional(),
        removeSourceBranch: z.boolean().optional(),
        commitOnly: z.boolean().optional(),
        pushChanges: z.boolean().optional(),
        skipAuditHook: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async (args) => {
      const res = await service.submitAutoPr(args);
      if (res.ok || res.needsHookConfirmation) {
        return jsonResult(JSON.stringify(res), res as unknown as Record<string, unknown>, false);
      }
      return jsonResult(
        res.error || '提交/推送失败',
        res as unknown as Record<string, unknown>,
        true,
      );
    },
  );

  server.registerTool(
    'app_switch_code_branch',
    {
      title: 'Switch or Create Git Branch',
      inputSchema: {
        workspacePath: z.string(),
        branch: z.string(),
        create: z.boolean().optional(),
        targetBranch: z.string().optional(),
      },
      _meta: appOnly,
    },
    async (args) => appResult(await service.switchGitBranch(args)),
  );

  server.registerTool(
    'app_list_sprints',
    {
      title: 'List Team Sprints',
      inputSchema: {
        workspaceKey: z.string(),
        includeCompleted: z.boolean().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ workspaceKey, includeCompleted, forceRefresh }) =>
      appResult(await service.listSprints(workspaceKey, Boolean(includeCompleted), { forceRefresh })),
  );

  server.registerTool(
    'app_list_stories',
    {
      title: 'List Sprint Stories',
      inputSchema: {
        workspaceKey: z.string(),
        sprintId: z.string().optional(),
        keyword: z.string().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ workspaceKey, sprintId, keyword, forceRefresh }) =>
      appResult(await service.listSprintStories(workspaceKey, sprintId, keyword, { itemTypePreference: 'story', forceRefresh })),
  );

  server.registerTool(
    'app_list_worklog_fields',
    {
      title: 'List Team Fields for Worklog Preset',
      inputSchema: { workspaceKey: z.string() },
      _meta: appOnly,
    },
    async ({ workspaceKey }) => appResult(await service.listWorklogFields(workspaceKey)),
  );

  server.registerTool(
    'app_save_worklog_preset',
    {
      title: 'Save Solidified Worklog Preset',
      inputSchema: {
        type: z.enum(['reality', 'prospect']),
        dailyHours: z.number().positive(),
        skipWeekend: z.boolean(),
        submitForReview: z.boolean(),
        extraFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
      },
      _meta: appOnly,
    },
    async (preset) => {
      const preferences = await store.update((cur) => ({
        ...cur,
        worklogPreset: { initialized: true, ...preset },
      }));
      return jsonResult('saved', { preferences });
    },
  );

  server.registerTool(
    'app_submit_worklog_range',
    {
      title: 'Submit Worklog Range from Panel',
      inputSchema: {
        itemKey: z.string(),
        startDate: z.string(),
        endDate: z.string(),
        hoursPerDay: z.number().positive().optional(),
        skipWeekend: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async (args) => appResult(await service.submitWorklogRange(args)),
  );

  server.registerTool(
    'app_list_pipelines',
    {
      title: 'List Pipe Pipelines',
      inputSchema: {
        repoFullPath: z.string().optional(),
        onlyLinkedRepo: z.boolean().optional(),
        keyword: z.string().optional(),
        favoritesOnly: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async (args) => appResult(await service.listPipelines(args)),
  );

  server.registerTool(
    'app_get_pipeline_runs',
    {
      title: 'Get Pipeline Runs',
      inputSchema: {
        pipelineId: z.string(),
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).optional(),
        includeImages: z.boolean().optional(),
        skipPersist: z.boolean().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ pipelineId, limit, offset, includeImages, skipPersist, forceRefresh }) => {
      if (includeImages) {
        return appResult(await service.getPipelineRunsWithImages(pipelineId, limit ?? 5, { skipPersist, offset, forceRefresh }));
      }
      return appResult(await service.getPipelineRuns(pipelineId, limit ?? 10, { skipPersist, offset }));
    },
  );

  server.registerTool(
    'app_get_task_field_options',
    {
      title: 'Get Task Default Field Options',
      inputSchema: {},
      _meta: appOnly,
    },
    async () => appResult(await service.getTaskFieldOptions()),
  );

  server.registerTool(
    'app_create_task',
    {
      title: 'Create Task from Panel',
      inputSchema: {
        workspaceKey: z.string().optional(),
        title: z.string(),
        startDate: z.string(),
        endDate: z.string(),
        workloadDays: z.number().positive().optional(),
        sprintId: z.string().optional(),
        parentKey: z.string().optional(),
        autoTransitionToCheck: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async (args) => appResult(await service.createTeamTask(args)),
  );

  server.registerTool(
    'app_create_tasks_batch',
    {
      title: 'Create Multiple Weekly Tasks & Submit Worklog Check',
      inputSchema: {
        tasks: z.array(
          z.object({
            workspaceKey: z.string().optional(),
            title: z.string(),
            startDate: z.string(),
            endDate: z.string(),
            workloadDays: z.number().positive().optional(),
            sprintId: z.string().optional(),
            parentKey: z.string().optional(),
            autoTransitionToCheck: z.boolean().optional(),
          }),
        ).min(1).max(10),
      },
      _meta: appOnly,
    },
    async ({ tasks }) => {
      const result = await service.createTeamTasksBatch(tasks);
      const preferences = await store.load();
      // Batch results are per-Task and must still reach the panel when some
      // items fail. Returning them as a tool error would hide the created
      // keys and make the UI re-submit already-created Tasks.
      const payload = {
        ...result,
        preferences: redactPreferencesSecrets(preferences),
      };
      return jsonResult(JSON.stringify(payload, null, 2), payload as unknown as Record<string, unknown>, false);
    },
  );

  server.registerTool(
    'app_prepare_ai_context',
    {
      title: 'Fast Local Git Activity & Fingerprint Preloader',
      inputSchema: {
        workspacePath: z.string().optional(),
        mode: z.enum(['daily', 'weekly']).optional(),
        sprintId: z.string().optional(),
      },
      _meta: appOnly,
    },
    async ({ workspacePath, mode, sprintId }) => {
      if (workspacePath) lastWorkspacePath = workspacePath;
      const activity = await service.collectTodayWorkActivity(workspacePath ?? lastWorkspacePath, undefined, mode);
      const commitFingerprint = `${activity.commitFingerprint}:${sprintId ?? ''}`;
      return jsonResult('ok', { ok: true, activity, commitFingerprint });
    },
  );

  server.registerTool(
    'app_auto_draft_task',
    {
      title: 'Auto Collect Daily/Weekly Git Work & Stage Draft',
      inputSchema: {
        workspacePath: z.string().optional(),
        mode: z.enum(['daily', 'weekly']).optional(),
      },
      _meta: appOnly,
    },
    async ({ workspacePath, mode }) => {
      if (workspacePath) lastWorkspacePath = workspacePath;
      return appResult(await service.autoDraftTask(workspacePath ?? lastWorkspacePath, mode));
    },
  );

  server.registerTool(
    'app_select_draft_candidate',
    {
      title: 'Select Task Draft Candidate Pill',
      inputSchema: { activeIndex: z.number().int().min(0).max(4) },
      _meta: appOnly,
    },
    async ({ activeIndex }) => appResult(await service.selectTaskDraftCandidate(activeIndex)),
  );

  server.registerTool(
    'app_clear_task_draft',
    {
      title: 'Clear Staged Task Draft',
      inputSchema: {},
      _meta: appOnly,
    },
    async () => appResult(await service.clearTaskDraft()),
  );

  server.registerTool(
    'app_poll_task_draft',
    {
      title: 'Poll Staged Task Draft Without CLI Calls',
      inputSchema: {},
      _meta: appOnly,
    },
    async () => {
      const preferences = await store.load();
      return jsonResult('ok', {
        ok: true,
        taskDraft: preferences.taskDraft,
        preferences: redactPreferencesSecrets(preferences),
      });
    },
  );

  server.registerTool(
    'app_run_direct_ai_draft',
    {
      title: 'Run Direct 1-Shot LLM Worklog Summary',
      inputSchema: {
        workspacePath: z.string().optional(),
        mode: z.enum(['daily', 'weekly']).optional(),
        sprintId: z.string().optional(),
        force: z.boolean().optional(),
      },
      _meta: appOnly,
    },
    async ({ workspacePath, mode, sprintId, force }) => {
      if (workspacePath) lastWorkspacePath = workspacePath;
      try {
        const res = await service.summarizeWithDirectModel({
          workspacePath: workspacePath ?? lastWorkspacePath,
          mode,
          sprintId,
          force: force ?? true,
        });
        return appResult(res);
      } catch (err) {
        return appResult({ ok: false, error: (err as Error).message });
      }
    },
  );

  server.registerTool(
    'app_test_ai_model',
    {
      title: 'Test AI Model Connection',
      inputSchema: {
        source: z.enum(['dsh', 'direct_api']).optional(),
        dshModel: z.object({
          followDefault: z.boolean().optional(),
          provider: z.string().optional(),
          model: z.string().optional(),
          reasoningEffort: z.string().optional(),
        }).optional(),
        baseUrl: z.string().optional(),
        apiKey: z.string().optional(),
        model: z.string().optional(),
      },
      _meta: appOnly,
    },
    async ({ source, dshModel, baseUrl, apiKey, model }) => {
      const prefs = await store.load();
      const effectiveModel = {
        ...prefs.aiModel,
        source: source ?? prefs.aiModel.source,
        dshModel: mergeDshAiModelSettings(prefs.aiModel.dshModel, dshModel),
        baseUrl: baseUrl?.trim() || prefs.aiModel.baseUrl,
        apiKey: apiKey?.trim() || prefs.aiModel.apiKey,
        model: model?.trim() || prefs.aiModel.model,
      };
      const res = await testDirectLlmConnection(effectiveModel, undefined, options.dshModel);
      return jsonResult(res.ok ? 'ok' : (res.error || 'failed'), res as unknown as Record<string, unknown>, !res.ok);
    },
  );

  server.registerTool(
    'app_cleanup_conversation',
    {
      title: 'Delete Temporary Silent Background Conversation',
      inputSchema: { conversationId: z.string() },
      _meta: appOnly,
    },
    async ({ conversationId }) => {
      const res = await cli.cleanupTemporaryConversation(conversationId);
      return jsonResult(res.ok ? res.action : (res.error || 'skipped'), res as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'app_save_settings',
    {
      title: 'Save Plugin Settings (Team / Code / Pipe)',
      inputSchema: {
        teamSettings: z.object({
          worklogMode: z.enum(['daily', 'weekly']),
          gitOnlySelfCommits: z.boolean(),
          aiMatchExecution: z.enum(['direct_api', 'chat', 'silent']).optional(),
        }).optional(),
        aiModel: z.object({
          enabled: z.boolean().optional(),
          source: z.enum(['dsh', 'direct_api']).optional(),
          dshModel: z.object({
            followDefault: z.boolean().optional(),
            provider: z.string().optional(),
            model: z.string().optional(),
            reasoningEffort: z.string().optional(),
          }).optional(),
          baseUrl: z.string().optional(),
          apiKey: z.string().optional(),
          clearApiKey: z.boolean().optional(),
          model: z.string().optional(),
          autoIntervalMinutes: z.number().int().min(0).max(1440).optional(),
        }).optional(),
        teamTaskDefaults: z.object({
          defaultAssigneeCurrentUser: z.boolean(),
          priority: z.string().optional(),
          view_project: z.string().optional(),
          Dropdown2: z.string().optional(),
          Dropdown_task: z.string().optional(),
          suoshutuandui: z.string().optional(),
          suoshuchanpin: z.string().optional(),
          view_project_1697623679961: z.string().optional(),
          extraValues: z.record(z.string(), z.unknown()).optional(),
        }).optional(),
        codeSettings: z.object({
          defaultTargetBranch: z.string(),
          onlyPreferredRepos: z.boolean(),
          extraWorkspacePaths: z.array(z.string()).optional(),
        }).optional(),
        activeRepo: z.string().optional(),
        pipeSettings: z.object({
          onlyLinkedRepo: z.boolean(),
          overviewPreferFavorites: z.boolean(),
        }).optional(),
        activePipelineId: z.string().optional(),
      },
      _meta: appOnly,
    },
    async (args) => {
      const preferences = await store.update((cur) => {
        const prevKey = cur.aiModel.apiKey;
        const incomingKey = args.aiModel?.apiKey?.trim();
        const nextApiKey = args.aiModel?.clearApiKey
          ? ''
          : incomingKey
            ? incomingKey
            : prevKey;
        const justAddedKey = !prevKey && Boolean(incomingKey);
        const nextAiModel = args.aiModel
          ? {
              ...cur.aiModel,
              ...(args.aiModel.enabled !== undefined ? { enabled: args.aiModel.enabled } : {}),
              ...(args.aiModel.source !== undefined ? { source: args.aiModel.source } : {}),
              dshModel: mergeDshAiModelSettings(cur.aiModel.dshModel, args.aiModel.dshModel),
              ...(args.aiModel.baseUrl !== undefined
                ? { baseUrl: args.aiModel.baseUrl.trim() || 'https://api.deepseek.com/v1' }
                : {}),
              ...(args.aiModel.model !== undefined
                ? { model: args.aiModel.model.trim() || 'deepseek-chat' }
                : {}),
              ...(args.aiModel.autoIntervalMinutes !== undefined
                ? { autoIntervalMinutes: args.aiModel.autoIntervalMinutes }
                : {}),
              apiKey: nextApiKey,
            }
          : cur.aiModel;
        const nextTeamSettings = args.teamSettings
          ? {
              ...cur.teamSettings,
              ...args.teamSettings,
            }
          : justAddedKey
            ? {
                ...cur.teamSettings,
                aiMatchExecution: 'direct_api' as const,
              }
            : cur.teamSettings;
        return {
          ...cur,
          ...(args.activeRepo !== undefined ? { activeRepo: args.activeRepo || undefined } : {}),
          ...(args.activePipelineId !== undefined ? { activePipelineId: args.activePipelineId || undefined } : {}),
          teamSettings: nextTeamSettings,
          aiModel: nextAiModel,
          ...(args.teamTaskDefaults
            ? {
                teamTaskDefaults: {
                  ...cur.teamTaskDefaults,
                  ...args.teamTaskDefaults,
                  extraValues: args.teamTaskDefaults.extraValues ?? cur.teamTaskDefaults.extraValues,
                },
              }
            : {}),
          ...(args.codeSettings
            ? {
                codeSettings: {
                  ...cur.codeSettings,
                  ...args.codeSettings,
                  extraWorkspacePaths: args.codeSettings.extraWorkspacePaths ?? cur.codeSettings.extraWorkspacePaths,
                },
              }
            : {}),
          ...(args.pipeSettings ? { pipeSettings: args.pipeSettings } : {}),
        };
      });
      return jsonResult('saved', { preferences: redactPreferencesSecrets(preferences) });
    },
  );

  server.registerTool(
    'app_pick_local_folders',
    {
      title: 'Pick Local Git Repository Folders via Native OS Dialog',
      inputSchema: {
        defaultPath: z.string().optional(),
      },
      _meta: appOnly,
    },
    async ({ defaultPath }) => {
      try {
        const cur = await store.load();
        const fallbackDir = cur.codeSettings.extraWorkspacePaths[0]
          ? path.dirname(cur.codeSettings.extraWorkspacePaths[0])
          : lastWorkspacePath;
        const picked = await cli.pickLocalFolders(defaultPath ?? fallbackDir);
        if (picked.canceled || picked.paths.length === 0) {
          return jsonResult('canceled', {
            ok: true,
            canceled: true,
            selectedPaths: [],
            addedPaths: [],
            extraWorkspacePaths: cur.codeSettings.extraWorkspacePaths,
            preferences: cur,
          });
        }

        const existingSet = new Set(cur.codeSettings.extraWorkspacePaths);
        const addedPaths = picked.paths.filter((p) => !existingSet.has(p));
        const merged = normalizeFolderPaths([...cur.codeSettings.extraWorkspacePaths, ...picked.paths]);
        const preferences = await store.update((latest) => ({
          ...latest,
          codeSettings: {
            ...latest.codeSettings,
            extraWorkspacePaths: normalizeFolderPaths([...latest.codeSettings.extraWorkspacePaths, ...picked.paths]),
          },
        }));

        return jsonResult(`selected ${picked.paths.length} folder(s)`, {
          ok: true,
          canceled: false,
          selectedPaths: picked.paths,
          addedPaths,
          extraWorkspacePaths: merged,
          preferences: redactPreferencesSecrets(preferences),
        });
      } catch (err) {
        return jsonResult((err as Error).message, { ok: false, error: (err as Error).message }, true);
      }
    },
  );

  const startBackgroundSummarizer = () => {
    let lastAttemptAt = 0;
    const maybeRun = async () => {
      try {
        const prefs = await store.load();
        const modelReady = Boolean(
          prefs.aiModel?.enabled &&
          (prefs.aiModel.source === 'dsh'
            ? options.dshModel
            : prefs.aiModel.apiKey?.trim()),
        );
        if (!modelReady) return;
        const intervalMin = prefs.aiModel.autoIntervalMinutes ?? 120;
        if (intervalMin <= 0) return;
        const now = Date.now();
        if (lastAttemptAt > 0 && now - lastAttemptAt < intervalMin * 60_000) return;
        lastAttemptAt = now;
        await service.summarizeWithDirectModel({ workspacePath: lastWorkspacePath, force: false });
      } catch {
        // Background auto-summarizer errors stay silent
      }
    };
    const startupTimer = setTimeout(() => {
      void maybeRun();
    }, 4000);
    startupTimer.unref();
    const intervalTimer = setInterval(() => {
      void maybeRun();
    }, 60_000);
    intervalTimer.unref();
    return () => {
      clearTimeout(startupTimer);
      clearInterval(intervalTimer);
    };
  };

  return { server, store, cli, service, startBackgroundSummarizer };
}

async function main() {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const { server, startBackgroundSummarizer } = createGiteeDevOpsServer(dataDir);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  startBackgroundSummarizer();
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[gitee-devops-mcp] fatal:', err);
    process.exit(1);
  });
}
