/**
 * player/menu.ts — 角色右键菜单（纯 DOM，不用系统菜单）。
 *
 * 设计要点（用户明确要求：菜单和角色谁也不许挡住谁）：
 * 1. **侧栏式定位**：菜单贴在角色旁边——角色在右半屏就弹在左边，在左半屏就弹在右边；
 *    两边都放不下才退化成贴窗口边（420 宽的窗口里基本不会发生）。
 * 2. **不用二级浮层**：原来的子菜单是另一个浮块，会盖住主菜单、也容易盖住角色。
 *    改成就地"钻取"——点进去换一页，页面底部固定一条「← 返回」。
 * 3. 右键同一个角色 / 点空白 / 按 Esc / 右键菜单本身，都能收起。
 */

export type MenuItem =
  | { kind: 'item'; label: string; hint?: string; disabled?: boolean; onPick: () => void }
  /** 点进去换一页（代替二级菜单），`items` 用函数延迟求值，点开时才构造。 */
  | { kind: 'drill'; label: string; items: () => MenuItem[] }
  | { kind: 'sep' };

/** 角色的视口矩形（CSS px），菜单围绕它摆。 */
export interface MenuAnchor {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ContextMenu {
  readonly el: any;
  open(items: MenuItem[], anchor: MenuAnchor): void;
  /** 同一个键再按一次收起；刚被关掉的 150ms 内不再弹出（右键的 pointerdown 会先关一次）。 */
  toggle(items: MenuItem[], anchor: MenuAnchor): void;
  close(): void;
  isOpen(): boolean;
  destroy(): void;
}

const GAP_PX = 8;
const EDGE_PX = 4;

const MENU_CSS = `
.dsh-menu{position:fixed;z-index:2147483000;width:152px;max-height:300px;overflow-y:auto;overflow-x:hidden;
  padding:5px;border-radius:11px;background:rgba(255,255,255,.985);color:#22242c;font-size:12.5px;line-height:1.2;
  box-shadow:0 12px 30px rgba(0,0,0,.34),0 0 0 1px rgba(20,20,30,.09);pointer-events:auto;user-select:none;
  -webkit-user-select:none;scrollbar-width:thin;}
.dsh-menu[data-open="false"]{display:none;}
.dsh-menu-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 9px;border-radius:7px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.dsh-menu-item:hover{background:rgba(64,120,255,.12);}
.dsh-menu-item[data-disabled="true"]{opacity:.4;cursor:default;}
.dsh-menu-item[data-disabled="true"]:hover{background:transparent;}
.dsh-menu-arrow{opacity:.45;font-size:10px;flex:none;}
.dsh-menu-sep{height:1px;margin:4px 6px;background:rgba(20,20,30,.09);}
`;

let cssInjected = false;

function viewport(): { w: number; h: number } {
  const g: any = globalThis as any;
  return {
    w: Number(g.innerWidth) || 420,
    h: Number(g.innerHeight) || 400,
  };
}

function ensureCss(doc: any): void {
  if (cssInjected) return;
  if (doc.getElementById?.('dsh-menu-css')) {
    cssInjected = true;
    return;
  }
  const style = doc.createElement('style');
  style.id = 'dsh-menu-css';
  style.textContent = MENU_CSS;
  doc.head?.appendChild?.(style);
  cssInjected = true;
}

export function createContextMenu(doc: any): ContextMenu {
  ensureCss(doc);

  // 必须挂进 #dsh-stage-root（那一层 z-index 是 2147483647），挂 body 会永远压在角色下面。
  const hostRoot = doc.getElementById?.('dsh-stage-root') ?? doc.body ?? doc.documentElement;

  const el = doc.createElement('div');
  el.className = 'dsh-menu';
  el.dataset.open = 'false';
  el.dataset.stageHit = 'panel';
  (hostRoot ?? doc.body ?? doc.documentElement)?.appendChild?.(el);

  let open = false;
  let lastCloseAt = 0;
  let anchor: MenuAnchor | null = null;
  /** 钻取栈：每进一层存一份"上一页"的构造结果，返回时原样还原。 */
  let stack: MenuItem[][] = [];
  let current: MenuItem[] = [];

  function notifyWindow(isOpen: boolean): void {
    try {
      const Ctor = (globalThis as any).CustomEvent;
      if (typeof Ctor === 'function') {
        (globalThis as any).dispatchEvent?.(new Ctor('dsh-stage:menu', { detail: { open: isOpen } }));
      }
    } catch {
      /* ignore */
    }
  }

  const close = (): void => {
    if (open) lastCloseAt = Date.now();
    open = false;
    el.dataset.open = 'false';
    stack = [];
    notifyWindow(false);
  };

  /** 贴着角色摆：优先放到角色"背对屏幕边"的那一侧，两边都放不下才贴窗口边。 */
  function layout(): void {
    const w = el.offsetWidth || 152;
    const h = Math.min(el.offsetHeight || 160, 300);
    const vp = viewport();
    if (!anchor) {
      el.style.left = `${EDGE_PX}px`;
      el.style.top = `${EDGE_PX}px`;
      return;
    }
    const spaceLeft = anchor.left - GAP_PX - EDGE_PX;
    const spaceRight = vp.w - anchor.right - GAP_PX - EDGE_PX;

    let left: number;
    if (spaceLeft >= w) left = anchor.left - GAP_PX - w;
    else if (spaceRight >= w) left = anchor.right + GAP_PX;
    else left = spaceLeft >= spaceRight ? Math.max(EDGE_PX, anchor.left - GAP_PX - w) : Math.min(vp.w - w - EDGE_PX, anchor.right + GAP_PX);

    let top = (anchor.top + anchor.bottom) / 2 - h / 2;
    top = Math.min(Math.max(EDGE_PX, top), Math.max(EDGE_PX, vp.h - h - EDGE_PX));

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function drill(item: Extract<MenuItem, { kind: 'drill' }>): void {
    stack.push(current);
    current = [
      { kind: 'item', label: '← 返回', onPick: () => {
          const prev = stack.pop();
          if (prev) {
            current = prev;
            render(prev);
          }
        } },
      { kind: 'sep' },
      ...item.items(),
    ];
    render(current);
  }

  function render(items: MenuItem[]): void {
    el.innerHTML = '';
    current = items;
    for (const item of items) {
      if (item.kind === 'sep') {
        const sep = doc.createElement('div');
        sep.className = 'dsh-menu-sep';
        el.appendChild(sep);
        continue;
      }
      const row = doc.createElement('div');
      row.className = 'dsh-menu-item';
      row.dataset.stageHit = 'panel';
      const label = doc.createElement('span');
      label.textContent = item.label;
      row.appendChild(label);

      if (item.kind === 'drill') {
        const arrow = doc.createElement('span');
        arrow.className = 'dsh-menu-arrow';
        arrow.textContent = '▶';
        row.appendChild(arrow);
        row.addEventListener('click', (event: any) => {
          event?.stopPropagation?.();
          drill(item);
          layout();
        });
      } else {
        if (item.hint) {
          const hint = doc.createElement('span');
          hint.className = 'dsh-menu-arrow';
          hint.textContent = item.hint;
          row.appendChild(hint);
        }
        if (item.disabled) {
          row.dataset.disabled = 'true';
        } else {
          row.addEventListener('click', (event: any) => {
            event?.stopPropagation?.();
            try {
              item.onPick();
            } finally {
              // 「返回」是换了内容，不能关；其余动作点了就收
              if (open && item.label !== '← 返回') close();
            }
          });
        }
      }
      el.appendChild(row);
    }
    if (open) layout();
  }

  el.addEventListener('contextmenu', (event: any) => {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    close();
  });

  const onDocDown = (event: any): void => {
    if (!open) return;
    if (el.contains?.(event?.target)) return;
    close();
  };
  const onKey = (event: any): void => {
    if (event?.key === 'Escape') close();
  };
  doc.addEventListener('pointerdown', onDocDown, true);
  doc.addEventListener('keydown', onKey, true);

  return {
    el,
    open(items: MenuItem[], nextAnchor: MenuAnchor): void {
      anchor = nextAnchor;
      stack = [];
      render(items);
      el.dataset.open = 'true';
      open = true;
      layout();
      // 菜单开着的时候窗口必须能接收点击，否则点空白处（透明区域）关不掉菜单
      notifyWindow(true);
    },
    toggle(items: MenuItem[], nextAnchor: MenuAnchor): void {
      if (open) {
        close();
        return;
      }
      if (Date.now() - lastCloseAt < 150) return;
      this.open(items, nextAnchor);
    },
    close,
    isOpen: () => open,
    destroy(): void {
      close();
      doc.removeEventListener?.('pointerdown', onDocDown, true);
      doc.removeEventListener?.('keydown', onKey, true);
      try {
        el.parentNode?.removeChild?.(el);
      } catch {
        /* ignore */
      }
    },
  };
}
