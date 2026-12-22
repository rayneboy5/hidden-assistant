'use strict';

/**
 * 手机端离线人脸识别引擎（IndexedDB 永久缓存 + 128 维本地比对）。
 *
 * 特点：
 *   - 安装包不内置模型（不增大 APK 体积）；首次启用人脸识别时从多镜像 CDN 下载约 4.17 MB 并永久写入 IndexedDB。
 *   - 之后完全离线运行，不联网、不上传任何照片。
 *   - 通过 monkeyPatch fetch 直接从 IndexedDB 读取模型分片，覆盖更新 APK 亦保留缓存。
 */
(function initMobileFaceAuth(global) {
  const DB_NAME = 'ha_face_models_v1';
  const STORE_NAME = 'files';
  const VIRTUAL_HOST = 'https://ha-local-face-models';
  const FACE_METRIC_V2 = 'raw-v2';
  const FACE_LEVELS = {
    strict: { rawMaxDist: 0.38, minCosine: 0.948, legacyUnitMaxDist: 0.28, legacyMinCosine: 0.960 },
    standard: { rawMaxDist: 0.43, minCosine: 0.932, legacyUnitMaxDist: 0.32, legacyMinCosine: 0.948 },
  };
  const MATCH_THRESHOLD = FACE_LEVELS.strict.rawMaxDist;

  const MODEL_FILES = [
    { rel: 'dist/face-api.js', type: 'application/javascript', minBytes: 500000, approxBytes: 1334000 },
    { rel: 'model/tiny_face_detector_model-weights_manifest.json', type: 'application/json', minBytes: 500, approxBytes: 3300 },
    { rel: 'model/tiny_face_detector_model.bin', type: 'application/octet-stream', minBytes: 100000, approxBytes: 193000 },
    { rel: 'model/face_landmark_68_model-weights_manifest.json', type: 'application/json', minBytes: 500, approxBytes: 8000 },
    { rel: 'model/face_landmark_68_model.bin', type: 'application/octet-stream', minBytes: 200000, approxBytes: 356000 },
    { rel: 'model/face_recognition_model-weights_manifest.json', type: 'application/json', minBytes: 5000, approxBytes: 20000 },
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
  const memCache = new Map();
  let fetchPatched = false;
  let origGlobalFetch = null;
  let probeCanvas = null;
  let frameCanvas = null;
  let activeBackend = '';

  let dbPromise = null;
  let scriptPromise = null;
  let modelsPromise = null;
  let downloadPromise = null;
  let activeStream = null;
  let activeVideo = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('当前环境不支持 IndexedDB 离线存储'));
        return;
      }
      const req = global.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error('打开模型缓存库失败'));
      };
    });
    return dbPromise;
  }

  async function idbGet(key) {
    if (memCache.has(key)) return memCache.get(key);
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const val = req.result || null;
        if (val) memCache.set(key, val);
        resolve(val);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPut(key, arrayBuffer) {
    memCache.set(key, arrayBuffer);
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(arrayBuffer, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getModelsStatus() {
    let readyFiles = 0;
    const missing = [];
    for (const item of MODEL_FILES) {
      try {
        const buf = await idbGet(item.rel);
        if (buf && buf.byteLength >= item.minBytes) {
          readyFiles += 1;
        } else {
          missing.push(item.rel);
        }
      } catch (_) {
        missing.push(item.rel);
      }
    }
    return {
      ready: missing.length === 0,
      readyFiles,
      totalFiles: MODEL_FILES.length,
      missing,
    };
  }

  async function downloadOne(item, onChunk) {
    let lastErr = null;
    for (const base of CDN_BASES) {
      const url = `${base}/${item.rel}`;
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 35000) : null;
      try {
        const res = await fetch(url, { signal: ctrl ? ctrl.signal : undefined });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        let buf;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks = [];
          let got = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              got += value.byteLength;
              if (onChunk) onChunk(got);
            }
          }
          const merged = new Uint8Array(got);
          let offset = 0;
          for (const c of chunks) {
            merged.set(c, offset);
            offset += c.byteLength;
          }
          buf = merged.buffer;
        } else {
          buf = await res.arrayBuffer();
          if (onChunk) onChunk(buf.byteLength);
        }
        if (buf.byteLength < item.minBytes) {
          throw new Error(`文件不完整（${buf.byteLength} 字节）`);
        }
        if (item.rel.endsWith('.json')) {
          JSON.parse(new TextDecoder().decode(buf));
        }
        await idbPut(item.rel, buf);
        return buf.byteLength;
      } catch (err) {
        lastErr = err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw new Error(`下载 ${item.rel} 失败：${(lastErr && lastErr.message) || '网络不可用'}`);
  }

  async function ensureModelsDownloaded(onProgress) {
    const emit = typeof onProgress === 'function' ? onProgress : () => {};
    const cur = await getModelsStatus();
    if (cur.ready) {
      emit({ percent: 100, currentFile: '', stage: 'ready' });
      return cur;
    }
    if (downloadPromise) return downloadPromise;

    downloadPromise = (async () => {
      try {
        const todo = MODEL_FILES.filter((item) => cur.missing.includes(item.rel));
        const approxTotal = todo.reduce((sum, item) => sum + item.approxBytes, 0) || 1;
        let finished = 0;
        for (const item of todo) {
          const baseBytes = finished;
          const shortName = item.rel.split('/').pop();
          emit({
            percent: Math.min(99, Math.round((baseBytes / approxTotal) * 100)),
            currentFile: shortName,
            stage: 'downloading',
          });
          const actual = await downloadOne(item, (got) => {
            const pct = Math.min(99, Math.round(((baseBytes + Math.min(got, item.approxBytes)) / approxTotal) * 100));
            emit({ percent: pct, currentFile: shortName, stage: 'downloading' });
          });
          finished += Math.max(actual, item.approxBytes);
        }
        const finalSt = await getModelsStatus();
        if (!finalSt.ready) throw new Error('模型缓存校验未通过');
        emit({ percent: 100, currentFile: '', stage: 'ready' });
        return finalSt;
      } finally {
        downloadPromise = null;
      }
    })();

    return downloadPromise;
  }

  async function loadFaceApiScript() {
    if (global.faceapi && global.faceapi.nets) return global.faceapi;
    if (scriptPromise) return scriptPromise;
    scriptPromise = (async () => {
      const buf = await idbGet('dist/face-api.js');
      if (!buf) {
        scriptPromise = null;
        throw new Error('离线人脸库尚未下载');
      }
      const blob = new Blob([buf], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = blobUrl;
          s.async = true;
          s.onload = () => resolve();
          s.onerror = () => reject(new Error('加载人脸识别引擎失败'));
          document.head.appendChild(s);
        });
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      if (!global.faceapi || !global.faceapi.nets) {
        scriptPromise = null;
        throw new Error('人脸识别引擎初始化失败');
      }
      return global.faceapi;
    })();
    return scriptPromise;
  }

  async function handleVirtualModelFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.startsWith(`${VIRTUAL_HOST}/`)) {
      const rel = url.slice(VIRTUAL_HOST.length + 1).split('?')[0];
      const meta = FILE_MAP.get(rel);
      const buf = meta ? await idbGet(meta.rel) : null;
      if (!buf) return new Response('Not Found', { status: 404 });
      return new Response(buf.slice(0), {
        status: 200,
        headers: { 'Content-Type': meta.type },
      });
    }
    return origGlobalFetch(input, init);
  }

  function installVirtualFetchHook() {
    if (fetchPatched) return;
    origGlobalFetch = global.fetch.bind(global);
    global.fetch = handleVirtualModelFetch;
    fetchPatched = true;
  }

  async function verifyBackendSanity(faceapi) {
    if (!faceapi || !faceapi.tf || !faceapi.nets || !faceapi.nets.faceRecognitionNet) return true;
    const t = faceapi.tf.fill([1, 150, 150, 3], 128, 'float32');
    try {
      const out = await faceapi.nets.faceRecognitionNet.computeFaceDescriptor(t);
      if (!out || out.length !== 128) return false;
      let normSq = 0;
      for (let i = 0; i < out.length; i += 1) {
        if (!Number.isFinite(out[i])) return false;
        normSq += out[i] * out[i];
      }
      const norm = Math.sqrt(normSq);
      return norm > 0.4 && norm < 2.8;
    } catch (_) {
      return false;
    } finally {
      try { t.dispose(); } catch (_) {}
    }
  }

  async function ensureLoaded(onProgress) {
    await ensureModelsDownloaded(onProgress);
    const faceapi = await loadFaceApiScript();
    if (modelsPromise) return modelsPromise;

    modelsPromise = (async () => {
      try {
        // tf.io.loadWeights 直接调用 window.fetch 读取 .bin 分片，不走 faceapi.env.fetch，
        // 必须同时挂钩 global.fetch（仅拦截 VIRTUAL_HOST）与 faceapi.env.monkeyPatch
        installVirtualFetchHook();
        faceapi.env.monkeyPatch({ fetch: handleVirtualModelFetch });
        if (faceapi.tf) {
          // 禁用移动端 WebGL 半精度纹理（Mali/Adreno GPU 易产生 NaN 导致检测不到人脸）
          if (typeof faceapi.tf.env === 'function') {
            try { faceapi.tf.env().set('WEBGL_FORCE_F16_TEXTURES', false); } catch (_) {}
          }
          try {
            await faceapi.tf.setBackend('webgl');
            await faceapi.tf.ready();
            activeBackend = 'webgl';
          } catch (_) {
            await faceapi.tf.setBackend('cpu');
            await faceapi.tf.ready();
            activeBackend = 'cpu';
          }
        }
        const modelRoot = `${VIRTUAL_HOST}/model`;
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(modelRoot),
          faceapi.nets.faceLandmark68Net.loadFromUri(modelRoot),
          faceapi.nets.faceRecognitionNet.loadFromUri(modelRoot),
        ]);
        // 对当前 WebGL 后端做一次 15ms 自检，如异常自动切回 100% 稳定的 CPU 后端
        if (activeBackend === 'webgl' && !(await verifyBackendSanity(faceapi))) {
          await faceapi.tf.setBackend('cpu');
          await faceapi.tf.ready();
          activeBackend = 'cpu';
        }
        return faceapi;
      } catch (err) {
        modelsPromise = null;
        throw err;
      }
    })();
    return modelsPromise;
  }

  function stopCamera(videoEl) {
    if (activeStream) {
      try {
        activeStream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) {}
        });
      } catch (_) {}
      activeStream = null;
    }
    const targets = [activeVideo, videoEl].filter(Boolean);
    for (const v of targets) {
      try {
        v.pause();
        v.srcObject = null;
      } catch (_) {}
    }
    activeVideo = null;
  }

  async function requestNativeCameraIfPresent() {
    const bio = global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.VaultBiometric;
    if (bio && typeof bio.requestCameraPermission === 'function') {
      const perm = await bio.requestCameraPermission();
      if (!perm || !perm.granted) {
        throw new Error('未获得相机权限，请在系统设置中开启摄像头权限');
      }
    }
  }

  async function startCamera(videoEl) {
    if (!videoEl) throw new Error('缺少预览画面');
    await requestNativeCameraIfPresent();
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('当前环境不支持前置摄像头');
    }
    stopCamera(videoEl);
    let stream = null;
    const constraintsList = [
      { video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false },
      { video: { facingMode: 'user' }, audio: false },
      { video: true, audio: false },
    ];
    let lastErr = null;
    for (const c of constraintsList) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(c);
        break;
      } catch (err) {
        lastErr = err;
        const name = err && err.name ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') break;
      }
    }
    if (!stream) {
      const name = lastErr && lastErr.name ? lastErr.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw new Error('相机权限被拒绝，请在系统应用权限中允许使用相机');
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error('未检测到前置摄像头');
      }
      throw new Error(`无法打开前置摄像头：${(lastErr && lastErr.message) || name || '未知错误'}`);
    }
    activeStream = stream;
    activeVideo = videoEl;
    videoEl.srcObject = stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    try {
      await videoEl.play();
    } catch (_) {}
    const deadline = Date.now() + 3200;
    while (Date.now() < deadline) {
      if (videoEl.readyState >= 2 && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    return stream;
  }

  function measureFrameBrightness(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return { ready: false, max: 0 };
    }
    if (!probeCanvas) {
      probeCanvas = document.createElement('canvas');
      probeCanvas.width = 32;
      probeCanvas.height = 24;
    }
    const ctx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { ready: true, max: 255 };
    try {
      ctx.drawImage(videoEl, 0, 0, 32, 24);
      const data = ctx.getImageData(0, 0, 32, 24).data;
      let max = 0;
      for (let i = 0; i < data.length; i += 4) {
        const lum = Math.max(data[i], data[i + 1], data[i + 2]);
        if (lum > max) max = lum;
      }
      return { ready: true, max };
    } catch (_) {
      return { ready: true, max: 255 };
    }
  }

  function captureFrameCanvas(videoEl, maxSide = 360) {
    const vw = videoEl.videoWidth || 0;
    const vh = videoEl.videoHeight || 0;
    if (!vw || !vh) return null;
    const scale = Math.min(1, maxSide / Math.max(vw, vh));
    const w = Math.max(64, Math.round(vw * scale));
    const h = Math.max(64, Math.round(vh * scale));
    if (!frameCanvas) frameCanvas = document.createElement('canvas');
    if (frameCanvas.width !== w || frameCanvas.height !== h) {
      frameCanvas.width = w;
      frameCanvas.height = h;
    }
    const ctx = frameCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(videoEl, 0, 0, w, h);
    return frameCanvas;
  }

  function sanitizeRawVector(arr) {
    if (!Array.isArray(arr) || arr.length !== 128) return null;
    let normSq = 0;
    const out = new Array(128);
    for (let i = 0; i < 128; i += 1) {
      const v = Number(arr[i]);
      if (!Number.isFinite(v)) return null;
      out[i] = Math.round(v * 1e6) / 1e6;
      normSq += v * v;
    }
    if (normSq < 0.16) return null;
    return out;
  }

  function normalizeVector(arr) {
    const clean = sanitizeRawVector(arr);
    if (!clean) return null;
    let normSq = 0;
    for (let i = 0; i < clean.length; i += 1) normSq += clean[i] * clean[i];
    const norm = Math.sqrt(normSq);
    return clean.map((v) => Math.round((v / norm) * 1e6) / 1e6);
  }

  function euclidean(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Infinity;
    let sum = 0;
    for (let i = 0; i < a.length; i += 1) {
      const d = a[i] - b[i];
      sum += d * d;
    }
    return Math.sqrt(sum);
  }

  function cosineSimilarity(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return -1;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i += 1) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    if (na < 1e-8 || nb < 1e-8) return -1;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  }

  function averageDescriptors(list) {
    if (!Array.isArray(list) || !list.length) return null;
    const len = list[0].length;
    const out = new Array(len).fill(0);
    for (const vec of list) {
      for (let i = 0; i < len; i += 1) out[i] += vec[i];
    }
    for (let i = 0; i < len; i += 1) out[i] /= list.length;
    return sanitizeRawVector(out);
  }

  function matchSlots(liveDescriptor, slots, strictness = 'strict') {
    const cfg = FACE_LEVELS[strictness] || FACE_LEVELS.strict;
    const liveRaw = sanitizeRawVector(liveDescriptor);
    const liveUnit = normalizeVector(liveDescriptor);
    if (!liveRaw || !liveUnit) return { matched: false, slot: null, distance: null, similarityPct: 0, requiredPct: 95 };

    let bestSlot = null;
    let bestDist = Infinity;
    let bestCos = -1;
    let bestPassed = false;
    for (const slot of slots || []) {
      if (!slot || !Array.isArray(slot.descriptor)) continue;
      const isV2 = slot.metric === FACE_METRIC_V2;
      const dist = isV2
        ? euclidean(liveRaw, slot.descriptor)
        : euclidean(liveUnit, normalizeVector(slot.descriptor));
      const cos = cosineSimilarity(liveRaw, slot.descriptor);
      const pass = isV2
        ? dist <= cfg.rawMaxDist && cos >= cfg.minCosine
        : dist <= cfg.legacyUnitMaxDist && cos >= cfg.legacyMinCosine;
      if (dist < bestDist) {
        bestDist = dist;
        bestCos = cos;
        bestSlot = slot;
        bestPassed = pass;
      }
    }
    const simPct = Math.max(0, Math.min(99, Math.round(bestCos * 100)));
    const needPct = Math.round((bestSlot && bestSlot.metric === FACE_METRIC_V2 ? cfg.minCosine : cfg.legacyMinCosine) * 100);
    if (bestSlot && bestPassed) {
      return {
        matched: true,
        slot: bestSlot,
        distance: Math.round(bestDist * 1000) / 1000,
        cosine: Math.round(bestCos * 1000) / 1000,
        similarityPct: simPct,
        requiredPct: needPct,
      };
    }
    return {
      matched: false,
      slot: null,
      distance: Number.isFinite(bestDist) ? Math.round(bestDist * 1000) / 1000 : null,
      cosine: Math.round(bestCos * 1000) / 1000,
      similarityPct: simPct,
      requiredPct: needPct,
    };
  }

  async function detectDescriptor(videoEl, opts = {}) {
    const faceapi = await ensureLoaded();
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      return { ok: false, reason: 'not-ready', backend: activeBackend };
    }
    const br = measureFrameBrightness(videoEl);
    if (br.ready && br.max < 8) {
      return { ok: false, reason: 'black-frame', backend: activeBackend };
    }
    // 先把视频帧画到 2D Canvas，避免 Android WebView WebGL 直采 MediaStream 视频出现方向错误或黑纹理
    const canvas = captureFrameCanvas(videoEl, 360);
    if (!canvas) {
      return { ok: false, reason: 'not-ready', backend: activeBackend };
    }
    const scoreThreshold = Number(opts.scoreThreshold) || 0.48;
    const inputSize = Number(opts.inputSize) || 320;
    const minFaceRatio = Number(opts.minFaceRatio) || 0.14;
    const detectorOpts = new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold });
    const res = await faceapi
      .detectSingleFace(canvas, detectorOpts)
      .withFaceLandmarks(false)
      .withFaceDescriptor();
    if (!res || !res.descriptor) {
      return { ok: false, reason: 'no-face', width: canvas.width, height: canvas.height, backend: activeBackend };
    }
    const box = res.detection && res.detection.box;
    if (box && box.width < canvas.width * minFaceRatio) {
      return { ok: false, reason: 'too-small', width: canvas.width, height: canvas.height, backend: activeBackend };
    }
    const raw = sanitizeRawVector(Array.from(res.descriptor));
    if (!raw) {
      // 若运行时 WebGL 突然吐出 NaN，自动降级为 CPU 后端并在下一帧重检
      if (activeBackend === 'webgl' && faceapi.tf) {
        try {
          await faceapi.tf.setBackend('cpu');
          await faceapi.tf.ready();
          activeBackend = 'cpu';
        } catch (_) {}
      }
      return { ok: false, reason: 'invalid', width: canvas.width, height: canvas.height, backend: activeBackend };
    }
    return {
      ok: true,
      descriptor: raw,
      score: res.detection ? Number(res.detection.score) || 0 : 0,
      width: canvas.width,
      height: canvas.height,
      backend: activeBackend,
    };
  }

  global.MobileFaceAuth = {
    FACE_METRIC_V2,
    FACE_LEVELS,
    MATCH_THRESHOLD,
    getModelsStatus,
    ensureModelsDownloaded,
    ensureLoaded,
    startCamera,
    stopCamera,
    detectDescriptor,
    averageDescriptors,
    euclidean,
    cosineSimilarity,
    matchSlots,
  };
})(window);
