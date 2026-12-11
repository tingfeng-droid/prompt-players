# src/player — 时间轴播放器预留目录（本轮不实现）

ROUND2-CONTRACT §5.1：**时间轴播放器（按 beat 播放动作帧）由 MainAgent 实现，窗口层不做。**

本目录目前只有接口契约 [`contract.ts`](./contract.ts)，**没有任何播放器实现**。

## MainAgent 接着要做什么

1. 新建 `src/player/timeline-player.ts`（或任意文件），实现 `contract.ts` 里的 `StagePlayer`：
   `mount(container, host)` / `playScript(script)` / `clear()` / 可选 `setSettings` /
   `getHitTargets` / `destroy`。
2. 在 `src/main.ts` 的 `bootstrap({ player })` 注入你的实现即可，**不需要改窗口层**。
3. 角色素材用 `../stage/actor-loader.ts`（另一个子代理交付，窗口层不 import 它）：
   - 渲染尺寸冻结 `DEFAULT_RENDER_SIZE_PX = 110`，不要改；
   - 站位必须用 `beat.slot`（1 Claude / 2 DeepSeek / 3 GPT / 4 Gemini / 5 Qwen / 6 Grok），
     不要用 `cast` 数组下标；
   - 缺动作帧按「精确动作 → `IDLE_ACTION_OF[actor]` 待机帧 → 该角色第一个可用动作 → 占位」回退，绝不崩。
4. 渲染的角色/气泡/按钮要打 `data-stage-hit` / `data-actor` / `data-slot` / `data-target-id`
   标记（或实现 `getHitTargets()` 返回 CSS 矩形），窗口层的轮询穿透才能识别并放开点击。
5. 需要向后端发事件时用 `host.send(event)`，不要直接碰 WebSocket 或 Tauri 窗口 API。

详细字段与语义见 `contract.ts` 顶部注释与 `docs/FRONTEND.md`。
