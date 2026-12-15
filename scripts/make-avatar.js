'use strict';

/**
 * 娘化头像图标生成器
 *
 * 为什么不用纯 Node 手写：裁圆 + 高质量降采样需要极好的抗锯齿，
 * 手写双线性插值在 16px 上会出现锯齿。这里借用 Chromium 的 canvas，
 * 它是这台机器上质量最高、且零额外依赖的图像处理器。
 *
 * 用法：electron scripts/make-avatar.js [源图路径]
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'assets');
const TMP_DIR = path.join(ROOT, '_tmp');

/** 圆形遮罩参数（相对 1024 原图）：圆心略偏上，让脸居中，同时切掉右下角瑕疵 */
const CIRCLE = { cx: 512, cy: 498, r: 506 };

/** 需要产出的位图档位 */
const PNG_TARGETS = [
  { name: 'avatar.png', size: 512 },
  { name: 'avatar-128.png', size: 128 },
  { name: 'app.png', size: 256 },
  { name: 'icon@2x.png', size: 64 },
  { name: 'icon.png', size: 32 },
];

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

function pickSource() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const dir = path.join(ROOT, '_src-art');
  if (!fs.existsSync(dir)) throw new Error('_src-art 目录不存在，请先生成原图');
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.(png|jpg|jpeg)$/i.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  if (!files.length) throw new Error('_src-art 里没有图片');
  return path.join(dir, files[0].f);
}

/** ICO 容器：Vista 起允许直接内嵌 PNG，不必写 BMP + and-mask 老格式 */
function encodeICO(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(count, 4);

  let offset = 6 + count * 16;
  const dirs = [];
  for (const e of entries) {
    const d = Buffer.alloc(16);
    d[0] = e.size >= 256 ? 0 : e.size;
    d[1] = e.size >= 256 ? 0 : e.size;
    d.writeUInt16LE(1, 4); // color planes
    d.writeUInt16LE(32, 6); // bits per pixel
    d.writeUInt32LE(e.png.length, 8);
    d.writeUInt32LE(offset, 12);
    dirs.push(d);
    offset += e.png.length;
  }
  return Buffer.concat([header, ...dirs, ...entries.map((e) => e.png)]);
}

const RENDER_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent}</style></head>
<body><script>
window.render = function (src, cx, cy, r, sizes) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const out = {};

      // 第一步：在原始分辨率上做圆形裁剪，保留最大细节
      const base = document.createElement('canvas');
      base.width = img.naturalWidth;
      base.height = img.naturalHeight;
      const bctx = base.getContext('2d');
      bctx.imageSmoothingQuality = 'high';
      bctx.drawImage(img, 0, 0);
      bctx.globalCompositeOperation = 'destination-in';
      bctx.beginPath();
      bctx.arc(cx, cy, r, 0, Math.PI * 2);
      bctx.closePath();
      bctx.fillStyle = '#fff';
      bctx.fill();
      bctx.globalCompositeOperation = 'source-over';

      // 第二步：逐级减半降采样。一次从 1024 缩到 16 会丢采样点，
      // 每级只缩一半能保证每个目标尺寸都从「约两倍」的源取平均。
      for (const size of sizes) {
        let cur = base;
        while (cur.width / 2 >= size && cur.width > size) {
          const half = document.createElement('canvas');
          half.width = Math.max(size, Math.floor(cur.width / 2));
          half.height = Math.max(size, Math.floor(cur.height / 2));
          const hctx = half.getContext('2d');
          hctx.imageSmoothingQuality = 'high';
          hctx.drawImage(cur, 0, 0, half.width, half.height);
          cur = half;
        }
        const dst = document.createElement('canvas');
        dst.width = size;
        dst.height = size;
        const dctx = dst.getContext('2d');
        dctx.imageSmoothingQuality = 'high';
        dctx.drawImage(cur, 0, 0, size, size);
        out[size] = dst.toDataURL('image/png');
      }
      resolve(out);
    };
    img.onerror = () => reject(new Error('图片加载失败: ' + src));
    img.src = src;
  });
};
</script></body></html>`;

async function main() {
  const src = pickSource();
  console.log(`源图: ${path.relative(ROOT, src)}`);

  fs.mkdirSync(TMP_DIR, { recursive: true });
  const htmlPath = path.join(TMP_DIR, 'avatar-render.html');
  fs.writeFileSync(htmlPath, RENDER_HTML, 'utf8');

  const win = new BrowserWindow({
    show: false,
    width: 200,
    height: 200,
    webPreferences: {
      // file:// 页面读本地图片会把 canvas 标记为跨域，导致 toDataURL 抛 SecurityError。
      // 这是纯本地离线工具，关掉同源限制没有暴露面。
      webSecurity: false,
      offscreen: true,
      backgroundThrottling: false,
    },
  });

  await win.loadFile(htmlPath);

  const sizes = [...new Set([...PNG_TARGETS.map((t) => t.size), ...ICO_SIZES])];
  const srcUrl = 'file:///' + src.replace(/\\/g, '/');

  const dataUrls = await win.webContents.executeJavaScript(
    `window.render(${JSON.stringify(srcUrl)}, ${CIRCLE.cx}, ${CIRCLE.cy}, ${CIRCLE.r}, ${JSON.stringify(
      sizes
    )})`
  );

  const buffers = {};
  for (const size of sizes) {
    const url = dataUrls[size];
    if (!url || !url.startsWith('data:image/png;base64,')) {
      throw new Error(`尺寸 ${size} 渲染失败`);
    }
    buffers[size] = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const t of PNG_TARGETS) {
    const buf = buffers[t.size];
    fs.writeFileSync(path.join(OUT_DIR, t.name), buf);
    console.log(`  assets/${t.name}  ${t.size}x${t.size}  ${buf.length} bytes`);
  }

  const icoBuf = encodeICO(ICO_SIZES.map((s) => ({ size: s, png: buffers[s] })));
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), icoBuf);
  console.log(`  assets/icon.ico  ${ICO_SIZES.join('/')}  ${icoBuf.length} bytes`);

  // 渲染层另存一份：球的页面 CSP 是 img-src 'self'，跨目录引用会被拦，
  // 同目录同源最稳，也避免打包后 asar 内相对路径解析踩坑。
  const faceTargets = [
    path.join(ROOT, 'src', 'renderer', 'ball'),
    path.join(ROOT, 'src', 'renderer', 'panel'),
  ];
  for (const dir of faceTargets) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'face.png'), buffers[128]);
    console.log(
      `  ${path.relative(ROOT, path.join(dir, 'face.png'))}  128x128  ${buffers[128].length} bytes`
    );
  }

  win.destroy();
  app.exit(0);
}

app.whenReady().then(() =>
  main().catch((err) => {
    console.error('FAIL:', err.message);
    app.exit(1);
  })
);
