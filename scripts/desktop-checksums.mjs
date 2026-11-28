/** 校验 Windows Electron 发布产物并生成标准 sha256sum 格式的 release/SHA256SUMS.txt。 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const version = String(pkg.version || '').trim();
if (!version) {
  throw new Error('package.json 缺少有效的 version 字段。');
}

const releaseDir = resolve(root, 'release');
const artifactNames = [
  `Agent-Cowork-Platform-${version}-win-x64-Setup.exe`,
  `Agent-Cowork-Platform-${version}-win-x64-Portable.zip`,
];

const lines = [];
for (const name of artifactNames) {
  const filePath = resolve(releaseDir, name);
  if (!existsSync(filePath)) {
    throw new Error(`缺少发布产物：release/${name}`);
  }
  const size = statSync(filePath).size;
  const digest = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  lines.push(`${digest}  ${name}`);
  console.log(`${name} (${size} bytes) SHA256: ${digest}`);
}

const sumsPath = resolve(releaseDir, 'SHA256SUMS.txt');
writeFileSync(sumsPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`已生成校验文件：${sumsPath}`);
