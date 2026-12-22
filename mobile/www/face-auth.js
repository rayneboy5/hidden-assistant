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
  const MATCH_THRESHOLD = 0.45;

  const MODEL_FILES = [
    { rel: 'dist/face-api.js', type: 'application/javascript', minBytes: 500000, approxBytes: 1334000 },
    { rel: 'model/tiny_face_detector_model-weights_manifest.json', type: 'application/json', minBytes: 500, approxBytes: 3300 },
    { rel: 'model/tiny_face_detector_model.bin', type: 'application/octet-stream', minBytes: 100000, approxBytes: 193000 },
    { rel: 'model/face_landmark_68_tiny_model-weights_manifest.json', type: 'application/json', minBytes: 500, approxBytes: 4900 },
    { rel: 'model/face_landmark_68_tiny_model.bin', type: 'application/octet-stream', minBytes: 50000, approxBytes: 80000 },
    { rel: 'model/face_recognition_model-weights_manifest.json', type: 'application/json', minBytes: 5000, approxBytes: 20000 },
    { rel: 'model/face_recognition_model.bin', type: 'application/octet-stream', minBytes: 3000000, approxBytes: 6440000 },
  ];

  const CDN_BASES = [
    'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
    'https://fastly.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
    'https://unpkg.com/@vladmandic/face-api@1.7.15',
  ];

  const FILE_MAP = new Map(MODEL_FILES.map((item) => [item.rel, item]));
  const memCache = new Map();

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

  async function ensureLoaded(onProgress) {
    await ensureModelsDownloaded(onProgress);
    const faceapi = await loadFaceApiScript();
    if (modelsPromise) return modelsPromise;

    modelsPromise = (async () => {
      try {
        const origFetch = global.fetch.bind(global);
        faceapi.env.monkeyPatch({
          fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            if (url.startsWith(`${VIRTUAL_HOST}/`)) {
              const rel = url.slice(VIRTUAL_HOST.length + 1);
              const meta = FILE_MAP.get(rel);
              const buf = meta ? await idbGet(meta.rel) : null;
              if (!buf) return new Response('Not Found', { status: 404 });
              return new Response(buf.slice(0), {
                status: 200,
                headers: { 'Content-Type': meta.type },
              });
            }
            return origFetch(input, init);
          },
        });
        if (faceapi.tf) {
          try {
            await faceapi.tf.setBackend('webgl');
            await faceapi.tf.ready();
          } catch (_) {
            await faceapi.tf.setBackend('cpu');
            await faceapi.tf.ready();
          }
        }
        const modelRoot = `${VIRTUAL_HOST}/model`;
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(modelRoot),
          faceapi.nets.faceLandmark68TinyNet.loadFromUri(modelRoot),
          faceapi.nets.faceRecognitionNet.loadFromUri(modelRoot),
        ]);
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
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 480 },
          height: { ideal: 480 },
        },
        audio: false,
      });
    } catch (err) {
      const name = err && err.name ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw new Error('相机权限被拒绝，请在系统应用权限中允许使用相机');
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error('未检测到前置摄像头');
      }
      throw new Error(`无法打开前置摄像头：${(err && err.message) || name || '未知错误'}`);
    }
    activeStream = stream;
    activeVideo = videoEl;
    videoEl.srcObject = stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(), 3000);
      const onReady = () => {
        clearTimeout(timer);
        videoEl.removeEventListener('loadedmetadata', onReady);
        resolve();
      };
      videoEl.addEventListener('loadedmetadata', onReady);
      videoEl.play().catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    return stream;
  }

  function normalizeVector(arr) {
    let normSq = 0;
    for (let i = 0; i < arr.length; i += 1) normSq += arr[i] * arr[i];
    if (normSq < 1e-8) return null;
    const norm = Math.sqrt(normSq);
    return arr.map((v) => Math.round((v / norm) * 1e6) / 1e6);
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

  function averageDescriptors(list) {
    if (!Array.isArray(list) || !list.length) return null;
    const len = list[0].length;
    const out = new Array(len).fill(0);
    for (const vec of list) {
      for (let i = 0; i < len; i += 1) out[i] += vec[i];
    }
    for (let i = 0; i < len; i += 1) out[i] /= list.length;
    return normalizeVector(out);
  }

  function matchSlots(liveDescriptor, slots) {
    let bestSlot = null;
    let bestDist = Infinity;
    for (const slot of slots || []) {
      if (!slot || !Array.isArray(slot.descriptor)) continue;
      const dist = euclidean(liveDescriptor, slot.descriptor);
      if (dist < bestDist) {
        bestDist = dist;
        bestSlot = slot;
      }
    }
    if (bestSlot && bestDist <= MATCH_THRESHOLD) {
      return { matched: true, slot: bestSlot, distance: Math.round(bestDist * 1000) / 1000 };
    }
    return { matched: false, slot: null, distance: Number.isFinite(bestDist) ? Math.round(bestDist * 1000) / 1000 : null };
  }

  async function detectDescriptor(videoEl, opts = {}) {
    const faceapi = await ensureLoaded();
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      return { ok: false, reason: 'not-ready' };
    }
    const scoreThreshold = Number(opts.scoreThreshold) || 0.52;
    const inputSize = Number(opts.inputSize) || 224;
    const detectorOpts = new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold });
    const res = await faceapi
      .detectSingleFace(videoEl, detectorOpts)
      .withFaceLandmarks(true)
      .withFaceDescriptor();
    if (!res || !res.descriptor) {
      return { ok: false, reason: 'no-face' };
    }
    const norm = normalizeVector(Array.from(res.descriptor));
    if (!norm) return { ok: false, reason: 'invalid' };
    return {
      ok: true,
      descriptor: norm,
      score: res.detection ? Number(res.detection.score) || 0 : 0,
    };
  }

  global.MobileFaceAuth = {
    MATCH_THRESHOLD,
    getModelsStatus,
    ensureModelsDownloaded,
    ensureLoaded,
    startCamera,
    stopCamera,
    detectDescriptor,
    averageDescriptors,
    euclidean,
    matchSlots,
  };
})(window);
