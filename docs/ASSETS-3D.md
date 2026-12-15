# 3D 运行时素材台账

最后更新：2026-12-15

运行时实际加载哪些 GLB，以 [`packages/stage-overlay/src/stage3d/manifest.ts`](../packages/stage-overlay/src/stage3d/manifest.ts) 中的 `ACTOR3D_ASSETS` 为准。本文记录 0.2.0 随 Git 仓库跟踪、并可同步打入非商用 Release 素材包的 8 个运行时文件。

这些模型、道具和角色名称属于非官方二创素材，授权限制见 [ASSETS-LICENSE.md](ASSETS-LICENSE.md)；代码 MIT 不覆盖它们。

| 文件 | 字节数 | SHA-256 |
|---|---:|---|
| `claude11_v2.glb` | 5,936,188 | `bd10ca5938a0be92364b850f61cc7a53b06bcec3996412e4897835c90d476aac` |
| `ds_v10.glb` | 4,070,456 | `881bb5f0d263f7d86bc3ca0614f864548dccda1cfcdf827d514606841eec3766` |
| `gpt.glb` | 6,809,116 | `fb5d98a738409c6398efd53aa6c951e2ffb51977ff14a73850e96cecb3bc03a6` |
| `gem4_v2.glb` | 8,051,024 | `a50276592990449c871d630bcfea8d5ed753f3ffc56e64998e0f017265b6659d` |
| `qwen.glb` | 5,610,408 | `f5f67da18c78e66fadcd6c91fcfd008e1264d2cc18cbc7b49d4dedf5831ec800` |
| `fan_prop.glb` | 5,894,376 | `c5a9b2b83835786727114e80484cf0d1d80dfe43e8d5fa203d39ee1b228afb95` |
| `grok_v3.glb` | 7,068,032 | `52f17fd23963efba9c91193e435c996536cb8773e8c218f3024f4d8ce4249d94` |
| `axe_prop.glb` | 4,856,864 | `ffd20aa454764186395528c7c039e9082d1af73844a48da0f2b547241fae7c82` |

合计 48,296,464 字节（约 46.06 MiB）。

## 不进入素材包的内容

- `public/models/` 下的历史迭代 GLB、减面/重烘中间产物；
- VRM、FBX、贴图源文件、参考截图、绑骨参数和 Python 处理脚本；
- 仓库外的腾讯混元等服务密钥、账号配置和生成日志；
- `%APPDATA%\dsh-desktop-stage\` 下的用户设置、事实日志和运行日志。

需要复现素材包时，在仓库根执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pack-assets.ps1 -Version 0.2.0
```

产物位于 `dist-assets/prompt-players-assets-v0.2.0.zip`，包内保留 `packages/stage-overlay/...` 目录层级，并生成 `SHA256SUMS.txt`。该脚本只在本地打包，不会上传 Release。
