/// <reference types="vite/client" />

/**
 * vite-env.d.ts — 补齐 Vite 在 `import.meta` 上的扩展类型。
 *
 * 本包 tsconfig 冻结为 `lib: ["ES2022"]` + `types: ["node"]`（不改它），
 * 因此 `import.meta.glob` 需要在这里显式声明，否则 tsc 报 TS2339。
 */
interface ImportMeta {
  glob<T = unknown>(
    pattern: string | string[],
    options?: {
      eager?: boolean;
      query?: string;
      import?: string;
      as?: string;
    },
  ): Record<string, T>;
  url: string;
}
