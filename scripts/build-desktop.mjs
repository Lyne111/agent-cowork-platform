import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { build as esbuild } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const assetsDir = join(root, 'apps', 'desktop', 'assets');
const desktopDistDir = join(root, 'apps', 'desktop', 'dist');

// CRC32 查找表（用于生成标准 PNG 校验块）
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function encodePngRgba(size, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeBmpDib(size, rgba) {
  // BITMAPINFOHEADER (40 bytes) + bottom-up BGRA pixels + 1bpp AND mask
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(size, 4); // biWidth
  header.writeInt32LE(size * 2, 8); // biHeight (color + AND mask)
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // BI_RGB
  header.writeUInt32LE(size * size * 4, 20); // biSizeImage

  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const srcRow = size - 1 - y;
    for (let x = 0; x < size; x += 1) {
      const srcIdx = (srcRow * size + x) * 4;
      const dstIdx = (y * size + x) * 4;
      pixels[dstIdx] = rgba[srcIdx + 2]; // B
      pixels[dstIdx + 1] = rgba[srcIdx + 1]; // G
      pixels[dstIdx + 2] = rgba[srcIdx]; // R
      pixels[dstIdx + 3] = rgba[srcIdx + 3]; // A
    }
  }

  const maskStride = Math.ceil(size / 32) * 4;
  const andMask = Buffer.alloc(maskStride * size, 0);
  return Buffer.concat([header, pixels, andMask]);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}

function sampleIconPixel(nx, ny) {
  // nx, ny 归一化到 [-1, 1]
  // 圆角矩形底板
  const half = 0.88;
  const radius = 0.24;
  const qx = Math.abs(nx) - (half - radius);
  const qy = Math.abs(ny) - (half - radius);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
  if (outside > 0) {
    return [0, 0, 0, 0];
  }

  // 深蓝灰渐变背景 + 微弱高光边框
  const gradT = Math.max(0, Math.min(1, (nx + ny + 1.8) / 3.6));
  let r = 15 + gradT * 18;
  let g = 23 + gradT * 26;
  let b = 42 + gradT * 46;
  const a = 255;

  if (outside > -0.045) {
    r = r * 0.65 + 56 * 0.35;
    g = g * 0.65 + 189 * 0.35;
    b = b * 0.65 + 248 * 0.35;
  }

  // 三个协作节点构成的三角形连线（代表多智能体协作工作台）
  const top = [0, -0.44];
  const left = [-0.42, 0.34];
  const right = [0.42, 0.34];
  const lineDist = Math.min(
    distToSegment(nx, ny, top[0], top[1], left[0], left[1]),
    distToSegment(nx, ny, top[0], top[1], right[0], right[1]),
    distToSegment(nx, ny, left[0], left[1], right[0], right[1]),
  );

  if (lineDist < 0.065) {
    const t = Math.max(0, Math.min(1, (nx + 0.5) / 1.0));
    r = 56 + t * (99 - 56);
    g = 189 + t * (102 - 189);
    b = 248 + t * (241 - 248);
  }

  // 节点圆点
  const nodes = [
    { x: top[0], y: top[1], color: [56, 189, 248] },
    { x: left[0], y: left[1], color: [129, 140, 248] },
    { x: right[0], y: right[1], color: [52, 211, 153] },
  ];

  for (const node of nodes) {
    const d = Math.hypot(nx - node.x, ny - node.y);
    if (d < 0.16) {
      if (d < 0.095) {
        [r, g, b] = node.color;
      } else {
        r = 15;
        g = 23;
        b = 42;
      }
    }
  }

  return [Math.round(r), Math.round(g), Math.round(b), a];
}

function renderIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const sub = size >= 128 ? 2 : 4;
  const subCount = sub * sub;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let sy = 0; sy < sub; sy += 1) {
        for (let sx = 0; sx < sub; sx += 1) {
          const px = x + (sx + 0.5) / sub;
          const py = y + (sy + 0.5) / sub;
          const nx = (px / size) * 2 - 1;
          const ny = (py / size) * 2 - 1;
          const [r, g, b, a] = sampleIconPixel(nx, ny);
          sr += r * a;
          sg += g * a;
          sb += b * a;
          sa += a;
        }
      }
      const idx = (y * size + x) * 4;
      const alpha = sa / subCount;
      if (alpha > 0) {
        rgba[idx] = Math.round(sr / sa);
        rgba[idx + 1] = Math.round(sg / sa);
        rgba[idx + 2] = Math.round(sb / sa);
        rgba[idx + 3] = Math.round(alpha);
      }
    }
  }
  return rgba;
}

function generateIcons() {
  mkdirSync(assetsDir, { recursive: true });
  const sizes = [16, 32, 48, 64, 128, 256];
  const entries = [];

  for (const size of sizes) {
    const rgba = renderIconRgba(size);
    if (size === 256) {
      const png256 = encodePngRgba(256, rgba);
      writeFileSync(join(assetsDir, 'icon.png'), png256);
      entries.push({ size, payload: png256 });
    } else {
      entries.push({ size, payload: encodeBmpDib(size, rgba) });
    }
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const entry of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = entry.size === 256 ? 0 : entry.size;
    dir[1] = entry.size === 256 ? 0 : entry.size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(entry.payload.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += entry.payload.length;
  }

  const icoBuffer = Buffer.concat([header, ...dirEntries, ...entries.map(item => item.payload)]);
  writeFileSync(join(assetsDir, 'icon.ico'), icoBuffer);
}

function runNodeScript(relativeScript, args) {
  const scriptPath = join(root, relativeScript);
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

async function main() {
  generateIcons();

  // 先执行 TypeScript 类型检查与前端构建
  runNodeScript('node_modules/typescript/bin/tsc', ['--noEmit']);
  runNodeScript('node_modules/vite/bin/vite.js', ['build', '--config', 'apps/web/vite.config.ts']);

  rmSync(desktopDistDir, { recursive: true, force: true });
  mkdirSync(desktopDistDir, { recursive: true });

  await Promise.all([
    esbuild({
      entryPoints: [join(root, 'apps', 'desktop', 'src', 'main.ts')],
      outfile: join(desktopDistDir, 'main.mjs'),
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'esm',
      external: ['electron', 'fastify', '@fastify/static'],
      logLevel: 'info',
    }),
    esbuild({
      entryPoints: [join(root, 'apps', 'desktop', 'src', 'preload.ts')],
      outfile: join(desktopDistDir, 'preload.cjs'),
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'cjs',
      external: ['electron'],
      logLevel: 'info',
    }),
  ]);

  console.log('Desktop build completed: apps/desktop/dist/main.mjs & preload.cjs');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
