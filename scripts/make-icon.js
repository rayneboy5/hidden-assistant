'use strict';

/**
 * T4：纯 Node 生成托盘 / 应用图标，不依赖任何图形库或外部素材。
 *
 * PNG 结构：签名 + IHDR + IDAT(zlib 扫描线) + IEND
 * 抗锯齿：4× 超采样后做面积平均。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ---------- PNG 编码 ---------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter type None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- 绘制 ---------- */

const SS = 4; // 超采样倍数

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** 在超采样画布上判断某点是否落在球内，返回 RGBA */
function samplePixel(px, py, size) {
  const c = size / 2;
  const radius = size * 0.47;
  const dx = px - c;
  const dy = py - c;
  const dist = Math.sqrt(dx * dx + dy * dy);

  // 圆外：全透明
  if (dist > radius) return [0, 0, 0, 0];

  // 斜向渐变：左上 #6E8BFF → 右下 #3B4FD8
  const t = Math.min(1, Math.max(0, (dx + dy) / (radius * 2) + 0.5));
  let r = lerp(0x6e, 0x3b, t);
  let g = lerp(0x8b, 0x4f, t);
  let b = lerp(0xff, 0xd8, t);

  // 左上高光
  const hx = dx + radius * 0.34;
  const hy = dy + radius * 0.36;
  const hl = Math.sqrt(hx * hx + hy * hy);
  if (hl < radius * 0.62) {
    const k = (1 - hl / (radius * 0.62)) * 0.22;
    r = lerp(r, 255, k);
    g = lerp(g, 255, k);
    b = lerp(b, 255, k);
  }

  // 中心对话气泡（白色圆角方块 + 小尾巴）
  const bubbleW = size * 0.42;
  const bubbleH = size * 0.32;
  const bx0 = c - bubbleW / 2;
  const by0 = c - bubbleH / 2 - size * 0.03;
  const inBubbleX = px > bx0 && px < bx0 + bubbleW;
  const inBubbleY = py > by0 && py < by0 + bubbleH;
  if (inBubbleX && inBubbleY) {
    return [255, 255, 255, 235];
  }
  // 尾巴：一个小三角
  if (py > by0 + bubbleH && py < by0 + bubbleH + size * 0.1) {
    const progress = (py - (by0 + bubbleH)) / (size * 0.1);
    const left = c - bubbleW * 0.18 + progress * bubbleW * 0.22;
    const right = left + bubbleW * 0.22 * (1 - progress);
    if (px > left && px < right) return [255, 255, 255, 235];
  }

  return [r, g, b, 255];
}

function render(size) {
  const big = size * SS;
  const rgba = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const p = samplePixel(x * SS + sx + 0.5, y * SS + sy + 0.5, big);
          r += p[0] * p[3];
          g += p[1] * p[3];
          b += p[2] * p[3];
          a += p[3];
        }
      }

      const count = SS * SS;
      const alpha = a / count;
      const idx = (y * size + x) * 4;
      if (alpha > 0) {
        rgba[idx] = Math.round(r / a);
        rgba[idx + 1] = Math.round(g / a);
        rgba[idx + 2] = Math.round(b / a);
      }
      rgba[idx + 3] = Math.round(alpha);
    }
  }

  return encodePNG(size, size, rgba);
}

/* ---------- 输出 ---------- */

const outDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });

const targets = [
  { name: 'icon.png', size: 32 },
  { name: 'icon@2x.png', size: 64 },
  { name: 'app.png', size: 256 },
];

for (const t of targets) {
  const buf = render(t.size);
  fs.writeFileSync(path.join(outDir, t.name), buf);
  console.log(`generated assets/${t.name}  ${t.size}x${t.size}  ${buf.length} bytes`);
}

/**
 * 生成 .ico（electron-builder 打包 Windows 时要求）。
 * ICO 支持直接内嵌 PNG 数据（Vista 起），所以复用上面同一套渲染结果，
 * 不需要 BMP 那一套 and-mask 老格式。
 */
function encodeICO(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(count, 4);

  let offset = 6 + count * 16;
  const dirEntries = [];

  for (const entry of entries) {
    const d = Buffer.alloc(16);
    d[0] = entry.size >= 256 ? 0 : entry.size; // 256 记为 0
    d[1] = entry.size >= 256 ? 0 : entry.size;
    d[2] = 0; // 调色板数
    d[3] = 0; // reserved
    d.writeUInt16LE(1, 4); // color planes
    d.writeUInt16LE(32, 6); // bits per pixel
    d.writeUInt32LE(entry.png.length, 8);
    d.writeUInt32LE(offset, 12);
    dirEntries.push(d);
    offset += entry.png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const icoSizes = [16, 32, 48, 64, 128, 256];
const icoEntries = icoSizes.map((size) => ({ size, png: render(size) }));
const icoBuf = encodeICO(icoEntries);
fs.writeFileSync(path.join(outDir, 'icon.ico'), icoBuf);
console.log(
  `generated assets/icon.ico  ${icoSizes.join('/')}  ${icoBuf.length} bytes`
);
