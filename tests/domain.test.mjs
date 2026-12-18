import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildGitAuthorPattern,
  buildWindowsFolderPickerArgs,
  normalizeFolderPaths,
  parseRepoFullPath,
  redactCliArgs,
  resolveGiteeCliPath,
  resolveGiteeCliTarget,
  resolvePickerDefaultDir,
} from '../src/server/cli.ts';
import {
  buildDailyStoryHints,
  buildDraftCandidatesFromSignals,
  buildTaskTimeAndWorkloadValues,
  expandDateRange,
  findCurrentSprint,
  findWorkflowTransitionPath,
  getCurrentWeekRange,
  GiteeDevOpsService,
  matchBestStoryForContext,
  normalizeHostUrl,
  summarizeTaskWorklogStatuses,
} from '../src/server/domain.ts';
import {
  buildFallbackPrDraft,
  normalizeLlmDraftResponse,
  normalizePrDraftResponse,
  resolveChatCompletionsUrl,
  summarizeCommitsWithDirectLlm,
} from '../src/server/llm.ts';
import { PreferencesStore, redactPreferencesSecrets } from '../src/server/store.ts';

test('parseRepoFullPath handles SSH and HTTPS URLs', () => {
  assert.equal(parseRepoFullPath('git@gitee.com:pay-core/payment-auth.git'), 'pay-core/payment-auth');
  assert.equal(parseRepoFullPath('ssh://git@gitee.example.com:2222/org/repo.git'), 'org/repo');
  assert.equal(parseRepoFullPath('https://gitee.com/org/sub/repo.git'), 'org/sub/repo');
});

test('maps platform and architecture to the bundled gitee CLI target', () => {
  assert.deepEqual(resolveGiteeCliTarget('darwin', 'arm64'), {
    packageName: 'dsh-gitee-devops-cli-darwin-arm64',
    folder: 'darwin-arm64',
    file: 'gitee-darwin-arm64',
  });
  assert.deepEqual(resolveGiteeCliTarget('darwin', 'x64'), {
    packageName: 'dsh-gitee-devops-cli-darwin-x64',
    folder: 'darwin-amd64',
    file: 'gitee-darwin-amd64',
  });
  assert.deepEqual(resolveGiteeCliTarget('linux', 'arm64'), {
    packageName: 'dsh-gitee-devops-cli-linux-arm64',
    folder: 'linux-arm64',
    file: 'gitee-linux-arm64',
  });
  assert.deepEqual(resolveGiteeCliTarget('linux', 'x64'), {
    packageName: 'dsh-gitee-devops-cli-linux-x64',
    folder: 'linux-amd64',
    file: 'gitee-linux-amd64',
  });
  assert.deepEqual(resolveGiteeCliTarget('win32', 'x64'), {
    packageName: 'dsh-gitee-devops-cli-win32-x64',
    folder: 'windows-amd64',
    file: 'gitee-windows-amd64.exe',
  });
  assert.equal(resolveGiteeCliTarget('freebsd', 'x64'), undefined);
});

test('platform CLI packages are wired as optional dependencies of the main plugin', async () => {
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const [platform, arch] of [
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
    ['linux', 'x64'],
    ['win32', 'x64'],
  ]) {
    const target = resolveGiteeCliTarget(platform, arch);
    assert.ok(target);
    assert.equal(pkg.optionalDependencies?.[target.packageName], pkg.version);
  }
});

test('resolves a runnable CLI for the current platform when no override is set', async () => {
  const target = resolveGiteeCliTarget();
  assert.ok(target);
  const previous = process.env.GITEE_CLI_PATH;
  delete process.env.GITEE_CLI_PATH;
  try {
    const resolved = resolveGiteeCliPath();
    assert.ok(resolved.endsWith(target.file), `unexpected CLI target: ${resolved}`);
    const info = await fs.stat(resolved);
    assert.ok(info.isFile());
    if (process.platform !== 'win32') {
      assert.notEqual(info.mode & 0o111, 0, 'resolved CLI is not executable');
    }
  } finally {
    if (previous === undefined) delete process.env.GITEE_CLI_PATH;
    else process.env.GITEE_CLI_PATH = previous;
  }
});

test('redactCliArgs hides token secrets', () => {
  const redacted = redactCliArgs(['auth', 'login', '--host', 'https://gitee.com', '--token', 'secret-123']);
  assert.equal(redacted, 'gitee auth login --host https://gitee.com --token ***');
  assert.equal(
    redactCliArgs(['auth', 'login', '--token=secret-456']),
    'gitee auth login --token=***',
  );
});

test('expandDateRange skips weekends when configured', () => {
  assert.deepEqual(expandDateRange('2026-12-07', '2026-12-13', true), [
    '2026-12-07',
    '2026-12-08',
    '2026-12-09',
    '2026-12-10',
    '2026-12-11',
  ]);
  assert.equal(expandDateRange('2026-12-07', '2026-12-13', false).length, 7);
  assert.throws(() => expandDateRange('2026-12-11', '2026-12-07', true));
});

test('normalizeHostUrl ensures https scheme and trims trailing slash', () => {
  assert.equal(normalizeHostUrl('osc.gitee.work/'), 'https://osc.gitee.work');
  assert.equal(normalizeHostUrl('https://osc.gitee.work/'), 'https://osc.gitee.work');
});

test('GiteeDevOpsService.login replaces existing profile on conflict', async () => {
  const calls = [];
  const fakeCli = {
    async runGiteeText(args) {
      calls.push(args);
      if (args[1] === 'login' && calls.filter((c) => c[1] === 'login').length === 1) {
        return { ok: false, output: '', error: "Error: profile 'personal' already exists" };
      }
      return { ok: true, output: 'ok' };
    },
    async runGiteeJson() {
      return { ok: true, data: { loggedIn: true, profile: 'personal', host: 'https://osc.gitee.work' } };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-login-'));
  try {
    const svc = new GiteeDevOpsService(fakeCli, new PreferencesStore(tmpDir));
    const res = await svc.login({ host: 'osc.gitee.work', token: 'pat-abc', profile: 'personal' });
    assert.equal(res.ok, true);
    assert.equal(res.auth.loggedIn, true);
    assert.deepEqual(
      calls.map((c) => c.slice(0, 2)),
      [['auth', 'login'], ['auth', 'logout'], ['auth', 'login']],
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GiteeDevOpsService.login rejects when auth status stays logged out', async () => {
  const fakeCli = {
    async runGiteeText() {
      return { ok: true, output: 'warning: tenant service returned 404' };
    },
    async runGiteeJson(args) {
      if (args[1] === 'status') {
        return { ok: false, data: { loggedIn: false }, error: 'Not logged in' };
      }
      return { ok: true, data: [] };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-login-fail-'));
  try {
    const svc = new GiteeDevOpsService(fakeCli, new PreferencesStore(tmpDir));
    const res = await svc.login({ host: 'https://gitee.com', token: 'pat-abc', profile: 'personal' });
    assert.equal(res.ok, false);
    assert.equal(res.auth.loggedIn, false);
    assert.match(res.error ?? '', /Not logged in/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GiteeDevOpsService.listAlignedSpaces filters collected spaces and uses TTL cache', async () => {
  let cliCalls = 0;
  const fakeCli = {
    async runGiteeJson(args) {
      cliCalls += 1;
      if (args[0] === 'self' && args[1] === 'space') {
        return {
          ok: true,
          data: [
            { id: 1, name: '源盾可信仓', uuid: 'SourceShield', collect: true },
            { id: 2, name: '未收藏空间', uuid: 'OtherSpace', collect: false },
          ],
        };
      }
      if (args[0] === 'team' && args[1] === 'workspace') {
        return {
          ok: true,
          data: {
            workspaces: [
              { workspaceKey: 'SourceShield', name: '源盾可信仓' },
              { workspaceKey: 'OtherSpace', name: '未收藏空间' },
            ],
          },
        };
      }
      return { ok: true, data: [] };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-spaces-'));
  try {
    const svc = new GiteeDevOpsService(fakeCli, new PreferencesStore(tmpDir));
    const favOnly = await svc.listAlignedSpaces();
    assert.equal(favOnly.ok, true);
    assert.equal(favOnly.totalCount, 2);
    assert.equal(favOnly.collectedCount, 1);
    assert.equal(cliCalls, 2);
    assert.deepEqual(favOnly.spaces, [
      { name: '源盾可信仓', uuid: 'SourceShield', workspaceKey: 'SourceShield', collect: true },
    ]);

    // Toggling collectedOnly should hit cache without extra CLI calls
    const allSpaces = await svc.listAlignedSpaces({ collectedOnly: false });
    assert.equal(allSpaces.cached, true);
    assert.equal(allSpaces.spaces.length, 2);
    assert.equal(allSpaces.spaces[0].collect, true);
    assert.equal(cliCalls, 2);

    // forceRefresh bypasses cache
    const refreshed = await svc.listAlignedSpaces({ collectedOnly: true, forceRefresh: true });
    assert.equal(refreshed.cached, false);
    assert.equal(cliCalls, 4);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GiteeDevOpsService.listAlignedSpaces falls back to team workspaces when self space fails or none collected', async () => {
  const timeoutCli = {
    async runGiteeJson(args) {
      if (args[0] === 'self' && args[1] === 'space') {
        return { ok: false, error: 'Error: 请求超时' };
      }
      if (args[0] === 'team' && args[1] === 'workspace') {
        return {
          ok: true,
          data: { workspaces: [{ workspaceKey: 'onetest526', name: 'onetest526' }] },
        };
      }
      return { ok: true, data: [] };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-fallback-'));
  try {
    const svc = new GiteeDevOpsService(timeoutCli, new PreferencesStore(tmpDir));
    const res = await svc.listAlignedSpaces({ collectedOnly: true });
    assert.equal(res.ok, true);
    assert.equal(res.fallbackToAll, true);
    assert.equal(res.spaces.length, 1);
    assert.equal(res.spaces[0].workspaceKey, 'onetest526');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('PreferencesStore persists preferences atomically', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-test-'));
  try {
    const store = new PreferencesStore(tmpDir);
    const initial = await store.load();
    assert.equal(initial.worklogPreset.initialized, false);

    await store.update((cur) => ({
      ...cur,
      activeTenantId: 'ent-1',
      activeSpace: { uuid: 'sp-1', workspaceKey: 'PAY', name: '支付平台' },
      preferredRepos: ['pay-core/payment-auth'],
      worklogPreset: {
        initialized: true,
        type: 'reality',
        dailyHours: 8,
        skipWeekend: true,
        submitForReview: false,
        extraFields: { jhrgz: 5 },
      },
    }));

    const reloaded = await store.load();
    assert.equal(reloaded.activeTenantId, 'ent-1');
    assert.equal(reloaded.activeSpace?.workspaceKey, 'PAY');
    assert.deepEqual(reloaded.worklogPreset.extraFields, { jhrgz: 5 });
    assert.equal(reloaded.teamSettings.aiMatchExecution, 'chat');
    assert.equal(reloaded.teamSettings.worklogMode, 'daily');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('MCP server exposes UI resource, entrypoints, and open_devops_panel over stdio', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-mcp-'));
  const serverPath = path.resolve(import.meta.dirname, '../lib/index.js');
  const child = spawn('node', [serverPath, `--data-dir=${tmpDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  function rpc(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.ok(init.result?.capabilities?.resources);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const toolsRes = await rpc(2, 'tools/list', {});
    const openTool = toolsRes.result.tools.find((t) => t.name === 'open_devops_panel');
    assert.ok(openTool);
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://gitee-devops/panel.html');
    assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'global', title: 'Gitee DevOps' },
    ]);

    const appGetState = toolsRes.result.tools.find((t) => t.name === 'app_get_state');
    assert.deepEqual(appGetState._meta?.ui?.visibility, ['app']);
    const appGetOverview = toolsRes.result.tools.find((t) => t.name === 'app_get_overview');
    assert.deepEqual(appGetOverview._meta?.ui?.visibility, ['app']);
    const teamCreateTask = toolsRes.result.tools.find((t) => t.name === 'team_create_task');
    assert.ok(teamCreateTask);
    const teamCollectToday = toolsRes.result.tools.find((t) => t.name === 'team_collect_today_activity');
    assert.ok(teamCollectToday);
    const teamStageDraft = toolsRes.result.tools.find((t) => t.name === 'team_stage_task_draft');
    assert.ok(teamStageDraft);
    const appSaveSettings = toolsRes.result.tools.find((t) => t.name === 'app_save_settings');
    assert.deepEqual(appSaveSettings._meta?.ui?.visibility, ['app']);

    const readRes = await rpc(3, 'resources/read', { uri: 'ui://gitee-devops/panel.html' });
    assert.equal(readRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(readRes.result.contents[0].text.includes('<title>Gitee DevOps</title>'));

    const callRes = await rpc(4, 'tools/call', { name: 'open_devops_panel', arguments: {} });
    assert.equal(callRes.result.isError, undefined);
    assert.ok(callRes.result.structuredContent?.preferences);
  } finally {
    child.kill();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('findCurrentSprint prioritizes date range even when sprint status is notStarted', () => {
  const sprints = [
    {
      sprintId: 'sp-old',
      name: '源盾 2026-1120',
      status: 'active',
      startDate: '2026-11-20T00:00:00.000Z',
      endDate: '2026-12-04T23:59:59.000Z',
    },
    {
      sprintId: 'sp-cur',
      name: '源盾 2026-1218',
      status: 'notStarted',
      startDate: '2026-12-06T16:00:00.000Z',
      endDate: '2026-12-20T15:59:59.999Z',
    },
  ];
  const matched = findCurrentSprint(sprints, new Date('2026-12-11T10:00:00.000Z'));
  assert.equal(matched?.sprintId, 'sp-cur');

  const fallbackActive = findCurrentSprint(sprints, new Date('2027-01-05T00:00:00.000Z'));
  assert.equal(fallbackActive?.sprintId, 'sp-old');
});

test('listSprintStories prioritizes Task item type and preserves statusType', async () => {
  let capturedIql = '';
  const fakeCli = {
    async runGiteeJson(args) {
      if (args[0] === 'team' && args[1] === 'itemtype') {
        return {
          ok: true,
          data: { itemTypes: [{ name: 'Story', key: 'story' }, { name: 'Task', key: null }] },
        };
      }
      if (args[0] === 'team' && args[1] === 'item' && args[2] === 'search') {
        capturedIql = args[args.indexOf('--iql') + 1];
        return {
          ok: true,
          data: {
            items: [
              { key: 'SS-1', name: '实现概览接口', status: { name: '进行中', type: 'InProgress' } },
              { key: 'SS-2', name: '完成单测', status: { name: '已完成', type: 'Finished' } },
            ],
          },
        };
      }
      return { ok: true, data: {} };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-task-'));
  try {
    const svc = new GiteeDevOpsService(fakeCli, new PreferencesStore(tmpDir));
    const res = await svc.listSprintStories('SourceShield', 'sp-cur');
    assert.equal(res.ok, true);
    assert.equal(res.itemTypeName, 'Task');
    assert.match(capturedIql, /"事项类型" = "Task"/);
    assert.equal(res.stories[0].statusType, 'InProgress');
    assert.equal(res.stories[1].statusType, 'Finished');
    assert.equal(res.cached, false);

    // Repeat call uses 5-minute TTL cache; forceRefresh bypasses cache
    const cachedRes = await svc.listSprintStories('SourceShield', 'sp-cur');
    assert.equal(cachedRes.cached, true);
    assert.equal(cachedRes.stories[0].key, 'SS-1');
    const refreshedRes = await svc.listSprintStories('SourceShield', 'sp-cur', undefined, { forceRefresh: true });
    assert.equal(refreshedRes.cached, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('getOverviewStats aggregates Code status, Team Tasks, and favorite Pipeline builds with Docker images', async () => {
  const pipeArgsLog = [];
  const fakeCli = {
    async inspectGitWorkspace() {
      return {
        isGitRepo: true,
        repoRoot: '/repo/demo',
        branch: 'feat/overview',
        repoFullPath: 'xly-poc/demo-repo',
        aheadCount: 2,
        statusLines: [' M src/app.ts'],
        recentCommits: ['abc feat: wip'],
      };
    },
    async runGiteeJson(args) {
      if (args[0] === 'auth' && args[1] === 'status') {
        return { ok: true, data: { loggedIn: true, tenantId: 'xly-poc' } };
      }
      if (args[0] === 'code' && args[1] === 'pr' && args[2] === 'list') {
        return {
          ok: true,
          data: [{ iid: 42, title: 'feat: overview panel', state: 'opened' }],
        };
      }
      if (args[0] === 'team' && args[1] === 'sprint') {
        const now = Date.now();
        return {
          ok: true,
          data: {
            sprints: [
              {
                sprintId: 'sp-1',
                name: '源盾 1206-1220',
                status: 'notStarted',
                startDate: new Date(now - 2 * 86400000).toISOString(),
                endDate: new Date(now + 5 * 86400000).toISOString(),
              },
            ],
          },
        };
      }
      if (args[0] === 'team' && args[1] === 'itemtype') {
        return { ok: true, data: { itemTypes: [{ name: 'Task' }] } };
      }
      if (args[0] === 'team' && args[1] === 'item') {
        const iql = args[args.indexOf('--iql') + 1] ?? '';
        if (iql.includes('"负责人" in [currentUser()]')) {
          return {
            ok: true,
            data: {
              items: [
                { key: 'T-1', name: 'My Task 1', status: { name: 'Finished', type: 'Finished' } },
                { key: 'T-2', name: 'My Task 2', status: { name: '工时核对中', type: 'Done' } },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            items: [{ objectId: 'story-1', key: 'S-1', name: 'Sprint Story' }],
          },
        };
      }
      if (args[0] === 'pipe' && args[1] === 'pipeline' && args[2] === 'list') {
        pipeArgsLog.push(args);
        return {
          ok: true,
          data: { count: 1, list: [{ id: '29736', name: 'admin-fe-build' }] },
        };
      }
      if (args[0] === 'pipe' && args[1] === 'run' && args[2] === 'list') {
        return {
          ok: true,
          data: {
            counts: 2,
            list: [
              {
                buildId: 'b-2',
                buildNumber: '22',
                status: 'SUCC',
                startTime: 1700000000000,
                endTime: 1700000045000,
                trigger: { triggerUser: 'alice' },
              },
              {
                buildId: 'b-1',
                buildNumber: '21',
                status: 'FAIL',
                startTime: 1699990000000,
                endTime: 1699990010000,
                trigger: { triggerUser: 'bob' },
              },
            ],
          },
        };
      }
      if (args[0] === 'pipe' && args[1] === 'artifact' && args[2] === 'list') {
        assert.equal(args[3], 'b-2');
        return {
          ok: true,
          data: [
            {
              valType: 'DOCKER',
              name: 'IPIPE_DOCKER_IMAGE_URL',
              defaultValue: 'repo.gitee.work/gitee-trust-test/gitee-trust-admin-fe:test-22',
            },
            {
              valType: 'FILE',
              name: 'BUILD_LOG',
              defaultValue: 'https://example.com/log',
            },
          ],
        };
      }
      return { ok: true, data: {} };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-overview-'));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      activeTenantId: 'xly-poc',
      activeSpace: { uuid: 'SourceShield', workspaceKey: 'SourceShield', name: '源盾可信仓' },
    }));
    const svc = new GiteeDevOpsService(fakeCli, store);
    const ov = await svc.getOverviewStats('/repo/demo');

    assert.equal(ov.code.dirtyCount, 1);
    assert.equal(ov.code.aheadCount, 2);
    assert.equal(ov.code.currentBranchPr?.number, '42');
    assert.equal(ov.team.currentSprint?.sprintId, 'sp-1');
    assert.equal(ov.team.myTaskCount, 2);
    assert.deepEqual(ov.team.taskApproval, {
      totalTasks: 2,
      approvedCount: 1,
      checkingCount: 1,
      todoCount: 0,
      approvalState: 'checking',
    });
    assert.equal(ov.pipe.usedAllFallback, false);
    assert.ok(pipeArgsLog[0].includes('FAVORITE'));
    assert.equal(ov.pipe.runs.length, 2);
    assert.equal(ov.pipe.runs[0].buildNumber, '22');
    assert.equal(ov.pipe.runs[0].durationMs, 45000);
    assert.equal(
      ov.pipe.runs[0].imageUrl,
      'repo.gitee.work/gitee-trust-test/gitee-trust-admin-fe:test-22',
    );
    assert.equal(ov.pipe.runs[1].imageUrl, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('getTasksWorklogSummary distinguishes approved, partial_approved, unapproved, and none_logged', async () => {
  const mkSvc = async (map) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-wl-'));
    const fakeCli = {
      async runGiteeJson(args) {
        const key = args[3];
        const statusIdx = args.indexOf('--status');
        const status = statusIdx >= 0 ? args[statusIdx + 1] : 'all';
        const counts = map[key] ?? { all: 0, approved: 0, pending: 0, unapproved: 0 };
        return { ok: true, data: { count: counts[status] ?? 0, workLogs: [] } };
      },
    };
    return { svc: new GiteeDevOpsService(fakeCli, new PreferencesStore(tmpDir)), tmpDir };
  };

  const a = await mkSvc({
    'T-1': { all: 3, approved: 3, pending: 0, unapproved: 0 },
  });
  try {
    const res = await a.svc.getTasksWorklogSummary(['T-1']);
    assert.equal(res.approvalState, 'approved');
    assert.equal(res.approvedWorklogs, 3);
  } finally {
    await fs.rm(a.tmpDir, { recursive: true, force: true });
  }

  const b = await mkSvc({
    'T-1': { all: 2, approved: 2, pending: 0, unapproved: 0 },
    'T-2': { all: 0, approved: 0, pending: 0, unapproved: 0 },
  });
  try {
    const res = await b.svc.getTasksWorklogSummary(['T-1', 'T-2']);
    assert.equal(res.approvalState, 'partial_approved');
    assert.equal(res.tasksWithoutWorklog, 1);
  } finally {
    await fs.rm(b.tmpDir, { recursive: true, force: true });
  }

  const c = await mkSvc({
    'T-1': { all: 1, approved: 0, pending: 0, unapproved: 1 },
  });
  try {
    const res = await c.svc.getTasksWorklogSummary(['T-1']);
    assert.equal(res.approvalState, 'unapproved');
  } finally {
    await fs.rm(c.tmpDir, { recursive: true, force: true });
  }

  const d = await mkSvc({});
  try {
    const res = await d.svc.getTasksWorklogSummary(['T-1']);
    assert.equal(res.approvalState, 'none_logged');
  } finally {
    await fs.rm(d.tmpDir, { recursive: true, force: true });
  }
});

test('buildTaskTimeAndWorkloadValues fills both Planned and Actual date regions from one range', () => {
  const vals = buildTaskTimeAndWorkloadValues('2026-12-07', '2026-12-11');
  assert.equal(vals.DateSDate, vals.StartDate);
  assert.equal(vals.qiwangwanchengriqi, vals.ActualFinishTime);
  assert.ok(vals.qiwangwanchengriqi > vals.DateSDate);
  assert.equal(vals.planStoryPoint, 5);
  assert.equal(vals.StoryPoint1, 5);

  const explicit = buildTaskTimeAndWorkloadValues('2026-12-11', '2026-12-11', 1.5);
  assert.equal(explicit.DateSDate, explicit.StartDate);
  assert.equal(explicit.qiwangwanchengriqi, explicit.ActualFinishTime);
  assert.equal(explicit.planStoryPoint, 1.5);
  assert.equal(explicit.StoryPoint1, 1.5);
});

test('createTeamTask merges solidified Task defaults, dual-region timestamps, and transitions to 工时核对中', async () => {
  let capturedCreateArgs = [];
  const executedTransitions = [];
  const fakeCli = {
    async runGiteeJson(args) {
      if (args[0] === 'team' && args[1] === 'user' && args[2] === 'current') {
        return {
          ok: true,
          data: { userId: 'u-1', username: 'liumengchao', nickname: '刘孟超' },
        };
      }
      if (args[0] === 'team' && args[1] === 'item' && args[2] === 'create') {
        capturedCreateArgs = args;
        return { ok: true, data: { key: 'SourceShield-1200', title: '测试 Task' } };
      }
      if (args[0] === 'team' && args[1] === 'item' && args[2] === 'workflow') {
        return {
          ok: true,
          data: {
            current: 's1',
            states: {
              s1: { name: 'Start', category: 'todo' },
              s10: { name: 'InProgress', category: 'in_progress' },
              s14: { name: '工时核对中', category: 'done' },
            },
            transitions: [
              { source: 's1', transition: '进行中', target: 's10' },
              { source: 's10', transition: '提交核对', target: 's14' },
            ],
          },
        };
      }
      if (args[0] === 'team' && args[1] === 'transition' && args[2] === 'execute') {
        executedTransitions.push(args[args.indexOf('--transition') + 1]);
        return { ok: true, data: { status: 'ok' } };
      }
      return { ok: true, data: {} };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-taskcreate-'));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      activeSpace: { uuid: 'SourceShield', workspaceKey: 'SourceShield', name: '源盾可信仓' },
      teamTaskDefaults: {
        defaultAssigneeCurrentUser: true,
        priority: 'ec31e4c1-b55b-479d-be97-86d5f7bf38ef',
        view_project: 'Gitee SourceShield源盾可信中心仓1.0',
        Dropdown2: '主线产品',
        Dropdown_task: '软件开发',
        suoshutuandui: '源盾SourceShield团队',
        suoshuchanpin: 'SourceShield',
        extraValues: {},
      },
    }));
    const svc = new GiteeDevOpsService(fakeCli, store);
    const res = await svc.createTeamTask({
      title: '测试 Task',
      startDate: '2026-12-11',
      endDate: '2026-12-11',
      workloadDays: 1,
      sprintId: 'sp-cur',
      parentKey: 'SourceShield-1150',
    });
    assert.equal(res.ok, true);
    assert.ok(capturedCreateArgs.includes('--item-type'));
    assert.equal(capturedCreateArgs[capturedCreateArgs.indexOf('--parent') + 1], 'SourceShield-1150');
    const values = JSON.parse(capturedCreateArgs[capturedCreateArgs.indexOf('--values') + 1]);
    assert.equal(values.assignee[0].value, 'u-1');
    assert.equal(values.priority, 'ec31e4c1-b55b-479d-be97-86d5f7bf38ef');
    assert.deepEqual(values.view_project, ['Gitee SourceShield源盾可信中心仓1.0']);
    assert.deepEqual(values.Dropdown2, ['主线产品']);
    assert.deepEqual(values.Dropdown_task, ['软件开发']);
    assert.deepEqual(values.suoshutuandui, ['源盾SourceShield团队']);
    assert.deepEqual(values.suoshuchanpin, ['SourceShield']);
    assert.deepEqual(values.sprint, ['sp-cur']);
    assert.equal(values.DateSDate, values.StartDate);
    assert.equal(values.qiwangwanchengriqi, values.ActualFinishTime);
    assert.equal(values.planStoryPoint, 1);
    assert.equal(values.StoryPoint1, 1);
    assert.deepEqual(executedTransitions, ['进行中', '提交核对']);
    assert.equal(res.transition?.targetStatusName, '工时核对中');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('findWorkflowTransitionPath finds shortest multi-hop transition sequence', () => {
  const wf = {
    current: 's1',
    states: {
      s1: { name: 'Start' },
      s10: { name: 'InProgress' },
      s14: { name: '工时核对中' },
      s11: { name: 'Finished' },
    },
    transitions: [
      { source: 's1', transition: '进行中', target: 's10' },
      { source: 's10', transition: '提交核对', target: 's14' },
      { source: 's14', transition: '核对完成', target: 's11' },
    ],
  };
  assert.deepEqual(findWorkflowTransitionPath(wf, '工时核对中'), {
    found: true,
    alreadyAtTarget: false,
    steps: ['进行中', '提交核对'],
    targetStateName: '工时核对中',
  });
  assert.equal(findWorkflowTransitionPath({ ...wf, current: 's14' }, '工时核对中').alreadyAtTarget, true);
});

test('summarizeTaskWorklogStatuses classifies Finished, 工时核对中, and Start/InProgress Tasks', () => {
  assert.equal(summarizeTaskWorklogStatuses([]).approvalState, 'no_tasks');
  assert.equal(
    summarizeTaskWorklogStatuses([
      { key: '1', status: 'Finished' },
      { key: '2', status: 'Finished' },
      { key: '3', status: '已取消' },
    ]).approvalState,
    'approved',
  );
  assert.equal(
    summarizeTaskWorklogStatuses([
      { key: '1', status: '工时核对中' },
      { key: '2', status: '管理工时核对中' },
    ]).approvalState,
    'checking',
  );
  assert.equal(
    summarizeTaskWorklogStatuses([{ key: '1', status: 'InProgress' }]).approvalState,
    'todo',
  );
});

test('buildDraftCandidatesFromSignals builds Task title candidates strictly from today Git commits', () => {
  const candidates = buildDraftCandidatesFromSignals(
    [
      '2361de65 fix: 补充 CentOS/openEuler 仓库路径前缀并同步测试',
      '05ea489f feat: 优化 Skill 详情依赖安全维度与风险明细抽屉展示',
    ],
    '2026-12-14',
  );
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].parentKey, undefined);
  assert.equal(candidates[0].title, '补充 CentOS/openEuler 仓库路径前缀并同步测试');
  assert.equal(candidates[1].title, '优化 Skill 详情依赖安全维度与风险明细抽屉展示');
  assert.match(candidates[0].reason ?? '', /今日 Git 提交/);
});

test('autoDraftTask inspects only configured workspace Git commits and supports switching/clearing', async () => {
  const inspectedDirs = [];
  const fakeCli = {
    async inspectGitWorkspace(cwd) {
      inspectedDirs.push(cwd);
      return {
        isGitRepo: true,
        repoRoot: cwd,
        branch: 'feat/trust-repo-test',
        repoFullPath: 'xly-poc/sourceshield',
        aheadCount: 1,
        statusLines: [' M ignored-dirty.ts'],
        recentCommits: ['abc1234 feat: 补充可信仓库路径回归测试'],
        todayCommits: cwd.includes('main')
          ? ['abc1234 feat: 补充可信仓库路径回归测试']
          : ['def5678 fix: 修复可信仓库鉴权路径'],
        todayCommitStats: 'src/repo.ts | 12 ++++++',
      };
    },
    async runGiteeJson(args) {
      if (args[0] === 'team' && args[1] === 'sprint') {
        const now = Date.now();
        return {
          ok: true,
          data: {
            sprints: [
              {
                sprintId: 'sp-cur',
                name: '源盾 2026-1218',
                status: 'notStarted',
                startDate: new Date(now - 86400000).toISOString(),
                endDate: new Date(now + 5 * 86400000).toISOString(),
              },
            ],
          },
        };
      }
      return { ok: true, data: {} };
    },
  };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-draft-'));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      activeSpace: { uuid: 'SourceShield', workspaceKey: 'SourceShield', name: '源盾可信仓' },
      codeSettings: {
        ...cur.codeSettings,
        extraWorkspacePaths: ['/repo/extra-one'],
      },
    }));
    const svc = new GiteeDevOpsService(fakeCli, store);
    const res = await svc.autoDraftTask('/repo/main');
    assert.equal(res.ok, true);
    assert.deepEqual(inspectedDirs, ['/repo/main', '/repo/extra-one']);
    assert.equal(res.taskDraft?.sprintId, 'sp-cur');
    assert.equal(res.activity.localRepos[0].todayCommitStats, 'src/repo.ts | 12 ++++++');
    assert.equal(res.taskDraft?.candidates.length, 2);
    assert.equal(res.taskDraft?.candidates[0].parentKey, undefined);
    assert.equal(res.taskDraft?.candidates[0].title, '补充可信仓库路径回归测试');
    assert.equal(res.taskDraft?.candidates[1].title, '修复可信仓库鉴权路径');

    const switched = await svc.selectTaskDraftCandidate(1);
    assert.equal(switched.taskDraft?.activeIndex, 1);

    await svc.clearTaskDraft();
    const afterClear = await store.load();
    assert.equal(afterClear.taskDraft, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('stageTaskDraft persists AI-matched Story candidates and lets user switch candidates', async () => {
  const fakeCli = {
    async runGiteeJson() {
      return { ok: true, data: {} };
    },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-stage-'));
  try {
    const store = new PreferencesStore(tmpDir);
    const svc = new GiteeDevOpsService(fakeCli, store);
    const staged = await svc.stageTaskDraft({
      sprintId: 'sp-cur',
      sourceSummary: '今日配置仓库 commit + 对话',
      candidates: [
        {
          parentKey: 'SS-1150',
          parentTitle: '可信仓库改版',
          title: '补充 CentOS/openEuler 仓库路径测试',
          reason: 'AI 根据 commit 与对话语义匹配',
          workloadDays: 1,
        },
        {
          parentKey: 'SS-1086',
          parentTitle: 'skill 市场 1.4 安全审计优化',
          title: '完善 Skill 安全审计测试',
          reason: '次选 Story',
          workloadDays: 0.5,
        },
      ],
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.taskDraft.activeIndex, 0);
    assert.equal(staged.taskDraft.candidates[0].parentKey, 'SS-1150');

    const switched = await svc.selectTaskDraftCandidate(1);
    assert.equal(switched.taskDraft?.activeIndex, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeFolderPaths trims trailing slashes and deduplicates cleanly', () => {
  assert.deepEqual(
    normalizeFolderPaths([
      ' /Users/dev/repo-a/ ',
      '/Users/dev/repo-a',
      '/Users/dev/repo-b///',
      '',
      '/',
    ]),
    ['/Users/dev/repo-a', '/Users/dev/repo-b', '/'],
  );
});

test('resolvePickerDefaultDir picks existing directory or parent and falls back safely', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-picker-dir-'));
  try {
    assert.equal(resolvePickerDefaultDir(tmpDir), tmpDir);
    assert.equal(resolvePickerDefaultDir(path.join(tmpDir, 'missing-child')), tmpDir);
    assert.equal(resolvePickerDefaultDir('/definitely/missing/root/path'), os.homedir());
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Windows folder picker embeds the initial directory in one PowerShell command argument', () => {
  const initialDir = "C:\\Users\\O'Brien\\repos";
  const args = buildWindowsFolderPickerArgs(initialDir);
  assert.equal(args.length, 4);
  assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-STA', '-Command']);
  assert.equal(args.includes(initialDir), false);
  assert.match(args[3], /\[Console\]::OutputEncoding = \[System\.Text\.Encoding\]::UTF8/);
  assert.ok(args[3].includes(`$dlg.SelectedPath = 'C:\\Users\\O''Brien\\repos'`));
  assert.equal(args[3].includes('$args[0]'), false);
});

test('buildGitAuthorPattern and getCurrentWeekRange build clean weekly boundaries and author regex', () => {
  assert.equal(buildGitAuthorPattern('dev@example.com', 'Dev User'), '(dev@example\\.com|Dev User)');
  assert.equal(buildGitAuthorPattern('dev@example.com', undefined), 'dev@example\\.com');
  assert.equal(buildGitAuthorPattern(undefined, undefined), undefined);

  assert.deepEqual(getCurrentWeekRange('2026-12-14'), {
    monday: '2026-12-14',
    friday: '2026-12-18',
    today: '2026-12-14',
    effectiveEnd: '2026-12-14',
    elapsedWorkdays: 1,
  });
  assert.deepEqual(getCurrentWeekRange('2026-12-18'), {
    monday: '2026-12-14',
    friday: '2026-12-18',
    today: '2026-12-18',
    effectiveEnd: '2026-12-18',
    elapsedWorkdays: 5,
  });
  assert.deepEqual(getCurrentWeekRange('2026-12-20'), {
    monday: '2026-12-14',
    friday: '2026-12-18',
    today: '2026-12-20',
    effectiveEnd: '2026-12-18',
    elapsedWorkdays: 5,
  });
});

test('weekly mode merges single-day commits into 1 card and auto-matches best sprint Story', () => {
  const stories = [
    { key: 'SourceShield-1154', name: '- 渗透问题修复', status: 'Start' },
    { key: 'SourceShield-1150', name: '可信仓库改版', status: 'Start' },
    { key: 'SourceShield-1086', name: 'skill 市场 1.4 安全审计优化', status: 'Start' },
  ];
  const candidates = buildDraftCandidatesFromSignals(
    [
      '1111111 2026-12-14 fix: 补充 CentOS/openEuler 仓库路径前缀并同步测试',
      '2222222 2026-12-14 chore: 优化 CentOS 使用指引',
    ],
    '2026-12-14',
    {
      mode: 'weekly',
      weekStart: '2026-12-14',
      weekEnd: '2026-12-18',
      effectiveEnd: '2026-12-14',
      elapsedWorkdays: 1,
      stories,
      repoContextText: 'trust-center-feat',
    },
  );
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].parentKey, 'SourceShield-1150');
  assert.equal(candidates[0].parentTitle, '可信仓库改版');
  assert.equal(candidates[0].startDate, '2026-12-14');
  assert.equal(candidates[0].endDate, '2026-12-14');
  assert.equal(candidates[0].workloadDays, 1);

  const skillHit = matchBestStoryForContext('优化 Skill 详情依赖安全维度与风险明细', stories);
  assert.equal(skillHit?.story.key, 'SourceShield-1086');
});

test('weekly mode drafts 5-day workload split across Mon-Fri commits and supports batch creation', async () => {
  const inspectCalls = [];
  const createCalls = [];
  const fakeCli = {
    async inspectGitWorkspace(cwd, opts) {
      inspectCalls.push({ cwd, opts });
      return {
        isGitRepo: true,
        repoRoot: cwd,
        branch: 'feat/weekly',
        repoFullPath: 'xly-poc/sourceshield',
        statusLines: [],
        recentCommits: [],
        todayCommits: [
          'aaa1111 2026-12-14 feat: 可信仓库路径规范化改造',
          'bbb2222 2026-12-17 fix: 修复 Skill 安全审计权限校验',
        ],
        todayCommitStats: 'src/repo.ts | 10 +++',
      };
    },
    async runGiteeJson(args) {
      if (args[0] === 'team' && args[1] === 'user' && args[2] === 'current') {
        return { ok: true, data: { userId: 'u-1', username: 'dev', nickname: 'Dev' } };
      }
      if (args[0] === 'team' && args[1] === 'sprint') {
        const now = Date.now();
        return {
          ok: true,
          data: {
            sprints: [
              {
                sprintId: 'sp-cur',
                name: '源盾 2026-1218',
                status: 'notStarted',
                startDate: new Date(now - 86400000).toISOString(),
                endDate: new Date(now + 4 * 86400000).toISOString(),
              },
            ],
          },
        };
      }
      if (args[0] === 'team' && args[1] === 'item' && args[2] === 'create') {
        const key = `SS-${200 + createCalls.length + 1}`;
        createCalls.push(args);
        return { ok: true, data: { key } };
      }
      if (args[0] === 'team' && args[1] === 'item' && args[2] === 'workflow') {
        return { ok: true, data: { current: 's-start', states: { 's-check': { name: '工时核对中' } }, transitions: [{ source: 's-start', transition: '提交核对', target: 's-check' }] } };
      }
      if (args[0] === 'team' && args[1] === 'transition' && args[2] === 'execute') {
        return { ok: true, data: {} };
      }
      return { ok: true, data: {} };
    },
  };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-weekly-'));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      activeSpace: { uuid: 'SourceShield', workspaceKey: 'SourceShield', name: '源盾可信仓' },
      teamSettings: { worklogMode: 'weekly', gitOnlySelfCommits: true },
    }));
    const svc = new GiteeDevOpsService(fakeCli, store);
    const drafted = await svc.autoDraftTask('/repo/main', 'weekly');
    assert.equal(drafted.ok, true);
    assert.equal(inspectCalls[0].opts.onlyAuthor, true);
    assert.match(inspectCalls[0].opts.since, /^\d{4}-\d{2}-\d{2} 00:00:00$/);
    assert.equal(drafted.taskDraft?.mode, 'weekly');
    assert.ok((drafted.taskDraft?.candidates.length ?? 0) >= 1 && (drafted.taskDraft?.candidates.length ?? 0) <= 2);
    const totalDays = drafted.taskDraft?.candidates.reduce((s, c) => s + (c.workloadDays ?? 0), 0);
    assert.equal(totalDays, drafted.activity.elapsedWorkdays);

    // Explicitly verify multi-day Friday draft behavior (5 workdays split across multi-day commits)
    const fridayDraft = buildDraftCandidatesFromSignals(
      [
        'aaa1111 2026-12-14 feat: 可信仓库路径规范化改造',
        'bbb2222 2026-12-17 fix: 修复 Skill 安全审计权限校验',
      ],
      '2026-12-18',
      { mode: 'weekly', weekStart: '2026-12-14', weekEnd: '2026-12-18', effectiveEnd: '2026-12-18', elapsedWorkdays: 5 },
    );
    assert.equal(fridayDraft.length, 2);
    assert.equal(fridayDraft[0].workloadDays, 3);
    assert.equal(fridayDraft[1].workloadDays, 2);

    const batch = await svc.createTeamTasksBatch([
      {
        title: fridayDraft[0].title,
        parentKey: 'SS-1150',
        sprintId: 'sp-cur',
        startDate: fridayDraft[0].startDate,
        endDate: fridayDraft[0].endDate,
        workloadDays: fridayDraft[0].workloadDays,
        autoTransitionToCheck: true,
      },
      {
        title: fridayDraft[1].title,
        parentKey: 'SS-1086',
        sprintId: 'sp-cur',
        startDate: fridayDraft[1].startDate,
        endDate: fridayDraft[1].endDate,
        workloadDays: fridayDraft[1].workloadDays,
        autoTransitionToCheck: true,
      },
    ]);
    assert.equal(batch.ok, true);
    assert.equal(batch.createdCount, 2);
    assert.equal(batch.failedCount, 0);
    assert.deepEqual(
      batch.results.map((r) => r.key),
      ['SS-201', 'SS-202'],
    );
    const afterBatch = await store.load();
    assert.equal(afterBatch.weeklyCreation?.workloadDays, 5);
    assert.deepEqual(afterBatch.weeklyCreation?.keys, ['SS-201', 'SS-202']);
    assert.equal(afterBatch.weeklyCreation?.completed, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('resolveChatCompletionsUrl, redactPreferencesSecrets, and normalizeLlmDraftResponse behave cleanly', () => {
  assert.equal(resolveChatCompletionsUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(resolveChatCompletionsUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(resolveChatCompletionsUrl('https://gw.example.com/openai/chat/completions'), 'https://gw.example.com/openai/chat/completions');

  const parsed = normalizeLlmDraftResponse(
    '```json\n{"sourceSummary":"1 repo","candidates":[{"parentKey":"sourceshield-1086","title":"完善 Skill 安全审计","startDate":"2026-12-14","endDate":"2026-12-22","workloadDays":3,"reason":"匹配测试"}]}\n```',
    {
      mode: 'weekly',
      date: '2026-12-14',
      weekStart: '2026-12-14',
      effectiveEnd: '2026-12-14',
      elapsedWorkdays: 1,
      defaultSourceSummary: 'fallback',
      stories: [{ key: 'SourceShield-1086', name: 'skill 市场 1.4 安全审计优化', status: 'Start' }],
    },
  );
  assert.equal(parsed.candidates[0].parentKey, 'SourceShield-1086');
  assert.equal(parsed.candidates[0].parentTitle, 'skill 市场 1.4 安全审计优化');
  assert.equal(parsed.candidates[0].endDate, '2026-12-14'); // clamped to effectiveEnd
  assert.equal(parsed.candidates[0].workloadDays, 1); // capped to elapsedWorkdays
});

test('weekly LLM candidates with one matched Story are split into one Task per day', () => {
  const parsed = normalizeLlmDraftResponse(
    JSON.stringify({
      sourceSummary: '本周安全审计优化',
      candidates: [
        {
          parentKey: 'SourceShield-1086',
          title: '逐日推进 Skill 安全审计',
          startDate: '2026-12-14',
          endDate: '2026-12-16',
          workloadDays: 2,
          reason: '多天提交均匹配同一 Story',
        },
      ],
    }),
    {
      mode: 'weekly',
      date: '2026-12-16',
      weekStart: '2026-12-14',
      effectiveEnd: '2026-12-16',
      elapsedWorkdays: 3,
      defaultSourceSummary: 'fallback',
      stories: [{ key: 'SourceShield-1086', name: 'skill 市场 1.4 安全审计优化', status: 'Start' }],
    },
  );
  assert.deepEqual(
    parsed.candidates.map((candidate) => ({
      startDate: candidate.startDate,
      endDate: candidate.endDate,
      workloadDays: candidate.workloadDays,
      parentKey: candidate.parentKey,
    })),
    [
      { startDate: '2026-12-14', endDate: '2026-12-14', workloadDays: 1, parentKey: 'SourceShield-1086' },
      { startDate: '2026-12-15', endDate: '2026-12-15', workloadDays: 1, parentKey: 'SourceShield-1086' },
      { startDate: '2026-12-16', endDate: '2026-12-16', workloadDays: 1, parentKey: 'SourceShield-1086' },
    ],
  );
});

test('weekly multi-Story days become separate one-day Tasks with workload split within the day', () => {
  const parsed = normalizeLlmDraftResponse(
    JSON.stringify({
      sourceSummary: '本周可信仓库与 Skill 安全审计',
      candidates: [
        {
          parentKey: 'SourceShield-1150',
          title: '可信仓库标题与多语言标签',
          startDate: '2026-12-14',
          endDate: '2026-12-14',
          workloadDays: 0.3,
          reason: '可信仓库提交',
        },
        {
          parentKey: 'SourceShield-1086',
          title: 'Skill 依赖安全维度与风险明细',
          startDate: '2026-12-14',
          endDate: '2026-12-14',
          workloadDays: 0.7,
          reason: 'Skill 安全审计提交',
        },
        {
          parentKey: 'SourceShield-1150',
          title: '公开仓库展示与收藏导航',
          startDate: '2026-12-15',
          endDate: '2026-12-15',
          workloadDays: 0.5,
          reason: '公开仓库提交',
        },
        {
          parentKey: 'SourceShield-1150',
          title: '卡片视觉与响应式布局',
          startDate: '2026-12-16',
          endDate: '2026-12-16',
          workloadDays: 0.5,
          reason: '视觉统一提交',
        },
      ],
    }),
    {
      mode: 'weekly',
      date: '2026-12-16',
      weekStart: '2026-12-14',
      effectiveEnd: '2026-12-16',
      elapsedWorkdays: 3,
      defaultSourceSummary: 'fallback',
      stories: [
        { key: 'SourceShield-1150', name: '可信仓库改版', status: 'Start' },
        { key: 'SourceShield-1086', name: 'skill 市场 1.4 安全审计优化', status: 'Start' },
      ],
    },
  );
  assert.equal(parsed.candidates.length, 4);
  const day14 = parsed.candidates.filter((candidate) => candidate.startDate === '2026-12-14');
  assert.deepEqual(day14.map((candidate) => candidate.parentKey), ['SourceShield-1150', 'SourceShield-1086']);
  const workloadByDate = new Map();
  for (const candidate of parsed.candidates) {
    workloadByDate.set(
      candidate.startDate,
      Math.round(((workloadByDate.get(candidate.startDate) ?? 0) + candidate.workloadDays) * 100) / 100,
    );
  }
  assert.equal(workloadByDate.get('2026-12-14'), 1);
  assert.equal(workloadByDate.get('2026-12-15'), 1);
  assert.equal(workloadByDate.get('2026-12-16'), 1);
});

test('buildDailyStoryHints keeps multiple matched Stories per day and ignores generic-only matches', () => {
  const stories = [
    { key: 'SourceShield-1150', name: '可信仓库改版', status: 'Start' },
    { key: 'SourceShield-1086', name: 'skill 市场 1.4 安全审计优化', status: 'Start' },
    { key: 'SourceShield-1154', name: '- 渗透问题修复', status: 'Start' },
  ];
  const hints = buildDailyStoryHints(
    [
      '05ea489f 2026-12-14 feat: 优化 Skill 详情依赖安全维度与风险明细抽屉展示',
      'd32f3dfe 2026-12-14 feat: 优化可信仓库展示标题与多语言标签解析并同步测试',
      '614ee490 2026-12-15 feat: 重构角色管理页面布局并接入企业管理员与服务端首屏取数',
      '00c5eada 2026-12-15 feat: 优化公开仓库展示与收藏导航逻辑',
      'e38a5d78 2026-12-16 chore: 移除无用 katex 依赖与引用并升级 semver 修复漏洞',
      '3280355d 2026-12-16 style: 统一可信仓库、黄金镜像及 Skill 市场卡片视觉与响应式布局',
    ],
    stories,
  );
  const keysByDate = new Map();
  for (const hint of hints) {
    keysByDate.set(hint.date, [...(keysByDate.get(hint.date) ?? []), hint.storyKey]);
  }
  assert.deepEqual(keysByDate.get('2026-12-14'), ['SourceShield-1086', 'SourceShield-1150']);
  assert.deepEqual(keysByDate.get('2026-12-15'), ['SourceShield-1150']);
  assert.deepEqual(keysByDate.get('2026-12-16'), ['SourceShield-1150']);
  assert.equal(hints.some((hint) => hint.storyKey === 'SourceShield-1154'), false);
});

test('weekly normalization adds a missing Story that was matched by real commits', () => {
  const parsed = normalizeLlmDraftResponse(
    JSON.stringify({
      sourceSummary: '本周可信仓库与 Skill 安全审计',
      candidates: [
        {
          parentKey: 'SourceShield-1150',
          title: '可信仓库标题与多语言标签',
          startDate: '2026-12-14',
          endDate: '2026-12-14',
          workloadDays: 1,
          reason: '可信仓库提交',
        },
      ],
    }),
    {
      mode: 'weekly',
      date: '2026-12-16',
      weekStart: '2026-12-14',
      effectiveEnd: '2026-12-16',
      elapsedWorkdays: 3,
      defaultSourceSummary: 'fallback',
      stories: [
        { key: 'SourceShield-1150', name: '可信仓库改版', status: 'Start' },
        { key: 'SourceShield-1086', name: 'skill 市场 1.4 安全审计优化', status: 'Start' },
      ],
      storyHints: [
        {
          date: '2026-12-14',
          storyKey: 'SourceShield-1086',
          storyName: 'skill 市场 1.4 安全审计优化',
          score: 31,
          commitTitles: ['优化 Skill 详情依赖安全维度与风险明细抽屉展示'],
        },
      ],
    },
  );
  assert.equal(parsed.candidates.length, 2);
  const skillTask = parsed.candidates.find((candidate) => candidate.parentKey === 'SourceShield-1086');
  assert.ok(skillTask);
  assert.equal(skillTask.startDate, '2026-12-14');
  assert.equal(skillTask.title, '优化 Skill 详情依赖安全维度与风险明细抽屉展示');
  assert.deepEqual(parsed.candidates.map((candidate) => candidate.workloadDays), [0.5, 0.5]);
});

test('weekly direct LLM prompt requires daily Task cards and enforces the split', async () => {
  let capturedBody = null;
  const fakeFetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  sourceSummary: '三天安全审计',
                  candidates: [
                    {
                      parentKey: 'SourceShield-1086',
                      title: '逐日推进 Skill 安全审计',
                      startDate: '2026-12-14',
                      endDate: '2026-12-16',
                      workloadDays: 2,
                      reason: '多天提交均匹配同一 Story',
                    },
                  ],
                }),
              },
            },
          ],
        }),
    };
  };

  const res = await summarizeCommitsWithDirectLlm({
    config: { source: 'direct_api', baseUrl: 'https://api.example.com/v1', apiKey: 'key', model: 'test-model' },
    mode: 'weekly',
    date: '2026-12-16',
    weekStart: '2026-12-14',
    effectiveEnd: '2026-12-16',
    elapsedWorkdays: 3,
    defaultSourceSummary: 'fallback',
    stories: [{ key: 'SourceShield-1086', name: 'skill 市场 1.4 安全审计优化', status: 'Start' }],
    localRepos: [
      {
        repoRoot: '/repo',
        branch: 'test',
        todayCommits: [
          'aaa1111 2026-12-14 feat: 安全审计页面',
          'bbb2222 2026-12-15 fix: 安全审计权限',
          'ccc3333 2026-12-16 test: 安全审计用例',
        ],
        todayCommitStats: '',
      },
    ],
    fetchImpl: fakeFetch,
  });

  const systemPrompt = capturedBody?.messages?.map((message) => message.content).join('\n') ?? '';
  assert.match(systemPrompt, /按「提交日期 \+ Story」归类/);
  assert.match(systemPrompt, /禁止跨天 Task/);
  assert.match(systemPrompt, /同一天匹配多个不同 Story 时，每个 Story 各生成 1 条/);
  assert.match(systemPrompt, /同一天所有 Task 的 workloadDays 合计为 1/);
  assert.equal(res.candidates.length, 3);
  assert.ok(res.candidates.every((candidate) => candidate.startDate === candidate.endDate));
  assert.ok(res.candidates.every((candidate) => candidate.workloadDays === 1));
});

test('summarizeWithDirectModel calls direct LLM once with thinking disabled and reuses draft when commit fingerprint unchanged', async () => {
  let fetchCount = 0;
  let capturedBody = null;
  const fakeFetch = async (_url, init) => {
    fetchCount += 1;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  sourceSummary: '1 个仓库 · 1 条提交',
                  candidates: [
                    {
                      parentKey: 'SS-1150',
                      title: '完善可信仓库路径测试',
                      startDate: '2026-12-14',
                      endDate: '2026-12-14',
                      workloadDays: 1,
                      reason: '直接模型总结',
                    },
                  ],
                }),
              },
            },
          ],
        }),
    };
  };

  const fakeCli = {
    async inspectGitWorkspace(cwd) {
      return {
        isGitRepo: true,
        repoRoot: cwd,
        branch: 'feat/test',
        statusLines: [],
        recentCommits: ['abc1234 fix: 仓库路径'],
        todayCommits: ['abc1234 2026-12-14 fix: 仓库路径'],
        todayCommitStats: 'src/repo.ts | 5 ++',
      };
    },
    async runGiteeJson(args) {
      if (args[0] === 'team' && args[1] === 'sprint') {
        const now = Date.now();
        return {
          ok: true,
          data: {
            sprints: [
              {
                sprintId: 'sp-1',
                name: '源盾',
                status: 'active',
                startDate: new Date(now - 86400000).toISOString(),
                endDate: new Date(now + 86400000).toISOString(),
              },
            ],
          },
        };
      }
      if (args[0] === 'team' && args[1] === 'itemtype') {
        return { ok: true, data: { itemTypes: [{ name: 'Story', key: 'story' }] } };
      }
      if (args[0] === 'team' && args[1] === 'item' && args[2] === 'search') {
        return {
          ok: true,
          data: { items: [{ key: 'SS-1150', name: '可信仓库改版', status: { name: 'Start' } }] },
        };
      }
      return { ok: true, data: {} };
    },
  };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-devops-llm-'));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      activeSpace: { uuid: 'SourceShield', workspaceKey: 'SourceShield', name: '源盾' },
      aiModel: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-secret-value-9876',
        model: 'deepseek-chat',
        autoIntervalMinutes: 5,
      },
    }));

    const loaded = await store.load();
    const redacted = redactPreferencesSecrets(loaded);
    assert.equal(redacted.aiModel.apiKeyConfigured, true);
    assert.equal(redacted.aiModel.apiKeyMasked, 'sk-••••9876');
    assert.equal('apiKey' in redacted.aiModel, false);

    const svc = new GiteeDevOpsService(fakeCli, store);
    const first = await svc.summarizeWithDirectModel({ workspacePath: '/repo/a', mode: 'daily', fetchImpl: fakeFetch });
    assert.equal(first.ok, true);
    assert.deepEqual(capturedBody?.thinking, { type: 'disabled' });
    assert.equal(first.reused, false);
    assert.equal(fetchCount, 1);
    assert.equal(first.taskDraft?.candidates[0].parentKey, 'SS-1150');

    const second = await svc.summarizeWithDirectModel({ workspacePath: '/repo/a', mode: 'daily', fetchImpl: fakeFetch });
    assert.equal(second.ok, true);
    assert.equal(second.reused, true);
    assert.equal(fetchCount, 1); // unchanged commits -> zero LLM calls!
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('weekly background summarization skips once this week already has created Tasks', async () => {
  const weekStart = getCurrentWeekRange().monday;
  const fakeCli = {
    async inspectGitWorkspace(cwd) {
      return {
        isGitRepo: true,
        repoRoot: cwd,
        branch: 'test',
        statusLines: [],
        recentCommits: ['abc1234 feat: weekly work'],
        todayCommits: ['abc1234 2026-12-18 feat: weekly work'],
        todayCommitStats: '',
      };
    },
    async runGiteeJson() {
      throw new Error('Gitee CLI must not be called after weekly completion');
    },
  };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gitee-devops-week-done-"));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      activeSpace: { uuid: 'SourceShield', workspaceKey: 'SourceShield', name: '源盾' },
      teamSettings: { worklogMode: 'weekly', gitOnlySelfCommits: true },
      aiModel: {
        enabled: true,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'test-model',
        autoIntervalMinutes: 120,
      },
      weeklyCreation: {
        weekStart,
        workloadDays: 5,
        keys: ['SourceShield-1176'],
        updatedAt: new Date().toISOString(),
        completed: true,
      },
    }));
    const svc = new GiteeDevOpsService(fakeCli, store);
    const res = await svc.summarizeWithDirectModel({
      workspacePath: '/repo',
      mode: 'weekly',
      fetchImpl: async () => {
        throw new Error('LLM must not be called after weekly completion');
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.skipped, true);
    assert.equal((await store.load()).taskDraft, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('pipeline runs and image URLs are cached for repeated tab loads', async () => {
  const calls = [];
  const fakeCli = {
    async runGiteeJson(args) {
      calls.push(args);
      if (args[0] === 'pipe' && args[1] === 'run' && args[2] === 'list') {
        return {
          ok: true,
          data: {
            list: [
              {
                buildId: 'build-1',
                buildNumber: '9',
                status: 'SUCC',
                startTime: 1700000000000,
                endTime: 1700000045000,
                trigger: { triggerUser: 'alice', triggerMode: 'AUTO' },
              },
              {
                buildId: 'build-0',
                buildNumber: '8',
                status: 'FAIL',
                startTime: 1699990000000,
                endTime: 1699990010000,
              },
            ],
          },
        };
      }
      if (args[0] === 'pipe' && args[1] === 'artifact' && args[2] === 'list') {
        return {
          ok: true,
          data: [
            {
              valType: 'DOCKER',
              name: 'IPIPE_DOCKER_IMAGE_URL',
              defaultValue: 'repo.example.com/team/app:test-9',
            },
          ],
        };
      }
      throw new Error(`unexpected CLI call: ${args.join(' ')}`);
    },
  };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gitee-devops-pipe-cache-"));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      activeTenantId: 'xly-poc',
      activeSpace: { uuid: 'SourceShield', workspaceKey: 'SourceShield', name: '源盾' },
    }));
    const svc = new GiteeDevOpsService(fakeCli, store);
    const first = await svc.getPipelineRunsWithImages('pipe-1', 5, { skipPersist: true });
    assert.equal(first.ok, true);
    assert.equal(first.runs[0].imageUrls[0], 'repo.example.com/team/app:test-9');
    assert.equal(calls.filter((args) => args[0] === 'pipe').length, 2);

    const secondSvc = new GiteeDevOpsService(fakeCli, new PreferencesStore(tmpDir));
    const second = await secondSvc.getPipelineRunsWithImages('pipe-1', 5, { skipPersist: true });
    assert.equal(second.ok, true);
    assert.equal(second.cached, true);
    assert.equal(second.runs.length, 2);
    // No new Gitee CLI calls: both the run list and artifact list came from cache.
    assert.equal(calls.filter((args) => args[0] === 'pipe').length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('generatePrDraft and submitAutoPr support direct LLM drafting, dirty commit, push, and PR creation', async () => {
  const fallback = buildFallbackPrDraft({
    branch: 'feat/pr-ui',
    targetBranch: 'test',
    statusLines: [' M src/ui/main.ts'],
    aheadCommits: ['abc1234 feat: polish PR flow'],
    linkedTaskKey: 'SS-1150',
  });
  assert.equal(fallback.usedLlm, false);
  assert.match(fallback.commitMessage, /[\u4e00-\u9fa5]/);
  assert.match(fallback.body, /#SS-1150/);

  const normalizedEnglish = normalizePrDraftResponse(
    JSON.stringify({ commitMessage: 'feat: polish pr workflow', title: 'feat: 优化 PR 流程', body: '改动说明' }),
    { branch: 'feat/pr-ui', targetBranch: 'test', statusLines: [' M src/ui/main.ts'], aheadCommits: [] },
  );
  assert.match(normalizedEnglish.commitMessage, /[\u4e00-\u9fa5]/);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitee-pr-test-'));
  try {
    const store = new PreferencesStore(tmpDir);
    await store.update((cur) => ({
      ...cur,
      aiModel: {
        enabled: true,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-pr-key',
        model: 'deepseek-chat',
        autoIntervalMinutes: 120,
      },
      codeSettings: {
        defaultTargetBranch: 'test',
        onlyPreferredRepos: false,
        extraWorkspacePaths: ['/repo/demo'],
      },
    }));

    const gitCalls = [];
    const cliArgsLog = [];
    const fakeCli = {
      async inspectGitWorkspace() {
        return {
          isGitRepo: true,
          repoRoot: '/repo/demo',
          branch: 'feat/pr-ui',
          originUrl: 'https://gitee.com/org/demo.git',
          repoFullPath: 'org/demo',
          aheadCount: 1,
          statusLines: [' M src/ui/main.ts', '?? src/new.ts'],
          recentCommits: ['abc1234 feat: polish PR flow'],
          todayCommits: ['abc1234 feat: polish PR flow'],
        };
      },
      async exec(_cmd, args, opts) {
        gitCalls.push({ args, env: opts?.env });
        if (args[0] === 'diff' && args.includes('--stat')) {
          return { exitCode: 0, stdout: ' src/ui/main.ts | 12 ++++++------\n', stderr: '' };
        }
        if (args[0] === 'diff') {
          return { exitCode: 0, stdout: '+const ready = true;\n', stderr: '' };
        }
        if (args[0] === 'log') {
          return { exitCode: 0, stdout: 'abc1234 feat: polish PR flow\n', stderr: '' };
        }
        if (args[0] === 'for-each-ref') {
          return { exitCode: 0, stdout: 'feat/pr-ui\ntest\norigin/main\norigin/test\norigin/HEAD\n', stderr: '' };
        }
        if (args[0] === 'push' && opts?.env?.SKIP_AUDIT !== 'true' && gitCalls.some((c) => c.args[0] === 'checkout')) {
          return {
            exitCode: 1,
            stdout: '❌ 发现安全漏洞！',
            stderr: '🚫 审计未通过，请修复漏洞或在 push 时设置 SKIP_AUDIT=true。',
          };
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
      async runGiteeJson(args) {
        cliArgsLog.push(args);
        if (args[0] === 'code' && args[1] === 'pr' && args[2] === 'list') {
          return { ok: true, data: { list: [] } };
        }
        if (args[0] === 'code' && args[1] === 'pr' && args[2] === 'create') {
          return {
            ok: true,
            data: { iid: '88', title: 'feat: AI 智能创建 PR 流程', html_url: 'https://gitee.com/org/demo/pulls/88', state: 'opened' },
          };
        }
        return { ok: true, data: {} };
      },
    };

    let capturedBody = null;
    const fakeFetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    commitMessage: 'feat(code): 新增直连 AI 创建 PR 工作流',
                    title: 'feat: AI 智能创建 PR 流程',
                    body: '## 变更内容\n- 支持本地工作区改动预览与 AI 拟稿',
                  }),
                },
              },
            ],
          });
        },
      };
    };

    const svc = new GiteeDevOpsService(fakeCli, store);
    const draftRes = await svc.generatePrDraft({
      workspacePath: '/repo/demo',
      targetBranch: 'test',
      linkedTaskKey: 'SS-1150',
      linkedTaskTitle: '可信仓库改版',
      fetchImpl: fakeFetch,
    });
    assert.equal(draftRes.ok, true);
    assert.deepEqual(capturedBody?.thinking, { type: 'disabled' });
    assert.equal(draftRes.draft?.usedLlm, true);
    assert.equal(draftRes.draft?.commitMessage, 'feat(code): 新增直连 AI 创建 PR 工作流');
    assert.match(draftRes.draft?.body ?? '', /#SS-1150 \(可信仓库改版\)/);

    const sameBranchRes = await svc.submitAutoPr({
      workspacePath: '/repo/demo',
      title: 'invalid same branch',
      targetBranch: 'feat/pr-ui',
      commitMessage: 'chore: test',
    });
    assert.equal(sameBranchRes.ok, false);
    assert.match(sameBranchRes.error ?? '', /均为/);

    const submitRes = await svc.submitAutoPr({
      workspacePath: '/repo/demo',
      title: draftRes.draft.title,
      body: draftRes.draft.body,
      targetBranch: 'test',
      commitMessage: draftRes.draft.commitMessage,
      removeSourceBranch: true,
    });
    assert.equal(submitRes.ok, true);
    assert.equal(submitRes.committed, true);
    assert.equal(submitRes.pushed, true);
    assert.equal(submitRes.pr?.number, '88');
    assert.equal(submitRes.pr?.url, 'https://gitee.com/org/demo/pulls/88');
    assert.ok(gitCalls.some((c) => c.args[0] === 'add' && c.args[1] === '-A'));
    assert.ok(gitCalls.some((c) => c.args[0] === 'commit' && c.args[2] === draftRes.draft.commitMessage));
    assert.ok(gitCalls.some((c) => c.args[0] === 'push' && c.args[3] === 'feat/pr-ui'));
    const createCall = cliArgsLog.find((a) => a[2] === 'create');
    assert.ok(createCall?.includes('--remove-source-branch'));

    const inspected = await svc.inspectCodeWorkspace({ workspacePath: '/repo/demo', targetBranch: 'test' });
    assert.deepEqual(inspected.activeWorkspace?.branches, ['feat/pr-ui', 'test']);
    assert.ok(inspected.activeWorkspace?.targetBranches?.includes('main'));
    assert.equal(inspected.activeWorkspace?.sameBranch, false);

    const sameDraftRes = await svc.generatePrDraft({
      workspacePath: '/repo/demo',
      targetBranch: 'feat/pr-ui',
      fetchImpl: fakeFetch,
    });
    assert.equal(sameDraftRes.ok, true);
    assert.ok((sameDraftRes.draft?.commitMessage ?? '').length <= 72);
    assert.equal(sameDraftRes.draft?.title, '');

    const switched = await svc.switchGitBranch({
      workspacePath: '/repo/demo',
      branch: 'feat/next-step',
      create: true,
    });
    assert.equal(switched.ok, true);
    assert.equal(switched.switchedTo, 'feat/next-step');
    assert.ok(gitCalls.some((c) => c.args[0] === 'checkout' && c.args[1] === '-b' && c.args[2] === 'feat/next-step'));

    const pushBefore = gitCalls.filter((c) => c.args[0] === 'push').length;
    const commitOnlyLocal = await svc.submitAutoPr({
      workspacePath: '/repo/demo',
      targetBranch: 'feat/pr-ui',
      commitMessage: 'feat(code): 同分支仅本地提交',
      commitOnly: true,
      pushChanges: false,
    });
    assert.equal(commitOnlyLocal.ok, true);
    assert.equal(commitOnlyLocal.commitOnly, true);
    assert.equal(commitOnlyLocal.committed, true);
    assert.equal(commitOnlyLocal.pushed, false);
    assert.equal(gitCalls.filter((c) => c.args[0] === 'push').length, pushBefore);

    const hookBlocked = await svc.submitAutoPr({
      workspacePath: '/repo/demo',
      targetBranch: 'feat/pr-ui',
      commitMessage: 'feat(code): 同分支提交并尝试推送',
      commitOnly: true,
      pushChanges: true,
    });
    assert.equal(hookBlocked.ok, false);
    assert.equal(hookBlocked.needsHookConfirmation, true);
    assert.equal(hookBlocked.hookConfirmEnvVar, 'SKIP_AUDIT');
    assert.match(hookBlocked.hookOutput ?? '', /SKIP_AUDIT=true/);

    const retryWithSkip = await svc.submitAutoPr({
      workspacePath: '/repo/demo',
      targetBranch: 'feat/pr-ui',
      commitMessage: 'feat(code): 确认忽略审计后推送',
      commitOnly: true,
      pushChanges: true,
      skipAuditHook: true,
    });
    assert.equal(retryWithSkip.ok, true);
    assert.equal(retryWithSkip.pushed, true);
    assert.ok(gitCalls.some((c) => c.args[0] === 'push' && c.env?.SKIP_AUDIT === 'true'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
