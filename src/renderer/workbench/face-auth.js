'use strict';

/**
 * 桌面端离线人脸识别引擎封装（基于主进程缓存的 saint-face://models/...）。
 *
 * 边界：
 *   - 绝不向互联网发请求；首次下载全部由主进程 face-models.js 完成并落盘缓存。
 *   - 只输出 128 维归一化特征向量（不保存、不上传任何原始照片）。
 *   - 任何时候切换页面、上锁或关闭弹窗，必须立即 stopCamera 释放摄像头占用。
 */
(function initSaintFaceAuth(global) {
  const BASE_URI = 'saint-face://models';
  let scriptPromise = null;
  let modelsPromise = null;
  let activeStream = null;
  let activeVideo = null;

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

  async function ensureLoaded() {
    const faceapi = await loadFaceApiScript();
    if (modelsPromise) return modelsPromise;
    modelsPromise = (async () => {
      try {
        if (faceapi.tf) {
          try {
            await faceapi.tf.setBackend('webgl');
            await faceapi.tf.ready();
          } catch (_) {
            await faceapi.tf.setBackend('cpu');
            await faceapi.tf.ready();
          }
        }
        const modelRoot = `${BASE_URI}/model`;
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

  async function startCamera(videoEl) {
    if (!videoEl) throw new Error('缺少视频预览容器');
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('当前环境不支持调用摄像头');
    }
    stopCamera(videoEl);
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 480 },
          height: { ideal: 360 },
        },
        audio: false,
      });
    } catch (err) {
      const name = err && err.name ? err.name : '';
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error('未检测到可用摄像头，请插入摄像头或使用主密码解锁');
      }
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw new Error('未获得摄像头权限，请在系统隐私设置中允许摄像头访问');
      }
      if (name === 'NotReadableError' || name === 'TrackStartError') {
        throw new Error('摄像头正被其他软件占用，请先关闭占用程序');
      }
      throw new Error(`无法打开摄像头：${(err && err.message) || name || '未知错误'}`);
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
    return arr.map((v) => v / norm);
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
    return normalizeVector(out);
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

  global.SaintFaceAuth = {
    ensureLoaded,
    startCamera,
    stopCamera,
    detectDescriptor,
    averageDescriptors,
    euclidean,
  };
})(window);
