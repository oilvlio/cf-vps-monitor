import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
// @ts-expect-error Build helper is shared with the Node deployment entrypoint.
import { resolveAgentRepository } from '../scripts/repository.mjs';


function emitFaviconIco(): Plugin {
  return {
    name: 'emit-favicon-ico',
    closeBundle() {
      const outDir = resolve(process.cwd(), 'dist');
      const target = resolve(outDir, 'favicon.ico');
      if (existsSync(target)) return;
      const source = resolve(outDir, 'favicon-32x32.png');
      if (!existsSync(source)) return;
      try {
        const png = readFileSync(source);
        // Wrap 32x32 PNG in a minimal ICO container (6-byte ICONDIR + 16-byte ICONDIRENTRY).
        const header = Buffer.alloc(22);
        header.writeUInt16LE(0, 0);          // reserved
        header.writeUInt16LE(1, 2);          // type: icon
        header.writeUInt16LE(1, 4);          // image count
        header.writeUInt8(32, 6);            // width
        header.writeUInt8(32, 7);            // height
        header.writeUInt8(0, 8);             // color count
        header.writeUInt8(0, 9);             // reserved
        header.writeUInt16LE(1, 10);         // color planes
        header.writeUInt16LE(32, 12);        // bits per pixel
        header.writeUInt32LE(png.length, 14); // image size
        header.writeUInt32LE(22, 18);        // data offset
        writeFileSync(target, Buffer.concat([header, png]));
      } catch {
        copyFileSync(source, target);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), emitFaviconIco()],
  define: {
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __AGENT_REPOSITORY__: JSON.stringify(resolveAgentRepository(new URL('..', import.meta.url))),
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
