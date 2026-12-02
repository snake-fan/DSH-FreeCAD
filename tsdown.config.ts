import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: { index: 'packages/dsh-plugin/src/index.ts' },
    platform: 'node',
    format: 'esm',
    outDir: 'dist',
    clean: true,
    sourcemap: true,
  },
  {
    entry: { client: 'packages/client/src/index.tsx' },
    platform: 'neutral',
    inputOptions: { platform: 'browser' },
    target: 'es2022',
    format: 'cjs',
    outDir: 'dist',
    clean: false,
    sourcemap: true,
    // React and DSH services must retain host identity. Three.js is private UI code.
    deps: { alwaysBundle: [/^three(?:\/|$)/] },
  },
]);
