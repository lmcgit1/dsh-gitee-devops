#!/usr/bin/env node
import { chmod, copyFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot =
  process.argv[2]?.trim() ||
  process.env.GITEE_CLI_BUILD_DIR?.trim();
const targetRoot = path.join(packageRoot, 'vendor', 'gitee-cli');

const targets = [
  { folder: 'darwin-amd64', file: 'gitee-darwin-amd64' },
  { folder: 'darwin-arm64', file: 'gitee-darwin-arm64' },
  { folder: 'linux-amd64', file: 'gitee-linux-amd64' },
  { folder: 'linux-arm64', file: 'gitee-linux-arm64' },
  { folder: 'windows-amd64', file: 'gitee-windows-amd64.exe' },
];

if (!sourceRoot) {
  console.error('Usage: pnpm sync:gitee-cli /path/to/build-1.0.4 (or set GITEE_CLI_BUILD_DIR)');
  process.exit(1);
}

try {
  await rm(targetRoot, { recursive: true, force: true });
  for (const target of targets) {
    const source = path.join(sourceRoot, target.folder, target.file);
    const info = await stat(source);
    if (!info.isFile()) throw new Error(`not a file: ${source}`);
    const destinationDir = path.join(targetRoot, target.folder);
    const destination = path.join(destinationDir, target.file);
    await mkdir(destinationDir, { recursive: true });
    await copyFile(source, destination);
    if (process.platform !== 'win32') await chmod(destination, 0o755);
    console.log(`synced ${target.folder}/${target.file} (${info.size} bytes)`);
  }
  console.log(`Bundled gitee CLI copied from ${sourceRoot} to ${targetRoot}`);
} catch (err) {
  console.error(`Failed to sync gitee CLI: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
