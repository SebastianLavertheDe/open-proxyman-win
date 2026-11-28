# OpenProxyman 与 Proxyman Windows UI 差异对比

对比日期：2026 年 11 月 25 日。当前项目：OpenProxyman 0.1.0 开发模式；参照：本机运行的 **Proxyman Windows 26.3.0**。

后续进展：2026 年 11 月 26 日已按本报告实施主要 UI 对齐，见[实现记录与最终截图](UI_ALIGNMENT.md)及[视觉验收](../design-qa.md)。本文保留对齐前的观察和截图。

当前项目已经具备相近的菜单、侧栏、流量表和网络工具入口，但主要工作区的组织方式仍有明显差别。最影响使用的是 Overview 与侧栏筛选没有同步退出，以及筛选后选择计数出现 `1/0`。视觉上差距最大的区域是 Overview、Settings、Compose 和命令面板。建议先修复导航与选择状态，再对齐这四个高频界面。

## 1 对比范围与判定方式

本次直接操作两个 Windows 应用并截图，不以 macOS 界面或旧截图作为原版依据。原版版本号见[版本截图](ui-comparison-2026-11-25/03-proxyman-about.png)。

| 项目 | 本次条件 |
| --- | --- |
| 当前项目 | `npm run dev`，主界面显示监听 127.0.0.1:9090、Paused |
| 原版 | Windows 26.3.0，Trial Version，主界面显示监听 127.0.0.1:9091、Recording |
| 外观 | 两端均为浅色，保留已有用户配置 |
| 截图 | 当前应用约 2552 × 1384；原版约 2463 × 1344，来自同一台电脑 |
| 数据 | 两端各自的现有会话；请求数量、峰值、耗时、证书信任状态不作为产品差异 |
| 输出 | 14 张有效原始截图、7 张并排对比图；并排图左侧为当前项目，右侧为原版 |

并排图仅做裁切和等比缩放，便于观察结构；不据此给出像素级误差或相似度百分比。设置、规则窗口与命令面板采用局部裁切，其完整上下文保留在原图中。截图中的鼠标光晕和窗口外悬浮工具不计入应用设计。

编号表示对比步骤，差异条目使用 D01–D25。优先级定义：**P1** 为影响任务理解或导航正确性的问题；**P2** 为高频工作区的结构与交互差异；**P3** 为视觉精修。标为“定位差异”的条目需要产品选择，不应直接照搬商业版。

## 2 总览结论

| 步骤 | 对比界面或操作 | 当前状态 | 主要差异 |
| --- | --- | --- | --- |
| 1 | 主工作区与空列表 | 框架接近，细节待对齐 | 工具栏按钮、表头顺序、空列表样式和字体密度不同 |
| 2 | Overview | 差异较大 | 缺少顶部五项指标，图表集中在一行，图形与信息层级简化 |
| 3 | Settings → General | 可访问，结构差异较大 | 导航分组、控件形式、内容顺序和证书卡片不同 |
| 4 | Compose 空白请求 | 可访问，交互模型不同 | 当前为模态弹窗，原版为工作区标签页 |
| 5 | Tools → Map Local | 可访问，管理界面不同 | 当前表格较矮、操作外露；原版以大表格和底部操作栏为主 |
| 6 | 工具栏 → 命令面板 | 可访问，呈现差异较大 | 当前为紧凑文字列表，原版为带图标、标签与收藏入口的卡片列表 |
| 7 | Overview → Pinned | 存在明确问题 | 当前侧栏改变但主区仍为 Overview；原版切换到筛选后的流量表 |

### 已经接近的部分

- 顶部菜单序列已经一致：Proxyman、File、View、Tools、Diff、Scripting、Certificate、Setup、Help。
- 两端都使用“工具栏＋来源侧栏＋流量表＋详情面板”的主结构，并提供布局开关。
- HTTP、HTTPS、WebSocket、JSON、Form、XML 等内容筛选入口基本对应。
- 两端都有 Overview、Pinned、Saved、Apps、Domains，以及底部 Clear、Filter、Auto Select 入口。
- 两端都有 Compose、Map Local、Settings、命令面板等主要入口；“入口存在”不等于内部 UI 已对齐。

## 3 分界面差异

### 步骤 1 主工作区与空列表

![主工作区空列表对比](ui-comparison-2026-11-25/compare-table.png)

左图通过临时隐藏详情面板展示完整表头；右图保留原版底部详情面板。因此面板在右侧还是底部、表格占多少高度，均属于此次配置差异，不直接判为缺陷。

| 编号 | 当前项目 | Proxyman Windows 26.3.0 | 影响与处理 |
| --- | --- | --- | --- |
| D01 | 录制、Compose、清空等按钮以较小的无底色图标呈现，整条工具栏更紧凑 | 主要图标有浅灰矩形底板，按钮边界更清楚 | P3：统一图标光学大小、按钮背景、间距和点击区域 |
| D02 | 此次可见表头为 SSL、Status Icon、ID、URL……；状态图标标题被挤成 `Statu` | 状态点列无文字标题，随后为 ID、URL……；SSL 在 Response 后 | P2：为首次使用确定列顺序；状态点列使用图标或空标题，避免文字硬裁切。列顺序可配置，不能把这次排列当作唯一默认值 |
| D03 | 无匹配数据时为白色区域，显示 `No matching requests. Change or reset your filters.` | 空列表仍显示斑马纹行，详情区显示插画和 No Selection | P3：明确空列表的视觉策略。当前的原因提示更直接，可以保留；是否保留斑马纹取决于还原目标 |
| D04 | 当前截图中的表头、辅助文本和部分按钮文字更小，信息显得更细碎 | 原版表头与常用控件的文字更突出 | P3：以相同显示缩放和字号设置补做校准，再统一字号、字重与行高；本次不推断字体文件缺失 |
| D05 | 主菜单、状态文字仍大量显示 Proxyman，右上角为 OPEN SOURCE | 商业版显示 TRIAL VERSION，并有工作区登录入口 | 定位差异：开源标识应保留；建议统一 OpenProxyman 名称。无需为了外观一致增加试用、购买或登录按钮 |

### 步骤 2 Overview

![Overview 对比](ui-comparison-2026-11-25/compare-overview.png)

| 编号 | 当前项目 | Proxyman Windows 26.3.0 | 影响与处理 |
| --- | --- | --- | --- |
| D06 | 标题下只有请求总数，右上角为 PAUSED | 标题区有图标、Live 标识、捕获开始时间与经过时长，并有 Share 入口 | P2：增加会话时间上下文和报告入口；Live/Paused 的值来自运行状态，本次只比较呈现位置与信息量 |
| D07 | 直接进入图表，没有独立的总览指标行 | 顶部五张指标卡：Requests、Data Transferred、Errors、Average Duration、Apps，并带进行中数量、上传下载、P95、域名数等辅助数据 | P2：优先补齐指标行，让用户先看到会话规模与异常概况 |
| D08 | 七张图表及添加入口挤在同一行，单卡较窄，剩余垂直空间较多 | 指标行下方为较大的图表网格，Slowest Requests 与 Add Chart 自然进入下一行 | P2：提高图表最小宽度并按可用空间换行；避免通过继续缩小文字容纳更多列 |
| D09 | 图表标题以文字为主；请求图缺少原版那样清晰的纵轴数值，带宽以细线为主 | 彩色标题图标、数值摘要、轴标与网格更完整，带宽图有面积填充 | P2：统一标题、图例、轴标和绘图区的层次。两端会话数据不同，不评价曲线本身是否一致 |
| D10 | Top Apps / Top Domains 主要是名称、横条与流量；Slowest Requests 为紧凑方法和耗时行 | 应用图标、请求数量、占比、上传下载细分更丰富；慢请求有状态码和耗时强调 | P2：在不堆叠过多文字的前提下补充图标、数量、占比及可点击入口 |

源码对应：`OverviewTab.tsx` 直接从标题进入图表；`OverviewTab.css` 使用 `repeat(auto-fill, minmax(240px, 1fr))`，绘图区高度为 96px。这与本次出现大量窄卡片的现象吻合。修订时应同时调整结构与尺寸，而不只是换颜色。

### 步骤 3 Settings 与 General

![Settings 对比](ui-comparison-2026-11-25/compare-settings.png)

| 编号 | 当前项目 | Proxyman Windows 26.3.0 | 影响与处理 |
| --- | --- | --- | --- |
| D11 | 外层 Settings 标题占一行；左侧主要为文字分类，App 分组和 General 子项同时有选中底色 | 右侧顶栏显示当前页面 General，并排列前进、后退和关闭；左侧使用分类图标及清晰分组 | P2：将页面标题与导航动作合并在右侧顶栏，减少双重选中样式 |
| D12 | General 首屏顺序为 Certificate → Layout → Proxy，Truncation Style 接近底部，需要向下查找 | Layout → Truncation Style → Port / 启动开关 → HTTP/2 → 高级代理 → Certificate | P2：按高频操作重排 General；不能只把分类名改成一样 |
| D13 | Content Layout 使用下拉框，布尔项使用开关；左侧长标签换行后与控件分离较远 | Content Layout 使用纵向单选按钮，布尔项使用复选框并紧邻说明文字 | P2：若追求还原，应统一为原版控件形式与对齐关系；否则要保持当前体系内部一致 |
| D14 | Search Settings 文本挤在搜索框左侧并换行；左侧底部导航文字在此窗口中有裁切 | 搜索框以搜索图标和占位文字呈现；前后导航在右侧顶部，无底部文字拥挤 | P1：先解决搜索标签和底部导航的可读性，再做外观精修 |
| D15 | 证书区域是文本卡片，Certificate 标题重复，主体直接显示 CN 字符串 | 有证书缩略图、名称、有效期、图标与颜色状态，操作集中在卡片下方 | P3：精简标题，突出证书名称、有效期及信任状态。两端是否已安装证书是配置状态，不是 UI 功能差异 |

原版默认可见导航包括 App、Integrations、Proxyman 三组，含 MCP、GitHub、Tools、Workspace、Products 等入口。当前截图中 Integrations 未展开，因此**不据此断言对应集成功能缺失**；本条只确认默认可见的信息架构不同。

### 步骤 4 Compose

![Compose 对比](ui-comparison-2026-11-25/compare-compose.png)

| 编号 | 当前项目 | Proxyman Windows 26.3.0 | 影响与处理 |
| --- | --- | --- | --- |
| D16 | 打开居中的 Compose 模态弹窗，遮住主工作区，编辑面积受弹窗宽度限制 | 新建 Compose 工作区标签，可与 Proxyman 主标签来回切换，编辑器占满可用区域 | P2：这是主要交互模型差异。建议纳入已有工作区标签体系，支持保留编辑上下文 |
| D17 | URL 行中同时摆放超时、History、Template、More；复制代码按钮另外占一行；Headers 和 Body 上下排列 | URL 行突出地址与 Send；左侧以 Header、Query、Body、Raw 页签组织请求，Template 与 History 放在底部，右侧为 Response | P2：明确“编辑请求”和“辅助动作”的层级，为正文编辑留出面积 |

当前源码 `ComposeWindow.tsx` 通过 `ModalWindow` 渲染，宽度参数为 980；现有 `WorkspaceTabBar.tsx` 已有标签容器，可用于承接工作区级工具。此处是改造方向，尚未修改实现。原版的请求编辑、历史和并排响应定位亦见[官方 Windows 产品页](https://proxyman.com/windows)。

### 步骤 5 Map Local

![Map Local 对比](ui-comparison-2026-11-25/compare-map-local.png)

| 编号 | 当前项目 | Proxyman Windows 26.3.0 | 影响与处理 |
| --- | --- | --- | --- |
| D18 | 空规则表格较矮；筛选、快捷键说明、临时文件、导入导出和规则测试占据多行 | 规则表格占弹窗主体，底部集中放快捷键、增删、New Folder、帮助、Filter、More | P2：先给规则列表稳定的可视空间，再把低频操作收进 More |
| D19 | 可见列为 Name、Map from、Match、Local Path、Type | 当前原版可见列为 Name、Method、Matching Rule、Map from，支持横向滚动 | P2：核对规则模型与列定义的映射；不要只修改表头文字，也不据可见区域断言原版没有其他列 |
| D20 | 使用 `+ Add Rule` 文字按钮，主界面没有原版同位置的 New Folder 入口 | 底部为加减按钮、New Folder 与帮助入口，规则管理的层级结构更明显 | P2：需要明确是否支持规则文件夹。当前截图只能确认入口不同，未验证嵌套规则行为 |

当前常驻的 Test rules、Create temporary file 等入口也可能提高调试效率，不必全部移除；可以作为开源版增强项，放到次级区域。两端 Enable Map Local Tool 的勾选值不同来自现有配置，本次没有切换该开关。

### 步骤 6 命令面板

![命令面板对比](ui-comparison-2026-11-25/compare-command.png)

| 编号 | 当前项目 | Proxyman Windows 26.3.0 | 影响与处理 |
| --- | --- | --- | --- |
| D21 | 有 Welcome to Proxyman 标题；命令为紧凑两行文字列表 | 搜索框直接位于顶部；命令为独立浅灰卡片，包含彩色图标、描述和标签 | P2：对齐卡片层次、图标和间距；是否显示 Welcome 应与首次使用状态关联 |
| D22 | 当前默认首项是 Access Control，随后 Active Breakpoints、Add Comment 等，偏向按名称排列 | 原版当前首屏优先显示 iOS、Android、Terminal、NodeJS 等设备与环境入口 | P2：选择符合任务的默认排序，并明确最近使用与收藏排序规则；本次未重置原版偏好，不将其首项认定为所有安装的固定默认值 |
| D23 | 可见命令项没有原版那样的单项收藏星标和标签；顶部仅有一组分类按钮 | 每项右侧有星标，条目底部有 iOS、Backend、Debugging Tools 等标签 | P3：增加可扫描的类别与收藏入口，长说明允许适度换行；再验证键盘选择与搜索行为 |

### 步骤 7 Overview 切换 Pinned

![相同导航操作的结果对比](ui-comparison-2026-11-25/compare-navigation.png)

**D24，P1：侧栏与主区域不一致。**

复现步骤：

1. 在当前项目点击 Overview，主区域显示图表。
2. 点击 Pinned。
3. 左侧 Pinned 变为选中，但主区域仍显示 Overview 和全会话图表。
4. 原版执行同样操作后，主区域立即切换到 Pinned 对应的流量表，本次为空列表。

代码也支持此结论：`Sidebar.tsx` 中 Overview 发出 `show-overview` 事件；Pinned、Saved、All Traffic 和来源节点主要修改 `trafficStore.filter`，没有同步清除 `App.tsx` 中的 `activeOverview`。此外，Overview 和 All Traffic 的 `active` 条件相同，会在无来源筛选时同时显示选中底色。截图中的双重选中不是单纯的颜色偏差。

建议用统一的工作区视图状态管理导航，避免同时依赖独立布尔值与筛选值。选择 Pinned、Saved、All Traffic、App 或 Domain 时，应同步进入流量视图；侧栏选中项只表示当前视图。

**D25，P1：选择计数与筛选结果冲突。**

当前已选择一条请求，再切到没有匹配结果的 Pinned 后，底部显示 `1/0 rows selected`；原版对应空列表显示 `0 row selected`。这使用户无法判断是否有可操作请求。当前还会保留被筛选隐藏的详情，并显示提示；是否保留详情可以由产品决定，但应把“隐藏的已选请求”和“当前列表中可操作的选择”分别表达。

验收时至少覆盖“先选请求 → 打开 Overview → Pinned”“Overview → Saved”“Overview → All Traffic”“Overview → App / Domain”四类路径，确保主区域、选中态、详情和底部计数同步。

## 4 建议实施顺序

| 顺序 | 工作项 | 对应差异 | 验收标准 |
| --- | --- | --- | --- |
| 1 | 统一导航与选择状态 | D24、D25 | Overview 可正常退出；侧栏只高亮当前目标；空列表不再显示 1/0 |
| 2 | 修复设置窗口可读性 | D14 | 搜索标签、前后导航和关闭入口完整可见，缩小窗口后仍可访问 |
| 3 | 重排 Overview | D06–D10 | 顶部指标与图表分层；宽屏不把所有图表压成一排；缩窄后自然换行 |
| 4 | 将 Compose 纳入工作区标签 | D16、D17 | 可切换回流量页并保留编辑内容；编辑与响应区域有足够空间 |
| 5 | 对齐设置与规则管理结构 | D11–D13、D15、D18–D20 | 设置分组、表单顺序、列表高度和操作位置形成统一规则 |
| 6 | 精修工具栏、命令面板和文字密度 | D01–D04、D21–D23 | 图标、字号、边界、选中态和标签一致；窄列无硬裁切 |
| 7 | 统一开源产品身份 | D05 | 名称与 OPEN SOURCE 标识一致，无需复制商业版授权界面 |

### 对应代码位置

| 区域 | 主要文件 |
| --- | --- |
| 主视图与导航状态 | [App.tsx](../src/renderer/src/App.tsx)、[Sidebar.tsx](../src/renderer/src/components/Sidebar.tsx)、[LiveTrafficViews.tsx](../src/renderer/src/components/LiveTrafficViews.tsx) |
| 侧栏视觉 | [Sidebar.css](../src/renderer/src/components/Sidebar.css)；目前快速入口使用 emoji，与原版统一图标样式不同 |
| 顶部与底部控件 | [Toolbar.css](../src/renderer/src/components/Toolbar.css)、[BottomNavBar.tsx](../src/renderer/src/components/BottomNavBar.tsx)、[SystemBar.tsx](../src/renderer/src/components/SystemBar.tsx) |
| 表格与详情 | [TrafficTable.tsx](../src/renderer/src/components/TrafficTable.tsx)、[TrafficTable.css](../src/renderer/src/components/TrafficTable.css)、[DetailPane.tsx](../src/renderer/src/components/DetailPane.tsx) |
| Overview | [OverviewTab.tsx](../src/renderer/src/components/OverviewTab.tsx)、[OverviewTab.css](../src/renderer/src/components/OverviewTab.css) |
| Settings | [SettingsWindow.tsx](../src/renderer/src/components/SettingsWindow.tsx)、[SettingsWindow.css](../src/renderer/src/components/SettingsWindow.css) |
| Compose 与工作区 | [ComposeWindow.tsx](../src/renderer/src/components/ComposeWindow.tsx)、[ComposeWindow.css](../src/renderer/src/components/ComposeWindow.css)、[WorkspaceTabBar.tsx](../src/renderer/src/components/WorkspaceTabBar.tsx) |
| Map Local 与规则 | [规则组件目录](../src/renderer/src/components/rules) |
| 命令面板 | [CommandPalette.tsx](../src/renderer/src/components/CommandPalette.tsx)、[CommandPalette.css](../src/renderer/src/components/CommandPalette.css) |
| 全局文字与主题 | [global.css](../src/renderer/src/theme/global.css) |

## 5 可访问性与对比边界

本次可见的可访问性风险集中在较小的辅助文字、低对比度说明、表头硬裁切、搜索标签换行和设置底部导航裁切。建议检查这些区域的文字对比度、键盘焦点、可点击面积，以及窗口缩小后的可达性。截图不能证明读屏和完整键盘操作符合要求；本次也没有进行 WCAG 合规结论或精确对比度测量。

以下内容不纳入已确认差异：深色主题、中文本地化、所有快捷键、菜单的全部子项、脚本编辑器、断点编辑、WebSocket / gRPC 数据展示，以及每一种正文预览格式。请求详情的左右或上下布局可配置，本次没有用同一份脱敏会话逐项对齐，因此不把初始面板位置或页签数量直接认定为功能缺失。

原版官方页面列出自定义预览页签、横纵布局、多标签和 Map Local 等能力，可作为下一轮范围参考；具体 Windows UI 仍应以对应版本实机为准。[Proxyman Windows 官方页面](https://proxyman.com/windows)

这次只新增对比文档与截图，没有修改应用源码、添加规则、发送 Compose 请求或安装证书。当前项目已返回全部流量视图，调试应用继续运行。

## 6 截图索引

| 证据 | 当前项目原图 | 原版原图 | 并排图 |
| --- | --- | --- | --- |
| Overview | [当前](ui-comparison-2026-11-25/02-current-overview.png) | [原版](ui-comparison-2026-11-25/02-proxyman-overview.png) | [对照](ui-comparison-2026-11-25/compare-overview.png) |
| Settings | [当前](ui-comparison-2026-11-25/04-current-settings.png) | [原版](ui-comparison-2026-11-25/04-proxyman-settings.png) | [对照](ui-comparison-2026-11-25/compare-settings.png) |
| Compose | [当前](ui-comparison-2026-11-25/05-current-compose.png) | [原版](ui-comparison-2026-11-25/05-proxyman-compose.png) | [对照](ui-comparison-2026-11-25/compare-compose.png) |
| Map Local | [当前](ui-comparison-2026-11-25/06-current-map-local.png) | [原版](ui-comparison-2026-11-25/06-proxyman-map-local.png) | [对照](ui-comparison-2026-11-25/compare-map-local.png) |
| 命令面板 | [当前](ui-comparison-2026-11-25/07-current-command.png) | [原版](ui-comparison-2026-11-25/07-proxyman-command.png) | [对照](ui-comparison-2026-11-25/compare-command.png) |
| Overview → Pinned | [当前](ui-comparison-2026-11-25/08-current-pinned.png) | [原版](ui-comparison-2026-11-25/08-proxyman-pinned.png) | [对照](ui-comparison-2026-11-25/compare-navigation.png) |
| 空列表 | [当前](ui-comparison-2026-11-25/09-current-table.png) | [原版](ui-comparison-2026-11-25/08-proxyman-pinned.png) | [对照](ui-comparison-2026-11-25/compare-table.png) |

全部有效原图的[缩略图索引](ui-comparison-2026-11-25/evidence-contact-sheet.png)可用于快速查找。
