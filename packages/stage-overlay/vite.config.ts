import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * vite.config.ts — stage-overlay 前端打包配置（Tauri v2 的 webview 产物）。
 *
 * 约定：
 * - dev 端口固定 1420，与 src-tauri/tauri.conf.json 的 build.devUrl 对齐，strictPort 防止漂移；
 * - 产物输出到本包 dist/，对应 tauri.conf.json 的 build.frontendDist = "../dist"；
 * - 角色 PNG 走 URL 引用（actor-loader 解析），assetsInlineLimit 设为 0，
 *   保证 256×256 立绘不被内联成 base64、保持独立文件；
 * - target 取 chrome105：Windows WebView2（Edge）稳定支持的最低目标。
 * - 本包 package.json 是 "type": "module"，因此用 import.meta.url 求目录，不能用 __dirname。
 */
const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  base: './',
  clearScreen: false,
  // @dsh-stage/protocol 的 dist 是 tsc 的 CommonJS 产物（协议包要同时给 Node 后端用），
  // dev 模式必须让它走依赖预打包，否则浏览器原生 ESM 拿不到 ACTOR_IDS 这类命名导出。
  optimizeDeps: {
    include: ['@dsh-stage/protocol'],
  },
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: {
      // src-tauri 由 cargo 监听，vite 不用重复监听（也避免 Rust 产物触发前端重启）。
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    target: 'chrome105',
    outDir: 'dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    sourcemap: false,
    commonjsOptions: {
      // 生产构建同理会把 workspace 里的 CJS 协议包转成 ESM。
      include: [/protocol/, /node_modules/],
    },
  },
});
