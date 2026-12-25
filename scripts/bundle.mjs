import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const tsRoot = dirname(require.resolve('typescript/package.json'));

// A versioned build must stand on its own when copied outside the checkout.
const output = 'release';
const lib = join(output, 'node_modules/typescript/lib');
// Remove only generated folders, because release/ can be a checkout of the published branch.
for (const folder of ['dist', 'node_modules/typescript']) {
  await rm(join(output, folder), { recursive: true, force: true });
}
await mkdir(lib, { recursive: true });
await mkdir(join(output, 'dist'), { recursive: true });
await copyFile('action.yml', join(output, 'action.yml'));
await writeFile(join(output, 'package.json'), '{"type":"module","private":true}\n');
for (const file of await readdir('dist')) {
  if (file.endsWith('.js')) await copyFile(join('dist', file), join(output, 'dist', file));
}
for (const file of ['package.json', 'LICENSE.txt', 'ThirdPartyNoticeText.txt']) {
  await copyFile(join(tsRoot, file), join(output, 'node_modules/typescript', file));
}
for (const file of await readdir(join(tsRoot, 'lib'))) {
  if (file === 'typescript.js' || /^lib.*\.d\.ts$/.test(file)) {
    await copyFile(join(tsRoot, 'lib', file), join(lib, file));
  }
}
console.log('Standalone action: ' + output);
