import { defineConfig } from 'vitest/config';
import { readFileSync } from 'node:fs';
import { localComponentConfigKey } from './src/assemblies/default-config';
import { packVisualStyles } from './scripts/pack-visual-styles';

export default defineConfig({
  define: {
    __RMD_V3_WASM__: JSON.stringify(readFileSync(new URL('./compiler-v3/prebuilt.wasm', import.meta.url)).toString('base64')),
    __RMD_DEFAULT_COMPONENT_KEY__: JSON.stringify(localComponentConfigKey()),
  },
  plugins: [packVisualStyles()], test: { include: ['tests/**/*.test.{ts,tsx}'], testTimeout: 30_000 } });
