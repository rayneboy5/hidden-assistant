'use strict';

/**
 * 桌面端离线人脸识别模型管理（按需首次联网下载，之后永久本地离线使用）。
 *
 * 模型来源：@vladmandic/face-api@1.7.15（总计约 4.17 MB，含 TinyFaceDetector + 68 点轻量特征 + 128 维识别网络）。
 * 存储路径：%APPDATA%/deepseek-floatball/face-models/v1.7.15/
 * 协议出口：saint-face://models/<relpath>（只读白名单，绝不暴露其他目录）。
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { protocol, net } = require('electron');

const FACE_SCHEME = 'saint-face';
const MODEL_VER = 'v1.7.15';

const MODEL_FILES = [
  { rel: 'dist/face-api.js', type: 'application/javascript; charset=utf-8', minBytes: 500000, approxBytes: 1334000 },
  { rel: 'model/tiny_face_detector_model-weights_manifest.json', type: 'application/json; charset=utf-8', minBytes: 500, approxBytes: 3300 },
  { rel: 'model/tiny_face_detector_model.bin', type: 'application/octet-stream', minBytes: 100000, approxBytes: 193000 },
  { rel: 'model/face_landmark_68_tiny_model-weights_manifest.json', type: 'application/json; charset=utf-8', minBytes: 500, approxBytes: 4900 },
  { rel: 'model/face_landmark_68_tiny_model.bin', type: 'application/octet-stream', minBytes: 50000, approxBytes: 80000 },
  { rel: 'model/face_recognition_model-weights_manifest.json', type: 'application/json; charset=utf-8', minBytes: 5000, approxBytes: 20000 },
  { rel: 'model/face_recognition_model.bin', type: 'application/octet-stream', minBytes: 3000000, approxBytes: 6440000 },
];

const CDN_BASES = [
  'https://cdn.jsdmirror.com/npm/@vladmandic/face-api@1.7.15',
  'https://jsd.onmicrosoft.cn/npm/@vladmandic/face-api@1.7.15',
  'https://testingcf.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
  'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
  'https://fastly.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
  'https://unpkg.com/@vladmandic/face-api@1.7.15',
];

const FILE_MAP = new Map(MODEL_FILES.map((item) => [item.rel, item]));

function createFaceModels(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir || process.cwd();
  const rootDir = path.join(userDataDir, 'face-models', MODEL_VER);
  let activeDownload = null;

  function filePathOf(rel) {
    return path.join(rootDir, ...String(rel).split('/'));
  }

  function isFileReady(item) {
    try {
      const p = filePathOf(item.rel);
      const st = fs.statSync(p);
      return st.isFile() && st.size >= item.minBytes;
    } catch (_) {
      return false;
    }
  }

  function getStatus() {
    const missing = [];
    let cachedBytes = 0;
    for (const item of MODEL_FILES) {
      if (isFileReady(item)) {
        try {
          cachedBytes += fs.statSync(filePathOf(item.rel)).size;
        } catch (_) {}
      } else {
        missing.push(item.rel);
      }
    }
    return {
      ready: missing.length === 0,
      version: MODEL_VER,
      dir: rootDir,
      totalFiles: MODEL_FILES.length,
      readyFiles: MODEL_FILES.length - missing.length,
      missingFiles: missing,
      cachedBytes,
    };
  }

  async function downloadSingle(item, onChunk) {
    let lastErr = null;
    for (const base of CDN_BASES) {
      const url = `${base}/${item.rel}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 35000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
        let buf;
        if (reader) {
          const chunks = [];
          let got = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(Buffer.from(value));
              got += value.byteLength;
              if (onChunk) onChunk(got);
            }
          }
          buf = Buffer.concat(chunks);
        } else {
          buf = Buffer.from(await res.arrayBuffer());
          if (onChunk) onChunk(buf.length);
        }
        if (buf.length < item.minBytes) {
          throw new Error(`文件不完整（${buf.length} 字节）`);
        }
        if (item.rel.endsWith('.json')) {
          JSON.parse(buf.toString('utf8'));
        }
        const target = filePathOf(item.rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.tmp`;
        fs.writeFileSync(tmp, buf);
        try {
          fs.renameSync(tmp, target);
        } catch (_) {
          fs.writeFileSync(target, buf);
          try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
        }
        return buf.length;
      } catch (err) {
        lastErr = err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`下载 ${item.rel} 失败：${(lastErr && lastErr.message) || '网络异常'}`);
  }

  async function ensureDownloaded(onProgress) {
    const emit = typeof onProgress === 'function' ? onProgress : () => {};
    const cur = getStatus();
    if (cur.ready) {
      emit({ percent: 100, doneFiles: MODEL_FILES.length, totalFiles: MODEL_FILES.length, stage: 'ready' });
      return { ok: true, status: cur };
    }
    if (activeDownload) return activeDownload;

    activeDownload = (async () => {
      try {
        const todo = MODEL_FILES.filter((item) => !isFileReady(item));
        const approxTotal = todo.reduce((sum, item) => sum + item.approxBytes, 0) || 1;
        let finishedBytes = 0;
        let doneCount = MODEL_FILES.length - todo.length;

        for (const item of todo) {
          const baseBytes = finishedBytes;
          emit({
            percent: Math.min(99, Math.round((baseBytes / approxTotal) * 100)),
            doneFiles: doneCount,
            totalFiles: MODEL_FILES.length,
            currentFile: path.basename(item.rel),
            stage: 'downloading',
          });
          const actual = await downloadSingle(item, (got) => {
            const pct = Math.min(99, Math.round(((baseBytes + Math.min(got, item.approxBytes)) / approxTotal) * 100));
            emit({
              percent: pct,
              doneFiles: doneCount,
              totalFiles: MODEL_FILES.length,
              currentFile: path.basename(item.rel),
              stage: 'downloading',
            });
          });
          finishedBytes += Math.max(actual, item.approxBytes);
          doneCount += 1;
        }
        const finalStatus = getStatus();
        emit({ percent: 100, doneFiles: MODEL_FILES.length, totalFiles: MODEL_FILES.length, stage: 'ready' });
        return { ok: finalStatus.ready, status: finalStatus };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '模型下载失败', status: getStatus() };
      } finally {
        activeDownload = null;
      }
    })();

    return activeDownload;
  }

  async function handleRequest(request) {
    try {
      const u = new URL(request.url);
      if (u.host !== 'models') {
        return new Response('Bad Request', { status: 400 });
      }
      const rel = decodeURIComponent(u.pathname || '').replace(/^\/+/, '');
      const meta = FILE_MAP.get(rel);
      if (!meta) {
        return new Response('Not Found', { status: 404 });
      }
      const fullPath = filePathOf(meta.rel);
      if (!fs.existsSync(fullPath)) {
        return new Response('Model Not Downloaded', { status: 404 });
      }
      const resp = await net.fetch(pathToFileURL(fullPath).toString());
      const headers = new Headers(resp.headers);
      headers.set('content-type', meta.type);
      headers.set('access-control-allow-origin', '*');
      headers.set('cache-control', 'public, max-age=31536000, immutable');
      return new Response(resp.body, { status: 200, headers });
    } catch (_) {
      return new Response('Internal Error', { status: 500 });
    }
  }

  function registerProtocol() {
    if (protocol.isProtocolHandled(FACE_SCHEME)) return;
    protocol.handle(FACE_SCHEME, handleRequest);
  }

  return {
    scheme: FACE_SCHEME,
    getStatus,
    ensureDownloaded,
    registerProtocol,
  };
}

module.exports = {
  FACE_SCHEME,
  MODEL_FILES,
  CDN_BASES,
  createFaceModels,
};
