/** Prepare the already-declared EasyFloat dependency for HBuilderX local UTS compilation. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const file = new URL('../src/uni_modules/portable-pet-overlay/utssdk/app-android/libs/EasyFloat-2.0.4.aar', import.meta.url);
const checksum = 'ca3f8612ec64081cad9d637f7604c221e958be3d4d7f3b0b831220025a512602';
const valid = bytes => createHash('sha256').update(bytes).digest('hex') === checksum;
let existing;
try { existing = await readFile(file); } catch {}
if (existing && valid(existing)) {
  console.log('EasyFloat 2.0.4 本地依赖已就绪');
} else {
  const response = await fetch('https://jitpack.io/com/github/princekin-f/EasyFloat/2.0.4/EasyFloat-2.0.4.aar', { signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error(`原生依赖下载失败：HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!valid(bytes)) throw new Error('EasyFloat 依赖摘要不一致，未写入');
  await mkdir(new URL('.', file), { recursive: true });
  await writeFile(file, bytes);
  console.log('EasyFloat 2.0.4 本地依赖准备完成');
}
