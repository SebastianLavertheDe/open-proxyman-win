# Proxyman UI 对齐记录

日期：2026-11-26。参照版本：Proxyman Windows 26.3.0。范围来自[差异对比文档](PROXYMAN_UI_COMPARISON.md)的 D01–D25。

用户补充的请求／响应垂直、水平截图已继续落实，见[详情布局补充](DETAIL_LAYOUT.md)。

本次已落实主要界面结构与导航修复：Overview 指标和图表网格、Settings 导航及表单、Compose 工作区、Map Local 规则列表、命令面板，以及筛选后的选中计数。调试应用继续运行，可直接查看。

## 对齐结果

| 原差异 | 本次实现 | 保留差异 |
| --- | --- | --- |
| D01–D04 工具栏、表格与密度 | 增加工具按钮底板；放大图标和表头；状态点列移除被截断的标题；压缩请求行高；空列表保留斑马纹 | 保留用户已有列顺序与面板布局；No Selection 使用文字说明，未复制原版插画 |
| D05 产品名称 | 主菜单和监听状态改为 OpenProxyman，保留 OPEN SOURCE | 不增加试用、购买、商业账号入口；部分兼容菜单及帮助文字仍沿用 Proxyman 名称 |
| D06–D08 Overview 结构 | 标题图标、Live/Paused、开始时间、经过时长、Share；五张指标卡；宽屏五列图表，窄窗口自动换行 | Share 将摘要复制为 Markdown；不新增外部上传渠道 |
| D09 图表 | 请求数纵轴、图例及网格；带宽面积图和上传下载摘要；状态码堆叠占比 | 使用覆盖会话的 60 个自适应时间桶，最短 5 秒；历史会话的横轴范围与原版短会话不同 |
| D10 来源与慢请求 | 应用真实图标及名称、请求数量、流量占比；点击来源进入筛选；慢请求增加状态码并截去摘要中的查询参数 | 来源流量条仍显示总量；慢请求没有照搬原版的彩色耗时下划线 |
| D11–D14 Settings | App / Integrations / OpenProxyman 三组导航常显；单项高亮；页面标题、前后和关闭集中在顶部；搜索框可完整显示；General 按布局、截断、代理、证书排列；单选和复选框紧邻说明 | 保留 Platform、Menu 等已有设置；没有添加未实现的 MCP 入口 |
| D15 证书 | 标准证书图标、名称、有效期和真实信任状态；操作集中排列 | 使用 Fluent 证书图标，未复制商业版证书缩略图 |
| D16–D17 Compose | 独立工作区标签；切换保留草稿；Header / Query / Body / Raw 页签；左右请求和响应；辅助操作移至底部；URL 和 Send 独立成行 | 保留超时、重定向和代码复制等已有功能；草稿保留范围为当前运行会话 |
| D18–D20 Map Local | 扩大表格、增强斑马纹；启用开关置顶；底部集中操作；导入导出进入 More；规则测试折叠；新增 Method 和一级文件夹 | 规则仍按显示顺序执行；未增加嵌套文件夹、整组启停或拖放分组 |
| D21–D23 命令面板 | 顶部搜索、彩色图标卡片、条目标签和收藏星标；设备和环境入口优先；收藏优先排序并持久保存 | 图标统一使用 Fluent；没有逐项复制商业版图标配色 |
| D24 导航 | Overview → Pinned / Saved / All Traffic / App / Domain 同步进入流量视图；Overview 与 All Traffic 不再同时高亮 | 隐藏的请求详情可继续保留 |
| D25 选择计数 | 底部按当前筛选结果统计选中请求；无匹配列表显示 0 row selected | 筛选隐藏的选择不再计入底部数字 |

## 截图对照

下列对照图左侧为 Proxyman 26.3.0，右侧为本次实现。原版来自 11 月 25 日的实机截图；本次截图为 11 月 26 日开发应用。两端数据、录制状态、证书状态和用户布局不同，不用于推算相似度百分比。

- [Overview 完整对照](ui-alignment-2026-11-26/compare-overview.png)、[指标和图表局部](ui-alignment-2026-11-26/compare-overview-detail.png)
- [Settings 对照](ui-alignment-2026-11-26/compare-settings.png)
- [Compose 对照](ui-alignment-2026-11-26/compare-compose.png)、[请求编辑局部](ui-alignment-2026-11-26/compare-compose-detail.png)
- [Map Local 对照](ui-alignment-2026-11-26/compare-map-local.png)
- [命令面板对照](ui-alignment-2026-11-26/compare-commands.png)
- [Overview → Pinned 验证](ui-alignment-2026-11-26/06-pinned.png)
- [1280 像素宽概览](ui-alignment-2026-11-26/07-overview-narrow.png)、[1280 像素宽设置](ui-alignment-2026-11-26/08-settings-narrow.png)

## 验证

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过 |
| `npm run test:unit` | 34 个文件，578 项通过 |
| `npm run test:e2e` | 34 套件通过，0 失败；[验证记录](ui-alignment-2026-11-26/validation.md) |
| `npm run test:perf:ui` | 通过；16 种规则窗口挂载、资源释放、详情订阅隔离与单请求节流检查通过 |
| Windows 实际界面 | 已检查五个主要页面、收藏切换、查询参数显示、Compose 草稿返回、Overview → Pinned、1280 像素宽窗口 |

新增回归覆盖可见选择计数、Map Local 方法匹配、Overview 指标及大会话计数、Raw 请求解析。应用回归也覆盖编辑 Raw 后发送方法、请求头和中文正文，以及文件夹重新打开后保留、移除空文件夹。

回归脚本已同步 OpenProxyman 菜单名称、设置复选框、布局单选按钮和常显导航。置顶设置在离屏测试窗口中通过“保存值＋实际调用 Electron setAlwaysOnTop”验证；未将离屏窗口的置顶回读作为桌面效果结论。实际检查未向外部发送 Compose 示例请求；自动网络检查使用隔离配置及本地测试服务。

本轮以 Windows 浅色桌面为视觉验收范围。深色下的主要流量状态有既有自动检查；没有据此宣称所有新页面已完成深色、读屏或完整中文排版验收。

## 代码与状态

- 主视图和选择：`App.tsx`、`Sidebar.tsx`、`LiveTrafficViews.tsx`、`store/traffic.ts`。
- 主要界面：`OverviewTab`、`SettingsWindow`、`ComposeWindow`、`CommandPalette` 与各自样式。
- 规则：`MappingEditors.tsx`、`RulesShell.tsx`、`RulesWindow`；`protocol.ts` 增加可选的 method / folder，旧规则仍默认匹配全部方法。
- 通用处理：复用 `AppIcon.tsx`，Raw 格式处理位于 `utils/composeRaw.ts`。
- 新增依赖：`@fluentui/react-icons`，同时更新锁文件。

实现前的 renderer 和依赖清单备份位于 `C:\Users\say\AppData\Local\Temp\openproxyman-ui-before-20261125-230548`。本目录没有 Git 元数据，本次没有提交或推送。

更详细的视觉检查及迭代证据见[design-qa.md](../design-qa.md)。


## 设置页补充复查（2026-11-26）

此前 General 单页的通过结论不足以覆盖整个 Settings。最新 [逐页设置对照](SETTINGS_UI_COMPARISON.md) 记录了完整检查、修改、并排截图和待处理差异。已修正分区模型、双列表单、字体回退、颜色边框、主要页面顺序和固定导航；MCP、Products、Workspace 与扩展导航仍未全部对齐，不能再视为完整验收通过。当前设置页完整视觉验收见根目录 design-qa.md 的最后一节。

后续按用户要求移除了 Settings 中的 Workspace、Products 导航及其搜索结果；Advanced 中的更新地址保持可访问。
