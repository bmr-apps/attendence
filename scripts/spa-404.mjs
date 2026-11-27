// 한 페이지 앱(SPA): 없는 경로로 들어오면 GitHub Pages 가 404.html 을 주므로 index.html 을 복사해 둔다.
// (Vite 8 에서는 closeBundle 훅이 파일 쓰기보다 먼저 불려서, 빌드가 끝난 뒤 이 스크립트로 복사한다)
import { copyFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const idx = resolve('dist/index.html');
if (!existsSync(idx)) {
  console.error('dist/index.html 이 없습니다. vite build 를 먼저 실행하세요.');
  process.exit(1);
}
copyFileSync(idx, resolve('dist/404.html'));
console.log('dist/404.html 복사 완료');
