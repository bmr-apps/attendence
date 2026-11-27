// 브라우저 안에서만 도는 얼굴 인식 — @vladmandic/face-api (npm 으로 함께 빌드, 외부 CDN 없음)
// 모델 가중치는 public/models/ 에 두고 이 앱 주소(/attendence/models/)에서 직접 읽는다 (CSP: 'self').
// 저장하는 것은 128차원 특징 벡터뿐이고, 사진·영상은 서버로 보내지 않는다.
const MODELS_URL = new URL('models', new URL(import.meta.env.BASE_URL, location.origin)).href;

let api = null;
let loading = null;

export function modelsUrl() {
  return MODELS_URL;
}
export function isReady() {
  return Boolean(api);
}

/** 모델을 처음 한 번만 내려받아 준비한다. onProgress(문구) 로 진행을 알린다. */
export function ensureModels(onProgress = () => {}) {
  if (api) return Promise.resolve(api);
  if (loading) return loading;
  loading = (async () => {
    onProgress('얼굴 인식 코드 불러오는 중…');
    const mod = await import('@vladmandic/face-api');
    const fa = mod?.nets ? mod : mod?.default;
    if (!fa?.nets) throw new Error('얼굴 인식 라이브러리를 불러오지 못했습니다.');

    onProgress('연산 장치 준비 중…');
    // WASM 백엔드는 파일을 함께 배포하지 않으므로 등록을 빼 둔다(쓸데없는 404 방지). webgl → cpu 순서로 쓴다.
    try { fa.tf.removeBackend('wasm'); } catch { /* 등록돼 있지 않으면 무시 */ }
    try {
      await fa.tf.setBackend('webgl');
      await fa.tf.ready();
    } catch {
      try { await fa.tf.setBackend('cpu'); await fa.tf.ready(); } catch { /* 아래에서 확인 */ }
    }

    onProgress('얼굴 감지 모델 (작은 것) 내려받는 중…');
    await fa.nets.tinyFaceDetector.loadFromUri(MODELS_URL);
    onProgress('얼굴 위치 점 모델 내려받는 중…');
    await fa.nets.faceLandmark68TinyNet.loadFromUri(MODELS_URL);
    onProgress('얼굴 특징 모델 내려받는 중… (약 6MB, 처음 한 번만)');
    await fa.nets.faceRecognitionNet.loadFromUri(MODELS_URL);
    onProgress('준비 완료');
    api = fa;
    return fa;
  })().catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}

export function backendName() {
  try { return api?.tf.getBackend() ?? '-'; } catch { return '-'; }
}

/** 화면·영상·이미지에서 얼굴을 모두 찾아 128차원 특징 벡터까지 계산 */
export async function detect(input, { inputSize = 320, scoreThreshold = 0.45 } = {}) {
  const fa = await ensureModels();
  return fa.detectAllFaces(input, new fa.TinyFaceDetectorOptions({ inputSize, scoreThreshold }))
    .withFaceLandmarks(true)
    .withFaceDescriptors();
}

/** <video>/<img>/<canvas> 한 장에서 얼굴 하나의 벡터 (등록용, 더 촘촘하게) */
export async function detectOne(input) {
  const found = await detect(input, { inputSize: 512, scoreThreshold: 0.4 });
  if (!found.length) return null;
  // 가장 큰 얼굴을 고른다
  found.sort((a, b) => b.detection.box.width * b.detection.box.height - a.detection.box.width * a.detection.box.height);
  return found[0];
}

/** 저장된 face_descriptor(jsonb) → [Float32Array(128), …] (예전 형식의 128개 배열도 읽는다) */
export function vectorsOf(json) {
  if (!json) return [];
  const list = Array.isArray(json) ? json : json.vectors;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const v of list) {
    if (Array.isArray(v) && v.length === 128 && v.every((n) => typeof n === 'number' && Number.isFinite(n))) out.push(Float32Array.from(v));
  }
  return out;
}

export function packVectors(vectors) {
  return { v: 1, vectors: vectors.map((v) => Array.from(v, (n) => Math.round(n * 10000) / 10000)) };
}

/** 인식 대상 묶음 만들기: [{ id, name, vectors }] */
export function buildPool(students) {
  const pool = [];
  for (const s of students) {
    const vectors = vectorsOf(s.face_descriptor);
    if (vectors.length) pool.push({ id: s.id, classId: s.class_id, name: s.name, vectors });
  }
  return pool;
}

/** 가장 가까운 학생 (유클리드 거리). threshold 보다 멀면 null */
export function match(descriptor, pool, threshold = 0.55) {
  let best = null;
  for (const person of pool) {
    for (const vec of person.vectors) {
      const d = distance(descriptor, vec);
      if (!best || d < best.distance) best = { person, distance: d };
    }
  }
  if (!best || best.distance > threshold) return null;
  return { ...best, confidence: Math.max(0, Math.min(1, 1 - best.distance)) };
}

export function distance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

// ---------------- 카메라 ----------------
export async function startCamera(video, { facingMode = 'user' } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('이 브라우저에서는 카메라를 쓸 수 없습니다. https 주소인지 확인해 주세요.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => {});
  return stream;
}

export function stopCamera(video) {
  const stream = video?.srcObject;
  if (stream && typeof stream.getTracks === 'function') {
    for (const t of stream.getTracks()) t.stop();
  }
  if (video) video.srcObject = null;
}

/** 파일(사진) → <img> */
export function imageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('사진을 읽지 못했습니다.')); };
    img.src = url;
  });
}

/** 영상의 지금 화면을 canvas 로 (등록 촬영용) */
export function frameCanvas(video) {
  const w = video.videoWidth || 640;
  const h = video.videoHeight || 480;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').drawImage(video, 0, 0, w, h);
  return c;
}
