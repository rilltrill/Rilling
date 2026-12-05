import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// A relative base lets the same build run from any path: https://<user>.github.io/<repo>/,
// a custom domain, or `vite preview` on localhost.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    target: 'es2022',
    sourcemap: true,
  },
  worker: {
    format: 'es',
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
