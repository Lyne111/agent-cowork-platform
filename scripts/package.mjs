/** 构建零依赖的源码与前端交付 ZIP 包；严禁打包凭据或本地运行数据。 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, posix, relative, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const version = String(pkg.version || '').trim();
if (!version) {
  throw new Error('package.json 缺少有效的 version 字段。');
}

const distIndex = resolve(root, 'apps/web/dist/index.html');
if (!existsSync(distIndex)) {
  console.error('请先运行 npm run build（或 npm.cmd run build）构建前端后再执行打包。');
  process.exit(1);
}

const includeRoots = ['apps', 'packages', 'scripts', 'docs', 'tests', '.github'];
const includeFiles = [
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  '.gitignore',
  '.gitattributes',
  '.node-version',
  'start.ps1',
  'install.cmd',
];
const excludedDirs = new Set(['node_modules', '.git', '.local-data', '__pycache__', 'coverage', 'artifacts', 'release']);
const excludedRelDirs = new Set(['apps/desktop/dist']);

function toPosixRelative(absPath) {
  return relative(root, absPath).split('\\').join('/');
}

function isExcludedFile(name) {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('.env')
    || lower.endsWith('.log')
    || lower.endsWith('.sqlite')
    || lower.endsWith('.sqlite-wal')
    || lower.endsWith('.sqlite-shm')
    || lower.endsWith('.db')
    || lower.endsWith('.exe')
    || lower.endsWith('.asar')
    || lower.endsWith('.blockmap')
  );
}

function walkFiles(dir, collector) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = resolve(dir, entry.name);
    const rel = toPosixRelative(full);
    if (entry.isDirectory()) {
      if (excludedDirs.has(entry.name) || excludedRelDirs.has(rel)) continue;
      walkFiles(full, collector);
    } else if (entry.isFile() && !isExcludedFile(entry.name)) {
      collector.push(full);
    }
  }
}

const collected = new Set();
for (const file of includeFiles) {
  const full = resolve(root, file);
  if (!existsSync(full)) continue;
  const st = lstatSync(full);
  if (st.isFile() && !st.isSymbolicLink() && !isExcludedFile(file)) {
    collected.add(full);
  }
}
for (const dirName of includeRoots) {
  const dirPath = resolve(root, dirName);
  if (!existsSync(dirPath)) continue;
  const st = lstatSync(dirPath);
  if (st.isDirectory() && !st.isSymbolicLink()) {
    const list = [];
    walkFiles(dirPath, list);
    for (const item of list) collected.add(item);
  }
}

const sortedFiles = Array.from(collected)
  .map(abs => ({ abs, rel: toPosixRelative(abs) }))
  .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = makeCrcTable();
function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const year = Math.max(1980, date.getUTCFullYear());
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function buildZip(entries, timestamp) {
  const { dosTime, dosDate } = toDosDateTime(timestamp);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const compressed = deflateRawSync(data);
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const flags = 0x0800; // UTF-8 文件名标记

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, payload);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

function readGitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  } catch {
    return 'unknown';
  }
}

const now = new Date();
const manifestFiles = [];
const zipEntries = [];

for (const item of sortedFiles) {
  let body = readFileSync(item.abs);
  const ext = posix.extname(item.rel).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') {
    body = Buffer.from(body.toString('utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
  }
  const sha256 = createHash('sha256').update(body).digest('hex');
  manifestFiles.push({ path: item.rel, sha256, size: body.length });
  zipEntries.push({ name: item.rel, data: body });
}

const manifest = {
  version,
  commit: readGitCommit(),
  builtAt: now.toISOString(),
  nodeEngine: pkg.engines?.node ?? 'unknown',
  fileCount: manifestFiles.length,
  files: manifestFiles,
};

zipEntries.push({
  name: 'DELIVERY-MANIFEST.json',
  data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
});

const artifactsDir = resolve(root, 'artifacts');
mkdirSync(artifactsDir, { recursive: true });
const archiveName = `agent-cowork-platform-v${version}.zip`;
const targetPath = resolve(artifactsDir, archiveName);
const zipBuffer = buildZip(zipEntries, now);
writeFileSync(targetPath, zipBuffer);

const digest = createHash('sha256').update(zipBuffer).digest('hex');
const shaPath = resolve(dirname(targetPath), `${archiveName}.sha256`);
writeFileSync(shaPath, `${digest}  ${archiveName}\n`, 'utf8');

console.log(`${targetPath}`);
console.log(`${manifestFiles.length} files (+ DELIVERY-MANIFEST.json)`);
console.log(`SHA256 ${digest}`);
