'use strict';

/**
 * 桌面端离线人脸识别引擎封装（基于主进程缓存的 saint-face://models/...）。
 *
 * 边界与增强：
 *   - 绝不向互联网发请求；首次下载全部由主进程 face-models.js 完成并落盘缓存。
 *   - 自动识别并优先选用真实物理摄像头，自动避开 Xiaomi Virtual Camera / OBS Virtual Camera / IR 等虚拟摄像头。
 *   - 画面全黑或无帧输出时自动故障转移到下一个可用摄像头，并暴露摄像头列表供用户手动切换。
 *   - 只输出 128 维归一化特征向量（不保存、不上传任何原始照片）。
 */
(function initSaintFaceAuth(global) {
  const BASE_URI = 'saint-face://models';
  const CAM_PREF_KEY = 'ha.desktop.face.cameraId';
  const VIRTUAL_RE = /virtual|obs\b|snap\s*cam|manycam|droidcam|iriun|epoccam|ndi|screen|capture|infrared|\bir\b|dummy|fake|camo/i;
  const REAL_CAM_RE = /webcam|usb|integrated|hd|fhd|camera|front|built-in|logi|xiaomi|lenovo|hp|dell|asus/i;

  let scriptPromise = null;
  let modelsPromise = null;
  let activeStream = null;
  let activeVideo = null;
  let activeDeviceId = '';
  let activeLabel = '';
  let activeBackend = '';
  let probeCanvas = null;
  let frameCanvas = null;

  function loadFaceApiScript() {
    if (global.faceapi && global.faceapi.nets) return Promise.resolve(global.faceapi);
    if (scriptPromise) return scriptPromise;
    scriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `${BASE_URI}/dist/face-api.js`;
      s.async = true;
      s.onload = () => {
        if (global.faceapi && global.faceapi.nets) resolve(global.faceapi);
        else {
          scriptPromise = null;
          reject(new Error('人脸识别库加载后未就绪'));
        }
      };
      s.onerror = () => {
        scriptPromise = null;
        reject(new Error('无法加载本地人脸识别库'));
      };
      document.head.appendChild(s);
    });
    return scriptPromise;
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

  async function ensureLoaded() {
    const faceapi = await loadFaceApiScript();
    if (modelsPromise) return modelsPromise;
    modelsPromise = (async () => {
      try {
        if (faceapi.tf) {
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
        const modelRoot = `${BASE_URI}/model`;
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(modelRoot),
          faceapi.nets.faceLandmark68Net.loadFromUri(modelRoot),
          faceapi.nets.faceRecognitionNet.loadFromUri(modelRoot),
        ]);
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

  function isVirtualCamera(label) {
    return VIRTUAL_RE.test(String(label || ''));
  }

  function scoreCamera(dev, preferredId) {
    const label = String((dev && dev.label) || '');
    let score = 0;
    if (preferredId && dev && dev.deviceId === preferredId) score += 200;
    if (isVirtualCamera(label)) score -= 120;
    else if (REAL_CAM_RE.test(label)) score += 60;
    return score;
  }

  function getSavedCameraId() {
    try {
      return localStorage.getItem(CAM_PREF_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  function setSavedCameraId(id) {
    try {
      if (id) localStorage.setItem(CAM_PREF_KEY, String(id));
      else localStorage.removeItem(CAM_PREF_KEY);
    } catch (_) {}
  }

  async function listCameras() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      return [];
    }
    const devs = await navigator.mediaDevices.enumerateDevices();
    const preferred = getSavedCameraId();
    return devs
      .filter((d) => d && d.kind === 'videoinput')
      .map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `摄像头 ${idx + 1}`,
        isVirtual: isVirtualCamera(d.label),
      }))
      .sort((a, b) => scoreCamera(b, preferred) - scoreCamera(a, preferred));
  }

  function stopStreamOnly(stream) {
    if (!stream) return;
    try {
      stream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
    } catch (_) {}
  }

  function stopCamera(videoEl) {
    if (activeStream) {
      stopStreamOnly(activeStream);
      activeStream = null;
    }
    activeDeviceId = '';
    activeLabel = '';
    const targets = [activeVideo, videoEl].filter(Boolean);
    for (const v of targets) {
      try {
        v.pause();
        v.srcObject = null;
      } catch (_) {}
    }
    activeVideo = null;
  }

  function mapMediaError(err) {
    const name = err && err.name ? err.name : '';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return new Error('未检测到可用摄像头，请确认摄像头已连接或改用主密码解锁');
    }
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return new Error('未获得摄像头权限，请在 Windows「设置 → 隐私和安全性 → 相机」中允许桌面应用访问相机');
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return new Error('摄像头正被其他软件占用或硬件故障，请先关闭占用程序');
    }
    return new Error(`无法打开摄像头：${(err && err.message) || name || '未知错误'}`);
  }

  async function openRawStream(deviceId) {
    const variants = deviceId
      ? [
          { video: { deviceId: { exact: deviceId }, width: { ideal: 640 }, height: { ideal: 480 } }, audio: false },
          { video: { deviceId: { exact: deviceId } }, audio: false },
        ]
      : [
          { video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false },
          { video: true, audio: false },
        ];
    let lastErr = null;
    for (const constraints of variants) {
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        lastErr = err;
        const name = err && err.name ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') break;
      }
    }
    throw mapMediaError(lastErr);
  }

  async function attachAndWaitVideo(videoEl, stream, timeoutMs = 3200) {
    videoEl.srcObject = stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    try {
      await videoEl.play();
    } catch (_) {}
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (videoEl.readyState >= 2 && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return videoEl.readyState >= 2 && videoEl.videoWidth > 0;
  }

  function measureFrameBrightness(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return { ready: false, max: 0, avg: 0 };
    }
    if (!probeCanvas) {
      probeCanvas = document.createElement('canvas');
      probeCanvas.width = 32;
      probeCanvas.height = 24;
    }
    const ctx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { ready: true, max: 255, avg: 128 };
    try {
      ctx.drawImage(videoEl, 0, 0, 32, 24);
      const data = ctx.getImageData(0, 0, 32, 24).data;
      let max = 0;
      let sum = 0;
      const count = 32 * 24;
      for (let i = 0; i < data.length; i += 4) {
        const lum = Math.max(data[i], data[i + 1], data[i + 2]);
        if (lum > max) max = lum;
        sum += lum;
      }
      return { ready: true, max, avg: sum / count };
    } catch (_) {
      return { ready: true, max: 255, avg: 128 };
    }
  }

  async function waitForLitFrame(videoEl, waitMs = 950) {
    const deadline = Date.now() + waitMs;
    let last = { ready: false, max: 0, avg: 0 };
    while (Date.now() < deadline) {
      last = measureFrameBrightness(videoEl);
      if (last.ready && last.max >= 10) return { lit: true, ...last };
      await new Promise((r) => setTimeout(r, 120));
    }
    return { lit: Boolean(last.ready && last.max >= 10), ...last };
  }

  async function startCamera(videoEl, opts = {}) {
    if (!videoEl) throw new Error('缺少视频预览容器');
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('当前环境不支持调用摄像头');
    }
    stopCamera(videoEl);

    const requestedId = String(opts.deviceId || '').trim();
    const autoSkipBlack = opts.autoSkipBlack !== false && !requestedId;

    let cameras = await listCameras();
    // 若系统在首次授权前隐藏了标签，先轻量申请一次再刷新真实摄像头列表
    if (cameras.length > 0 && cameras.every((c) => !c.label || /^摄像头 \d+$/.test(c.label))) {
      let probe = null;
      try {
        probe = await openRawStream('');
      } finally {
        stopStreamOnly(probe);
      }
      cameras = await listCameras();
    }

    let order = [];
    if (requestedId) {
      const picked = cameras.find((c) => c.deviceId === requestedId);
      order = picked ? [picked] : [{ deviceId: requestedId, label: '所选摄像头', isVirtual: false }];
    } else if (cameras.length > 0) {
      order = cameras;
    } else {
      order = [{ deviceId: '', label: '默认摄像头', isVirtual: false }];
    }

    let fallbackResult = null;
    let lastErr = null;

    for (let i = 0; i < order.length; i += 1) {
      const cam = order[i];
      let stream = null;
      try {
        stream = await openRawStream(cam.deviceId);
        const track = stream.getVideoTracks()[0] || null;
        const trackSettings = track && typeof track.getSettings === 'function' ? track.getSettings() : {};
        const actualLabel = (track && track.label) || cam.label || '摄像头';
        const actualId = trackSettings.deviceId || cam.deviceId || '';
        const ready = await attachAndWaitVideo(videoEl, stream, 3200);
        const litInfo = ready ? await waitForLitFrame(videoEl, autoSkipBlack && i < order.length - 1 ? 950 : 650) : { lit: false, max: 0, avg: 0 };

        const result = {
          stream,
          deviceId: actualId,
          label: actualLabel,
          isVirtual: isVirtualCamera(actualLabel),
          width: videoEl.videoWidth || 0,
          height: videoEl.videoHeight || 0,
          hasFrames: ready,
          isBlack: !ready || !litInfo.lit,
          trackMuted: Boolean(track && track.muted),
          cameras,
        };

        // 若有可用画面（非黑屏），立即采用并记住此摄像头
        if (!result.isBlack) {
          if (fallbackResult && fallbackResult.stream && fallbackResult.stream !== stream) {
            stopStreamOnly(fallbackResult.stream);
          }
          activeStream = stream;
          activeVideo = videoEl;
          activeDeviceId = actualId;
          activeLabel = actualLabel;
          if (actualId && !result.isVirtual) setSavedCameraId(actualId);
          result.cameras = await listCameras();
          return result;
        }

        // 若是黑屏且还有其他候选摄像头，关闭当前流继续试下一个物理摄像头
        if (autoSkipBlack && i < order.length - 1) {
          stopStreamOnly(stream);
          try { videoEl.srcObject = null; } catch (_) {}
          if (!fallbackResult) fallbackResult = { ...result, stream: null };
          continue;
        }

        // 最后一个摄像头依然黑屏：保留流以便用户看到状态并手动排查/切换
        activeStream = stream;
        activeVideo = videoEl;
        activeDeviceId = actualId;
        activeLabel = actualLabel;
        result.cameras = await listCameras();
        return result;
      } catch (err) {
        stopStreamOnly(stream);
        lastErr = err;
        if (!autoSkipBlack || i === order.length - 1) {
          if (fallbackResult && fallbackResult.deviceId) {
            // 回退到之前能打开但黑屏的那个设备，至少给出清晰画面提示
            const retryStream = await openRawStream(fallbackResult.deviceId);
            await attachAndWaitVideo(videoEl, retryStream, 2000);
            activeStream = retryStream;
            activeVideo = videoEl;
            activeDeviceId = fallbackResult.deviceId;
            activeLabel = fallbackResult.label;
            return { ...fallbackResult, stream: retryStream, cameras: await listCameras() };
          }
          throw err;
        }
      }
    }

    throw lastErr || new Error('未能打开任何摄像头');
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

  function euclidean(a, b) {
    if (!a || !b || a.length !== b.length) return Infinity;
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
    // 保留 dlib ResNet-34 原始模长（不单位化），防止欧氏距离被人为缩小导致陌生人误通过
    return sanitizeRawVector(out);
  }

  async function detectDescriptor(videoEl, opts = {}) {
    const faceapi = await ensureLoaded();
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      return { ok: false, reason: 'no-video-frames', label: activeLabel, backend: activeBackend };
    }
    const br = measureFrameBrightness(videoEl);
    if (br.ready && br.max < 8) {
      return { ok: false, reason: 'black-frame', label: activeLabel, width: videoEl.videoWidth, height: videoEl.videoHeight, backend: activeBackend };
    }
    const canvas = captureFrameCanvas(videoEl, 360);
    if (!canvas) {
      return { ok: false, reason: 'no-video-frames', label: activeLabel, backend: activeBackend };
    }
    const scoreThreshold = Number(opts.scoreThreshold) || 0.56;
    const inputSize = Number(opts.inputSize) || 320;
    const minFaceRatio = Number(opts.minFaceRatio) || 0.16;
    const detectorOpts = new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold });
    const res = await faceapi
      .detectSingleFace(canvas, detectorOpts)
      .withFaceLandmarks(false)
      .withFaceDescriptor();
    if (!res || !res.descriptor) {
      return { ok: false, reason: 'no-face', label: activeLabel, backend: activeBackend };
    }
    const box = res.detection && res.detection.box;
    if (box && box.width < canvas.width * minFaceRatio) {
      return { ok: false, reason: 'too-small', label: activeLabel, backend: activeBackend };
    }
    const raw = sanitizeRawVector(Array.from(res.descriptor));
    if (!raw) return { ok: false, reason: 'invalid', label: activeLabel, backend: activeBackend };
    return {
      ok: true,
      descriptor: raw,
      score: res.detection ? Number(res.detection.score) || 0 : 0,
      backend: activeBackend,
    };
  }

  global.SaintFaceAuth = {
    ensureLoaded,
    listCameras,
    getSavedCameraId,
    setSavedCameraId,
    startCamera,
    stopCamera,
    measureFrameBrightness,
    detectDescriptor,
    averageDescriptors,
    euclidean,
  };
})(window);
