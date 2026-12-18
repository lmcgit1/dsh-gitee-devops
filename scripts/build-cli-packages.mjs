#!/usr/bin/env node
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainPackage = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
const version = mainPackage.version;
const vendorRoot = path.join(packageRoot, 'vendor', 'gitee-cli');
const outputRoot = path.join(packageRoot, 'dist', 'cli-packages');

const targets = [
  { packageName: 'dsh-gitee-devops-cli-darwin-arm64', folder: 'darwin-arm64', file: 'gitee-darwin-arm64', os: 'darwin', cpu: 'arm64', label: 'macOS arm64' },
  { packageName: 'dsh-gitee-devops-cli-darwin-x64', folder: 'darwin-amd64', file: 'gitee-darwin-amd64', os: 'darwin', cpu: 'x64', label: 'macOS x64' },
  { packageName: 'dsh-gitee-devops-cli-linux-arm64', folder: 'linux-arm64', file: 'gitee-linux-arm64', os: 'linux', cpu: 'arm64', label: 'Linux arm64' },
  { packageName: 'dsh-gitee-devops-cli-linux-x64', folder: 'linux-amd64', file: 'gitee-linux-amd64', os: 'linux', cpu: 'x64', label: 'Linux x64' },
  { packageName: 'dsh-gitee-devops-cli-win32-x64', folder: 'windows-amd64', file: 'gitee-windows-amd64.exe', os: 'win32', cpu: 'x64', label: 'Windows x64' },
];

await rm(outputRoot, { recursive: true, force: true });

for (const target of targets) {
  const optionalVersion = mainPackage.optionalDependencies?.[target.packageName];
  if (optionalVersion !== version) {
    throw new Error(
      `${target.packageName} must be pinned to ${version} in optionalDependencies (found ${optionalVersion ?? 'nothing'})`,
    );
  }

  const source = path.join(vendorRoot, target.folder, target.file);
  const packageDir = path.join(outputRoot, target.packageName);
  const binDir = path.join(packageDir, 'bin');
  const destination = path.join(binDir, target.file);
  await mkdir(binDir, { recursive: true });
  await copyFile(source, destination);
  if (process.platform !== 'win32') await chmod(destination, 0o755);
  await copyFile(path.join(packageRoot, 'LICENSE'), path.join(packageDir, 'LICENSE'));

  const packageJson = {
    name: target.packageName,
    version,
    description: `Platform-specific gitee CLI dependency for dsh-gitee-devops (${target.label})`,
    license: 'MIT',
    os: [target.os],
    cpu: [target.cpu],
    files: ['bin', 'LICENSE', 'README.md'],
    giteeCli: `bin/${target.file}`,
  };
  await writeFile(path.join(packageDir, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);
  await writeFile(
    path.join(packageDir, 'README.md'),
    [
      `# ${target.packageName}`,
      '',
      `Bundled \`gitee\` CLI for [\`dsh-gitee-devops\`](https://www.npmjs.com/package/dsh-gitee-devops) on ${target.label}.`,
      '',
      'This package is installed automatically as an optional dependency on the matching platform.',
      '',
      `The binary is \`${target.file}\` under \`bin/\`.`,
      '',
    ].join('\n'),
  );
  console.log(`built ${target.packageName}@${version} (${target.label})`);
}

console.log(`\nCLI platform packages written to ${outputRoot}`);
console.log('Publish these platform packages before publishing the main dsh-gitee-devops package.');
