/**
 * tauri-tray.ts — 系统托盘 glue（允许 import `@tauri-apps/api`）。
 *
 * 把纯逻辑的 tray-model.ts 声明式模型递归翻译成 Tauri 原生菜单：
 * - check 项 → CheckMenuItem（勾选态来自 StageSettings）；
 * - submenu  → Submenu（搭话频率三档）；
 * - action   → MenuItem；separator → PredefinedMenuItem；
 * - 每个菜单项的 action 闭包捕获其稳定 id，点击后回调 main 的 onAction(id)，
 *   由 main 走 applyTrayAction 纯 reducer 产出完整 5 字段 settings 并回传后端。
 *
 * 菜单每次设置变更后整体重建并 tray.setMenu，保证勾选态与后端广播一致。
 * 图标优先用 defaultWindowIcon()（来自 tauri.conf 的 bundle.icon），取不到就不传 icon，
 * 不因此让托盘创建失败。本机无 cargo，本文件未编译/未运行。
 */

import { TrayIcon } from '@tauri-apps/api/tray';
import { CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu } from '@tauri-apps/api/menu';
import { defaultWindowIcon } from '@tauri-apps/api/app';
import type { StageSettings } from '@dsh-stage/protocol';

import { buildTrayModel, type TrayItem } from './tray-model';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface TrayHandle {
  /** 用最新设置重建菜单并替换。 */
  update(settings: StageSettings): Promise<void>;
  destroy(): Promise<void>;
}

export interface CreateTrayOptions {
  initialSettings: StageSettings;
  /** 点击任意菜单项的稳定 id（TRAY_IDS.*）。 */
  onAction: (id: string) => void;
  tooltip?: string;
  id?: string;
}

async function buildNativeItem(item: TrayItem, onAction: (id: string) => void): Promise<any> {
  if (item.kind === 'separator') {
    return PredefinedMenuItem.new({ item: 'Separator' });
  }
  if (item.kind === 'check') {
    return CheckMenuItem.new({
      id: item.id,
      text: item.label,
      checked: item.checked === true,
      enabled: item.enabled !== false,
      action: () => onAction(item.id),
    });
  }
  if (item.kind === 'submenu') {
    const children = await Promise.all((item.children ?? []).map((child) => buildNativeItem(child, onAction)));
    return Submenu.new({ id: item.id, text: item.label, items: children });
  }
  return MenuItem.new({
    id: item.id,
    text: item.label,
    enabled: item.enabled !== false,
    action: () => onAction(item.id),
  });
}

async function buildMenu(settings: StageSettings, onAction: (id: string) => void): Promise<Menu> {
  const model = buildTrayModel(settings);
  const items = await Promise.all(model.items.map((item) => buildNativeItem(item, onAction)));
  return Menu.new({ items });
}

export async function createTray(options: CreateTrayOptions): Promise<TrayHandle | null> {
  let tray: TrayIcon | null = null;
  try {
    const menu = await buildMenu(options.initialSettings, options.onAction);

    let icon: any = null;
    try {
      icon = await defaultWindowIcon();
    } catch {
      icon = null;
    }

    tray = await TrayIcon.new({
      id: options.id ?? 'dsh-stage-tray',
      menu,
      tooltip: options.tooltip ?? 'Prompt Players（Ctrl+Alt+Shift+P 清场）',
      ...(icon ? { icon } : {}),
    });

    return {
      async update(settings: StageSettings): Promise<void> {
        if (!tray) return;
        const nextMenu = await buildMenu(settings, options.onAction);
        await tray.setMenu(nextMenu);
      },
      async destroy(): Promise<void> {
        if (!tray) return;
        try {
          await tray.close();
        } catch {
          /* 已销毁则忽略 */
        }
        tray = null;
      },
    };
  } catch (err) {
    // 托盘创建失败（权限/平台/图标）不能拖垮窗口层；main 仍有窗口内清场按钮兜底。
    // eslint-disable-next-line no-console
    console.error('[stage-tray] create failed:', err);
    return null;
  }
}
