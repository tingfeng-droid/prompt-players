import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
// 白名单从 manifest 自动派生（单一真源，见下面 STAGE3D_ASSET_FILES 的说明）。
import { ACTOR3D_ASSETS } from './src/stage3d/manifest';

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
 *
 * ⚠️ **public/ 是被原样拷进 dist/ 的，而 dist/ 会被 Tauri 整个编进 exe。**
 * 2026-12-12 实测：`public/models/` 里堆了 54 个文件、共 320 MB
 * （`qwen_rig_full.fbx` 94.7 MB、`maid.glb` 77.7 MB、几十个 `claude_t*` / `qwen_*` 中间版本，
 * 绝大多数根本没有代码引用），导致 dist/ 375 MB、exe 从 13.9 MB 涨到 285 MB，
 * 最终 rustc 在把这么大的资源嵌进静态库时 `STATUS_STACK_BUFFER_OVERRUN (0xc0000409)` 崩溃。
 * 那不是 Rust 代码的问题，是**资源管理**的问题。
 *
 * ⇒ 正式构建只放**真正被代码引用**的模型（见 `STAGE3D_ASSET_FILES`），其余一律不拷。
 *   中间版本留在 `public/models/` 里给美术方用没问题，但不能进产物。
 *   谁要加新角色，把文件名加进下面那个集合即可（`src/stage3d/manifest.ts` 也登记一份）。
 */
const root = fileURLToPath(new URL('.', import.meta.url));

/**
 * 正式产物里需要的模型文件名（白名单口径：**不在列表里的一律不进 dist**）。
 *
 * ⚠️ **从 `src/stage3d/manifest.ts` 自动派生**（2026-12-13 改）。
 * 原来这里是手写的一份名单，注释还写着"改一处要改两处"——
 * 而这正是我踩过的坑：换了分件资产后忘了改白名单，
 * 结果构建产物里没有新文件 ⇒ 运行时 glb 404 ⇒ 角色整个不显示。
 * ⇒ 现在单一真源在 manifest.ts，这里自动读，不需要两处维护。
 *
 * 当前已交付：claude（1 号）、deepseek（2 号）。其余四个等交付了再加，
 * 别提前把中间版本塞进产物。
 */
const STAGE3D_ASSET_FILES: ReadonlySet<string> = new Set(
  Object.values(ACTOR3D_ASSETS)
    .filter((asset) => asset.ready)
    .flatMap((asset) => [
      asset.file.replace(/^models\//, ''),
      ...(asset.props ?? []).map((prop) => prop.file.replace(/^models\//, '')),
    ]),
);

/**
 * 构建期剔除 public 下不需要的文件。
 * 用 vite 的 `publicDir` 之外没有更细的钩子，所以在 `closeBundle` 阶段直接删 dist 里的多余文件。
 * 只删 dist，**不动 public/**（那是美术方的迭代目录，不能动）。
 */
function pruneUnusedModels() {
  return {
    name: 'dsh-prune-unused-models',
    apply: 'build' as const,
    closeBundle() {
      // 延迟 require，避免 ESM 顶部的 node:fs 在某些 vitest 场景下被打包
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('node:fs') as typeof import('node:fs');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const path = require('node:path') as typeof import('node:path');
      const modelsDir = path.join(root, 'dist', 'models');
      if (!fs.existsSync(modelsDir)) return;
      let removed = 0;
      let keptBytes = 0;
      for (const name of fs.readdirSync(modelsDir)) {
        const full = path.join(modelsDir, name);
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (STAGE3D_ASSET_FILES.has(name)) {
          keptBytes += stat.size;
          continue;
        }
        fs.unlinkSync(full);
        removed += 1;
      }
      // eslint-disable-next-line no-console
      console.info(
        `[prune-models] dist/models 保留 ${STAGE3D_ASSET_FILES.size} 个（${(keptBytes / 1e6).toFixed(1)} MB），` +
          `剔除 ${removed} 个未引用文件`,
      );
    },
  };
}

export default defineConfig({
  root,
  base: './',
  clearScreen: false,
  plugins: [pruneUnusedModels()],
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
    // 多页：正式舞台 index.html + 3D 试渲染与自检页（后者只用于验证，不进正式入口）
    rollupOptions: {
      input: {
        main: new URL('./index.html', import.meta.url).pathname,
        vrmdemo: new URL('./vrm-demo.html', import.meta.url).pathname,
        avatarlab: new URL('./avatar-lab.html', import.meta.url).pathname,
        chibitest: new URL('./chibi-test.html', import.meta.url).pathname,
        selfcheck: new URL('./stage3d-selfcheck.html', import.meta.url).pathname,
        calibrate: new URL('./stage3d-calibrate.html', import.meta.url).pathname,
      },
    },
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
