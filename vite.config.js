import { defineConfig, loadEnv } from 'vite';

// 이 앱 주소: https://apps.bmrschool.net/attendence/  (GitHub Pages)
const BASE = '/attendence/';

// GitHub Pages 는 응답 헤더를 못 바꾸므로 보안 정책(CSP)을 meta 태그로 넣는다 (빌드할 때만).
// 다른 외부 주소(이미지, API 등)를 쓰려면 아래 목록에 그 주소를 더하세요.
const cspFor = (SB) => [
  // 배경 합성(MediaPipe)의 WASM 을 이 앱 주소에서 직접 컴파일하므로 'wasm-unsafe-eval' 이 필요하다
  "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self'", `img-src 'self' data: blob: ${SB}`, "font-src 'self' data:",
  `connect-src 'self' ${SB} ${SB.replace('https://', 'wss://')}`, "base-uri 'self'", "form-action 'self'", "object-src 'none'", "frame-src 'none'",
].join('; ');
const csp = (CSP) => ({
  name: 'csp-meta', apply: 'build',
  transformIndexHtml: (html) => html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${CSP}">\n<meta name="referrer" content="strict-origin-when-cross-origin">`),
});
// 한 페이지 앱(SPA): 없는 경로로 들어오면 GitHub Pages 가 404.html 을 준다.
// index.html → 404.html 복사는 빌드가 끝난 뒤 scripts/spa-404.mjs 가 한다 (npm run build).

export default defineConfig(({ mode, command }) => {
  const env = { ...loadEnv(mode, process.cwd(), 'VITE_'), ...process.env };
  const SB = String(env.VITE_SUPABASE_URL || 'https://psupfmarnyxontorftio.supabase.co').replace(/\/$/, '');
  if (command === 'build' && !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(SB)) throw new Error('VITE_SUPABASE_URL 형식이 다릅니다');
  return {
    base: BASE,
    plugins: [csp(cspFor(SB))],
    build: { target: 'es2022', sourcemap: false },
    server: { port: 5173 }, preview: { port: 4173 },
  };
});
