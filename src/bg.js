// 카메라 배경 — MediaPipe ImageSegmenter(selfie_segmenter) 로 사람만 남기고 배경을 바꾼다.
// · 모델·WASM 은 public/mediapipe/ 에 함께 올려 두고 이 앱 주소(/attendence/mediapipe/…)에서 직접 읽는다 (외부 CDN 없음).
// · 영상은 브라우저 밖으로 나가지 않는다. 합성은 모두 canvas 안에서 한다.
// · 브라우저·기기가 세그멘테이션을 못 하면 '실제 배경'으로 되돌아가 출석 체크 자체는 그대로 쓸 수 있게 한다.
const BASE = import.meta.env.BASE_URL;
const assetUrl = (path) => new URL(path, new URL(BASE, location.origin)).href;

export const MEDIAPIPE_DIR = assetUrl('mediapipe');
export const SEGMENTER_MODEL_URL = assetUrl('mediapipe/selfie_segmenter.tflite');

/** 배경 선택지 — 내장 배경 이미지는 public/backgrounds/*.svg (같은 주소의 정적 파일) */
export const BACKGROUNDS = [
  { id: 'real', label: '실제 배경', kind: 'real' },
  { id: 'blur', label: '배경 흐림', kind: 'blur' },
  { id: 'chalkboard', label: '칠판 교실', kind: 'image', src: assetUrl('backgrounds/chalkboard.svg') },
  { id: 'campus', label: '햇살 캠퍼스', kind: 'image', src: assetUrl('backgrounds/campus.svg') },
  { id: 'photobooth', label: '포토부스', kind: 'image', src: assetUrl('backgrounds/photobooth.svg') },
  { id: 'sky', label: '하늘 구름', kind: 'image', src: assetUrl('backgrounds/sky.svg') },
  { id: 'night', label: '별밤 교실', kind: 'image', src: assetUrl('backgrounds/night.svg') },
  { id: 'library', label: '나무 서재', kind: 'image', src: assetUrl('backgrounds/library.svg') },
];

export const CUSTOM_ID = 'custom';

export function backgroundById(id) {
  if (id === CUSTOM_ID) return { id: CUSTOM_ID, label: '내 이미지', kind: 'custom' };
  return BACKGROUNDS.find((b) => b.id === id) || BACKGROUNDS[0];
}

// ---------------- 이미지 불러오기 ----------------
const imageCache = new Map();
export function loadImage(src) {
  if (imageCache.has(src)) return imageCache.get(src);
  const p = new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => { imageCache.delete(src); reject(new Error('배경 이미지를 불러오지 못했습니다.')); };
    img.src = src;
  });
  imageCache.set(src, p);
  return p;
}

/** 업로드한 사진을 배경으로 쓰기 좋게 줄인다 (localStorage·DB 를 아끼려고 1280px JPEG) */
export async function shrinkImageFile(file, maxWidth = 1280, quality = 0.82) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('사진을 읽지 못했습니다.'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('사진 크기를 알 수 없습니다.');
    const scale = Math.min(1, maxWidth / w);
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    c.getContext('2d').drawImage(img, 0, 0, cw, ch);
    return c.toDataURL('image/jpeg', quality);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------- 세그멘테이션 ----------------
let segmenter = null;
let loading = null;
let labels = null;

export function segmenterState() {
  if (segmenter) return 'ready';
  return loading ? 'loading' : 'idle';
}
export function segmenterLabels() {
  return labels;
}

/** 모델을 처음 한 번만 준비한다. 실패하면 reject — 부르는 쪽에서 실제 배경으로 되돌린다. */
export function ensureSegmenter(onProgress = () => {}) {
  if (segmenter) return Promise.resolve(segmenter);
  if (loading) return loading;
  loading = (async () => {
    onProgress('배경 분리 도구 불러오는 중…');
    // 무거운 코드라서 배경 기능을 처음 켤 때만 내려받는다
    const vision = await import('@mediapipe/tasks-vision');
    const fileset = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_DIR);
    onProgress('배경 분리 모델 준비 중… (처음 한 번만)');
    const options = (delegate) => ({
      baseOptions: { modelAssetPath: SEGMENTER_MODEL_URL, delegate },
      runningMode: 'VIDEO',
      outputCategoryMask: false,
      outputConfidenceMasks: true,
    });
    let seg;
    try {
      seg = await vision.ImageSegmenter.createFromOptions(fileset, options('GPU'));
    } catch (e) {
      console.warn('GPU 배경 분리에 실패해 CPU 로 다시 시도합니다.', e);
      seg = await vision.ImageSegmenter.createFromOptions(fileset, options('CPU'));
    }
    try { labels = seg.getLabels?.() || null; } catch { labels = null; }
    segmenter = seg;
    return seg;
  })().catch((e) => { loading = null; throw e; });
  return loading;
}

/** 인물 확률 마스크를 뽑는다. VIDEO 모드라 영상 프레임을 그대로 넘긴다. */
export function segmentFrame(video, timestampMs) {
  const seg = segmenter;
  if (!seg || !video || !video.videoWidth) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const timeout = setTimeout(() => finish(null), 2500);
    try {
      seg.segmentForVideo(video, timestampMs, (result) => {
        clearTimeout(timeout);
        try {
          const masks = result?.confidenceMasks || [];
          if (!masks.length) { finish(null); return; }
          const mask = masks[personChannel(masks.length)];
          if (!mask) { finish(null); return; }
          finish({ w: mask.width, h: mask.height, data: mask.getAsFloat32Array() });
        } catch {
          finish(null);
        } finally {
          try { result?.close?.(); } catch { /* 이미 닫힘 */ }
        }
      });
    } catch {
      clearTimeout(timeout);
      finish(null);
    }
  });
}

/** 확률 채널 중 '사람' 채널 번호. selfie_segmenter 는 1채널(사람 확률)이다. */
function personChannel(count) {
  if (count <= 1) return 0;
  if (Array.isArray(labels) && labels.length === count) {
    const i = labels.findIndex((l) => /person|selfie|human|foreground/i.test(String(l)));
    if (i >= 0) return i;
  }
  return count - 1;
}

// ---------------- 합성 ----------------
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function ctx2d(canvas) {
  return canvas.getContext('2d');
}

/** 거울처럼 뒤집어 그린다 (사용자가 보는 화면과 사진이 같아지게) */
function drawMirrored(ctx, src, dx, dy, dw, dh) {
  ctx.save();
  ctx.translate(dx + dw, dy);
  ctx.scale(-1, 1);
  ctx.drawImage(src, 0, 0, dw, dh);
  ctx.restore();
}

/**
 * 영상 + 배경 + 인물 마스크를 한 장의 canvas 로 합성한다.
 * check.js 는 requestAnimationFrame 으로 render() 를 부르고, 마스크는 인식 주기마다 setMask() 로 넣는다.
 */
export class Compositor {
  constructor(outCanvas) {
    this.out = outCanvas;
    this.ctx = ctx2d(outCanvas);
    this.person = makeCanvas(1, 1);
    this.personCtx = ctx2d(this.person);
    this.maskCanvas = makeCanvas(1, 1);
    this.maskCtx = ctx2d(this.maskCanvas);
    this.blurSmall = makeCanvas(1, 1);
    this.blurSmallCtx = ctx2d(this.blurSmall);
    this.maskImage = null;
    this.bgImage = null;
    this.mode = 'real';       // 'real' | 'blur' | 'image'
    this.lastMaskAt = 0;
    this.w = 0;
    this.h = 0;
  }

  setBackground(mode, image = null) {
    this.mode = mode;
    this.bgImage = image || null;
    return this;
  }

  /** { w, h, data: Float32Array(인물 확률) } */
  setMask(mask) {
    if (!mask || !mask.w || !mask.h) return;
    const { w, h, data } = mask;
    if (!data.length) return;
    // 테두리는 거의 항상 배경이다 — 확률이 뒤집혀 오는 기기에서도 사람을 제대로 남긴다
    const invert = borderMean(data, w, h) > 0.55;
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i];
    const mean = sum / data.length;
    // 모델이 '화면 거의 전부가 사람'이라고 하면 분리가 잘못된 것 (카메라 화면에는 늘 배경이 있다).
    // 이 마스크를 쓰면 배경 이미지가 화면을 통째로 덮어 '배경이 파랗다'로 보인다 → 버린다
    if (mean > 0.92) return;
    const person = invert ? 1 - mean : mean;
    // 갑자기 '아무도 없음'으로 오면 직전 마스크를 유지한다 (사람이 깜빡 사라져 보이지 않게)
    if (person < 0.005 && this.maskImage) return;
    if (!this.maskImage || this.maskImage.width !== w || this.maskImage.height !== h) {
      this.maskImage = new ImageData(w, h);
      this.maskCanvas.width = w;
      this.maskCanvas.height = h;
      const px = this.maskImage.data;
      for (let i = 0; i < px.length; i += 4) { px[i] = 255; px[i + 1] = 255; px[i + 2] = 255; px[i + 3] = 0; }
    }
    const px = this.maskImage.data;
    for (let i = 0, p = 3; i < data.length; i++, p += 4) {
      const v = invert ? 1 - data[i] : data[i];
      // 경계는 조금 조여서 옷·머리카락 테두리의 잔상을 줄인다
      px[p] = Math.round(clamp01((v - 0.18) / 0.54) * 255);
    }
    this.maskCtx.putImageData(this.maskImage, 0, 0);
    this.lastMaskAt = performance.now();
  }

  clearMask() {
    this.maskImage = null;
    this.lastMaskAt = 0;
  }

  /** 화면 비우기 — 실제 배경으로 돌아갈 때 남은 합성 프레임이 비치지 않게 */
  clear() {
    try {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, this.out.width, this.out.height);
    } catch { /* 무시 */ }
    this.clearMask();
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.out.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (this.out.width !== w || this.out.height !== h) {
      this.out.width = w; this.out.height = h;
    }
    if (this.person.width !== w || this.person.height !== h) {
      this.person.width = w; this.person.height = h;
    }
    const bw = Math.max(1, Math.round(w / 18));
    const bh = Math.max(1, Math.round(h / 18));
    if (this.blurSmall.width !== bw || this.blurSmall.height !== bh) {
      this.blurSmall.width = bw; this.blurSmall.height = bh;
    }
    this.w = w; this.h = h;
    return { w, h };
  }

  /** 프레임 한 장 그리기. 그릴 수 없으면 false */
  render(video) {
    const vw = video?.videoWidth || 0;
    const vh = video?.videoHeight || 0;
    if (!vw || !vh) return false;
    const { w, h } = this.resize();
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // 영상이 화면을 꽉 채우도록 잘라 그리는 위치 (object-fit: cover 와 같다)
    const scale = Math.max(w / vw, h / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const dx = (w - dw) / 2;
    const dy = (h - dh) / 2;

    // 1) 마스크가 아직 없으면(첫 1초, 또는 이 기기에서 사람 분리가 안 되는 경우)
    //    배경만 덩그러니 보이지 않게 실제 영상을 그대로 보여 준다.
    //    → 파란 하늘 같은 배경색만 화면을 덮어 '배경이 파랗다'로 보이던 문제를 막는다
    if (!this.maskImage) {
      drawMirrored(ctx, video, dx, dy, dw, dh);
      return true;
    }

    // 2) 배경
    if (this.mode === 'image' && this.bgImage) {
      const img = this.bgImage;
      const is = Math.max(w / img.width, h / img.height);
      const iw = img.width * is;
      const ih = img.height * is;
      ctx.drawImage(img, (w - iw) / 2, (h - ih) / 2, iw, ih);
    } else if (this.mode === 'blur') {
      const sc = this.blurSmallCtx;
      sc.setTransform(1, 0, 0, 1, 0, 0);
      sc.clearRect(0, 0, this.blurSmall.width, this.blurSmall.height);
      sc.imageSmoothingEnabled = true;
      drawMirrored(sc, video, 0, 0, this.blurSmall.width, this.blurSmall.height);
      ctx.drawImage(this.blurSmall, 0, 0, w, h);
    } else {
      ctx.fillStyle = '#111';
      ctx.fillRect(0, 0, w, h);
    }

    // 3) 사람만 오려내기
    if (this.maskImage) {
      const pctx = this.personCtx;
      pctx.setTransform(1, 0, 0, 1, 0, 0);
      pctx.globalCompositeOperation = 'source-over';
      pctx.clearRect(0, 0, w, h);
      drawMirrored(pctx, video, dx, dy, dw, dh);
      pctx.globalCompositeOperation = 'destination-in';
      drawMirrored(pctx, this.maskCanvas, dx, dy, dw, dh);
      pctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(this.person, 0, 0);
    }
    return true;
  }

  /** 지금 화면을 JPEG data URL 로 (출석 인정 순간 사진) */
  capture(width = 480, quality = 0.75) {
    const srcW = this.out.width;
    const srcH = this.out.height;
    if (!srcW || !srcH) return null;
    const outW = Math.max(1, Math.min(width, srcW));
    const outH = Math.max(1, Math.round((srcH / srcW) * outW));
    const c = makeCanvas(outW, outH);
    const cctx = ctx2d(c);
    cctx.imageSmoothingEnabled = true;
    cctx.imageSmoothingQuality = 'high';
    cctx.drawImage(this.out, 0, 0, outW, outH);
    return c.toDataURL('image/jpeg', quality);
  }
}

/** 테두리 한 줄의 평균 (마스크가 뒤집혔는지 판단) */
function borderMean(data, w, h) {
  let sum = 0;
  let n = 0;
  const step = Math.max(1, Math.round(w / 64));
  for (let x = 0; x < w; x += step) {
    sum += data[x] + data[(h - 1) * w + x];
    n += 2;
  }
  for (let y = 0; y < h; y += step) {
    sum += data[y * w] + data[y * w + w - 1];
    n += 2;
  }
  return n ? sum / n : 0;
}

/** 실제 배경 모드에서 사진을 찍을 때: 영상을 거울 반전 + 4:3 으로 잘라 JPEG data URL 로 */
export function captureVideoFrame(video, width = 480, quality = 0.75) {
  const vw = video?.videoWidth || 0;
  const vh = video?.videoHeight || 0;
  if (!vw || !vh) return null;
  const outW = width;
  const outH = Math.round(width * 0.75);
  const c = makeCanvas(outW, outH);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const scale = Math.max(outW / vw, outH / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  drawMirrored(ctx, video, (outW - dw) / 2, (outH - dh) / 2, dw, dh);
  return c.toDataURL('image/jpeg', quality);
}
