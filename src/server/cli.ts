import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { PreferencesStore } from './store.js';

const execFileAsync = promisify(execFile);

/** Normalizes, strips trailing slashes, and deduplicates local folder paths preserving order. */
export function normalizeFolderPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** Builds a safe extended-regex --author filter matching git user.email and/or user.name. */
export function buildGitAuthorPattern(email?: string, name?: string): string | undefined {
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokens = Array.from(
    new Set([email, name].map((s) => s?.trim()).filter((s): s is string => Boolean(s))),
  );
  if (tokens.length === 0) return undefined;
  return tokens.length === 1 ? escape(tokens[0]) : `(${tokens.map(escape).join('|')})`;
}

/** Resolves an existing initial directory for the native OS folder picker. */
export function resolvePickerDefaultDir(candidate?: string): string {
  if (candidate) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
      const parent = path.dirname(candidate);
      if (parent && fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
        return parent;
      }
    } catch {
      // Fall through to home directory
    }
  }
  return os.homedir();
}

/** Builds a single PowerShell -Command argument with the initial path safely embedded. */
export function buildWindowsFolderPickerArgs(startDir: string): string[] {
  const escapedStartDir = startDir.replace(/'/g, "''");
  const psScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dlg.Description = "选择需要扫描的本地仓库目录"',
    `$dlg.SelectedPath = '${escapedStartDir}'`,
    'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
    '  Write-Output $dlg.SelectedPath',
    '} else {',
    '  exit 2',
    '}',
  ].join('; ');
  return ['-NoProfile', '-STA', '-Command', psScript];
}

const GITEE_CLI_TARGETS: Record<string, { packageName: string; folder: string; file: string }> = {
  'darwin-arm64': {
    packageName: 'dsh-gitee-devops-cli-darwin-arm64',
    folder: 'darwin-arm64',
    file: 'gitee-darwin-arm64',
  },
  'darwin-x64': {
    packageName: 'dsh-gitee-devops-cli-darwin-x64',
    folder: 'darwin-amd64',
    file: 'gitee-darwin-amd64',
  },
  'linux-arm64': {
    packageName: 'dsh-gitee-devops-cli-linux-arm64',
    folder: 'linux-arm64',
    file: 'gitee-linux-arm64',
  },
  'linux-x64': {
    packageName: 'dsh-gitee-devops-cli-linux-x64',
    folder: 'linux-amd64',
    file: 'gitee-linux-amd64',
  },
  'win32-x64': {
    packageName: 'dsh-gitee-devops-cli-win32-x64',
    folder: 'windows-amd64',
    file: 'gitee-windows-amd64.exe',
  },
};

export interface GiteeCliTarget {
  packageName: string;
  folder: string;
  file: string;
}

/** Maps Node's platform/arch pair to the corresponding bundled CLI directory. */
export function resolveGiteeCliTarget(
  platform: string = process.platform,
  arch: string = process.arch,
): GiteeCliTarget | undefined {
  return GITEE_CLI_TARGETS[`${platform}-${arch}`];
}

function findGiteeDevOpsPackageRoot(): string | undefined {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string };
      if (pkg.name === 'dsh-gitee-devops') return dir;
    } catch {
      // Keep walking up until the plugin package root is found.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function resolveOptionalCliPackage(target: GiteeCliTarget): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const packageJsonPath = require.resolve(`${target.packageName}/package.json`);
    const packageDir = path.dirname(packageJsonPath);
    let relativePath = path.join('bin', target.file);
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as { giteeCli?: string };
      if (typeof pkg.giteeCli === 'string' && pkg.giteeCli.trim()) relativePath = pkg.giteeCli.trim();
    } catch {
      // Fall back to the conventional bin/<file> layout.
    }
    const resolved = path.resolve(packageDir, relativePath);
    if (!resolved.startsWith(`${packageDir}${path.sep}`)) return undefined;
    return resolveUsableCliFile(resolved);
  } catch {
    return undefined;
  }
}

function resolveUsableCliFile(candidate: string): string | undefined {
  if (!fs.existsSync(candidate)) return undefined;
  try {
    if (!fs.statSync(candidate).isFile()) return undefined;
    if (process.platform !== 'win32') {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        // npm tarballs normally preserve the executable bit; repair it if a
        // platform has stripped the bit during install.
        fs.chmodSync(candidate, 0o755);
      }
    }
    return candidate;
  } catch {
    return undefined;
  }
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

export interface GitWorkspaceInfo {
  isGitRepo: boolean;
  repoRoot?: string;
  branch?: string;
  originUrl?: string;
  repoFullPath?: string;
  aheadCount?: number;
  statusLines: string[];
  recentCommits: string[];
  todayCommits: string[];
  todayCommitStats?: string;
}

export function resolveGiteeCliPath(): string {
  const fromEnv = process.env.GITEE_CLI_PATH?.trim();
  if (fromEnv) return fromEnv;
  const target = resolveGiteeCliTarget();
  if (target) {
    const packaged = resolveOptionalCliPackage(target);
    if (packaged) return packaged;
    const packageRoot = findGiteeDevOpsPackageRoot();
    if (packageRoot) {
      const bundled = path.join(packageRoot, 'vendor', 'gitee-cli', target.folder, target.file);
      const resolved = resolveUsableCliFile(bundled);
      if (resolved) return resolved;
    }
  }
  return 'gitee';
}

/** Redacts token values from CLI arguments before storing them in the audit drawer. */
export function redactCliArgs(args: string[]): string {
  const redacted: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--token' || arg === '-t' && args[i - 1] === 'login') {
      redacted.push(arg, '***');
      i += 1;
      continue;
    }
    if (arg.startsWith('--token=')) {
      redacted.push('--token=***');
      continue;
    }
    redacted.push(arg);
  }
  return `gitee ${redacted.join(' ')}`;
}

/** Extracts the owner/repo path from SSH or HTTPS Gitee remote URLs. */
export function parseRepoFullPath(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return undefined;

  const sshLike = trimmed.match(/^(?:ssh:\/\/)?[^@]+@[^:/]+(?::\d+)?[:/](.+?)(?:\.git)?$/);
  if (sshLike?.[1]) {
    return sshLike[1].replace(/^\/+/, '');
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.pathname.replace(/^\/+/, '').replace(/\.git$/, '') || undefined;
  } catch {
    return undefined;
  }
}

export function parseJsonLoose(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstObj = trimmed.indexOf('{');
    const firstArr = trimmed.indexOf('[');
    const starts = [firstObj, firstArr].filter((idx) => idx >= 0);
    if (!starts.length) {
      throw new Error(`Expected JSON output from CLI, got: ${trimmed.slice(0, 200)}`);
    }
    const start = Math.min(...starts);
    const lastObj = trimmed.lastIndexOf('}');
    const lastArr = trimmed.lastIndexOf(']');
    const end = Math.max(lastObj, lastArr);
    if (end <= start) {
      throw new Error(`Malformed JSON output from CLI: ${trimmed.slice(0, 200)}`);
    }
    return JSON.parse(trimmed.slice(start, end + 1));
  }
}

export class CliRunner {
  private readonly store: PreferencesStore;
  readonly binPath: string;

  constructor(store: PreferencesStore) {
    this.store = store;
    this.binPath = resolveGiteeCliPath();
  }

  async exec(
    bin: string,
    args: string[],
    options: { cwd?: string; timeoutMs?: number; displayCmd?: string; env?: Record<string, string | undefined> } = {},
  ): Promise<CommandResult> {
    const started = Date.now();
    const displayCmd = options.displayCmd ?? `${bin} ${args.join(' ')}`;
    const timeoutMs = options.timeoutMs ?? 25_000;
    const maxBytes = 8 * 1024 * 1024;
    const env = options.env ? { ...process.env, ...options.env } : process.env;

    return new Promise<CommandResult>((resolve) => {
      const child = spawn(bin, args, {
        cwd: options.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      }, timeoutMs);
      timer.unref();

      const appendChunk = (target: Buffer[], chunk: Buffer) => {
        if (totalBytes >= maxBytes) return;
        const remaining = maxBytes - totalBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        target.push(slice);
        totalBytes += slice.length;
      };

      child.stdout.on('data', (d: Buffer) => appendChunk(outChunks, d));
      child.stderr.on('data', (d: Buffer) => appendChunk(errChunks, d));

      const finish = (exitCode: number, fallbackErr?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const durationMs = Date.now() - started;
        const stdout = Buffer.concat(outChunks).toString('utf8');
        let stderr = Buffer.concat(errChunks).toString('utf8');
        if (timedOut) {
          const timeoutNote = `\nCommand timed out after ${Math.round(timeoutMs / 1000)}s`;
          stderr = `${stderr}${timeoutNote}`.trim();
        } else if (fallbackErr && !stderr.trim()) {
          stderr = fallbackErr;
        }
        this.store.recordTrace({
          command: displayCmd,
          exitCode,
          durationMs,
          summary: (exitCode === 0 ? stdout : stderr || stdout).trim().slice(0, 180) || (exitCode === 0 ? 'ok' : 'failed'),
        });
        resolve({ stdout, stderr, exitCode, durationMs });
      };

      child.on('error', (err) => finish(1, err.message));
      child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
    });
  }

  async runGiteeJson<T = unknown>(
    args: string[],
    options: { cwd?: string; timeoutMs?: number } = {},
  ): Promise<{ ok: boolean; data?: T; error?: string; raw: CommandResult }> {
    const res = await this.exec(this.binPath, args, {
      ...options,
      displayCmd: redactCliArgs(args),
    });
    if (res.exitCode !== 0) {
      const msg = (res.stderr || res.stdout || `gitee exited with ${res.exitCode}`).trim();
      return { ok: false, error: msg, raw: res };
    }
    try {
      const data = parseJsonLoose(res.stdout) as T;
      return { ok: true, data, raw: res };
    } catch (err) {
      return { ok: false, error: (err as Error).message, raw: res };
    }
  }

  async runGiteeText(
    args: string[],
    options: { cwd?: string; timeoutMs?: number } = {},
  ): Promise<{ ok: boolean; output: string; error?: string; raw: CommandResult }> {
    const res = await this.exec(this.binPath, args, {
      ...options,
      displayCmd: redactCliArgs(args),
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        output: res.stdout,
        error: (res.stderr || res.stdout || `gitee exited with ${res.exitCode}`).trim(),
        raw: res,
      };
    }
    return { ok: true, output: res.stdout.trim(), raw: res };
  }

  async inspectGitWorkspace(
    cwd?: string,
    options: { since?: string; onlyAuthor?: boolean; limit?: number } = {},
  ): Promise<GitWorkspaceInfo> {
    const targetCwd = cwd || process.cwd();
    const top = await this.exec('git', ['rev-parse', '--show-toplevel'], {
      cwd: targetCwd,
      displayCmd: 'git rev-parse --show-toplevel',
    });
    if (top.exitCode !== 0) {
      return { isGitRepo: false, statusLines: [], recentCommits: [], todayCommits: [] };
    }

    const repoRoot = top.stdout.trim();
    const since = options.since ?? '00:00:00';
    const limit = options.limit ?? (since === '00:00:00' ? 20 : 60);
    const isRangeMode = since !== '00:00:00';

    let authorArgs: string[] = [];
    if (options.onlyAuthor) {
      const [emailRes, nameRes] = await Promise.all([
        this.exec('git', ['config', 'user.email'], { cwd: repoRoot }),
        this.exec('git', ['config', 'user.name'], { cwd: repoRoot }),
      ]);
      const pattern = buildGitAuthorPattern(
        emailRes.exitCode === 0 ? emailRes.stdout : undefined,
        nameRes.exitCode === 0 ? nameRes.stdout : undefined,
      );
      if (pattern) {
        authorArgs = ['--extended-regexp', '--regexp-ignore-case', `--author=${pattern}`];
      }
    }

    const logFormatArgs = isRangeMode
      ? ['--date=short', '--format=%h %ad %s']
      : ['--oneline'];
    const statFormatArgs = isRangeMode
      ? ['--stat', '--date=short', '--format=%h %ad %s', '-n', '30']
      : ['--stat', '--oneline', '-n', '15'];

    const [branchRes, remoteRes, statusRes, logRes, todayLogRes, todayStatRes, aheadRes] = await Promise.all([
      this.exec('git', ['branch', '--show-current'], { cwd: repoRoot }),
      this.exec('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot }),
      this.exec('git', ['status', '--short'], { cwd: repoRoot }),
      this.exec('git', ['log', '-n', '8', '--oneline'], { cwd: repoRoot }),
      this.exec('git', ['log', `--since=${since}`, ...authorArgs, ...logFormatArgs, '-n', String(limit)], {
        cwd: repoRoot,
      }),
      this.exec('git', ['log', `--since=${since}`, ...authorArgs, ...statFormatArgs], { cwd: repoRoot }),
      this.exec('git', ['rev-list', '--count', '@{u}..HEAD'], { cwd: repoRoot }),
    ]);

    const originUrl = remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : undefined;
    const aheadParsed = aheadRes.exitCode === 0 ? Number(aheadRes.stdout.trim()) : NaN;
    return {
      isGitRepo: true,
      repoRoot,
      branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : undefined,
      originUrl,
      repoFullPath: originUrl ? parseRepoFullPath(originUrl) : undefined,
      aheadCount: Number.isFinite(aheadParsed) ? aheadParsed : undefined,
      statusLines: statusRes.exitCode === 0
        ? statusRes.stdout.split('\n').map((l) => l.trimEnd()).filter(Boolean)
        : [],
      recentCommits: logRes.exitCode === 0
        ? logRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
        : [],
      todayCommits: todayLogRes.exitCode === 0
        ? todayLogRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
        : [],
      todayCommitStats: todayStatRes.exitCode === 0 ? todayStatRes.stdout.trim() || undefined : undefined,
    };
  }

  /** Opens the native OS directory picker (supports Cmd multi-select on macOS). */
  async pickLocalFolders(defaultLocation?: string): Promise<{ canceled: boolean; paths: string[] }> {
    const startDir = resolvePickerDefaultDir(defaultLocation);

    if (process.platform === 'darwin') {
      const script = [
        'on run argv',
        '  set startDir to POSIX file (item 1 of argv)',
        '  activate',
        '  set chosenFolders to choose folder with prompt "选择需要扫描的本地仓库目录（可按 ⌘ 多选）" default location startDir with multiple selections allowed',
        '  if class of chosenFolders is not list then',
        '    set chosenFolders to {chosenFolders}',
        '  end if',
        '  set out to {}',
        '  repeat with f in chosenFolders',
        '    set end of out to POSIX path of f',
        '  end repeat',
        '  set AppleScript\'s text item delimiters to linefeed',
        '  return out as text',
        'end run',
      ].join('\n');

      try {
        const { stdout } = await execFileAsync('osascript', ['-e', script, startDir], {
          timeout: 180_000,
          maxBuffer: 1024 * 1024,
        });
        const paths = normalizeFolderPaths(stdout.split(/\r?\n/));
        return { canceled: paths.length === 0, paths };
      } catch (err) {
        const e = err as { code?: number | string; stderr?: string; message?: string };
        const msg = `${e.stderr ?? ''} ${e.message ?? ''}`;
        if (msg.includes('-128') || /user canceled/i.test(msg)) {
          return { canceled: true, paths: [] };
        }
        throw new Error(`无法打开系统文件夹选择器：${msg.trim() || 'osascript failed'}`);
      }
    }

    if (process.platform === 'win32') {
      try {
        const { stdout } = await execFileAsync(
          'powershell',
          buildWindowsFolderPickerArgs(startDir),
          { timeout: 180_000, maxBuffer: 1024 * 1024 },
        );
        const paths = normalizeFolderPaths(stdout.split(/\r?\n/));
        return { canceled: paths.length === 0, paths };
      } catch (err) {
        const e = err as { code?: number | string; message?: string };
        if (e.code === 2) {
          return { canceled: true, paths: [] };
        }
        throw new Error(`无法打开系统文件夹选择器：${e.message ?? 'powershell failed'}`);
      }
    }

    throw new Error('当前操作系统暂不支持调用原生文件夹选择器，请点击「手动编辑」输入目录路径。');
  }

  hasConversationService(): boolean {
    return Boolean(process.env.ANTIGRAVITY_LS_ADDRESS?.trim() && process.env.ANTIGRAVITY_CSRF_TOKEN?.trim());
  }

  /** Deletes (or archives on fallback) a temporary background conversation created by silent AI matching. */
  async cleanupTemporaryConversation(
    conversationId: string,
  ): Promise<{ ok: boolean; action: 'deleted' | 'archived' | 'skipped'; error?: string }> {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    const trimmedId = conversationId.trim();
    if (!lsAddr || !csrfToken || !trimmedId) {
      return { ok: false, action: 'skipped', error: 'ConversationService env unavailable' };
    }

    const baseUrl = /^https?:\/\//i.test(lsAddr) ? lsAddr : `http://${lsAddr}`;
    const headers = {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    };

    try {
      // Wait briefly if background agent turn is still wrapping up its final reply
      for (let i = 0; i < 6; i += 1) {
        const checkRes = await fetch(`${baseUrl}/product.v1.ConversationService/GetConversation`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ conversationId: trimmedId }),
        }).catch(() => null);
        if (!checkRes?.ok) break;
        const info = (await checkRes.json().catch(() => ({}))) as { state?: { runState?: string } };
        if (info.state?.runState !== 'RUN_STATE_RUNNING') break;
        await new Promise((r) => setTimeout(r, 500));
      }

      const delRes = await fetch(`${baseUrl}/product.v1.ConversationService/DeleteConversation`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversationId: trimmedId }),
      });
      if (delRes.ok) {
        return { ok: true, action: 'deleted' };
      }

      const archRes = await fetch(`${baseUrl}/product.v1.ConversationService/UpdateConversation`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversationId: trimmedId, annotations: { archived: true } }),
      });
      if (archRes.ok) {
        return { ok: true, action: 'archived' };
      }
      return { ok: false, action: 'skipped', error: `Delete returned HTTP ${delRes.status}` };
    } catch (err) {
      return { ok: false, action: 'skipped', error: (err as Error).message };
    }
  }
}
