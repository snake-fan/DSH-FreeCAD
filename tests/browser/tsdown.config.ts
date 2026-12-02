import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { harness: 'harness.tsx' },
  platform: 'browser',
  format: 'esm',
  outDir: '../../.test-output/browser-harness',
  target: 'es2022',
  deps: { alwaysBundle: [/./] },
  clean: true,
  sourcemap: true,
});
