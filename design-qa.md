# Proxyman Windows UI 对齐验收

> 设置页完整复查（2026-11-26）：此前 General 单页检查不足以证明整个 Settings 已对齐。当前结论见本文件末尾及 docs/SETTINGS_UI_COMPARISON.md。

日期：2026-11-26。验收范围：差异报告 D01–D25 中的主要桌面结构、导航和现有功能呈现。

## 证据与比较条件

**Source visual truth**：`docs/ui-comparison-2026-11-25/02-proxyman-overview.png`、`04-proxyman-settings.png`、`05-proxyman-compose.png`、`06-proxyman-map-local.png`、`07-proxyman-command.png`；来源为实机 Proxyman Windows 26.3.0。

**Implementation screenshots**：`docs/ui-alignment-2026-11-26/01-overview.png` 至 `08-settings-narrow.png`。通过实际运行的 Electron 窗口采集。

| 条件 | 原版 | 当前实现 |
| --- | --- | --- |
| 完整截图像素 | 2463 × 1344 | 2552 × 1384 |
| 较窄窗口 | 没有对应参考截图 | 1280 × 1392 |
| 内容 | 原版现有会话，录制中 | 当前项目现有会话，Paused |
| 设置 | General、浅色 | General、浅色 |
| Compose | Header、无响应 | Header、示例草稿、无响应 |
| Map Local | 空规则表 | 空规则表 |
| 命令面板 | 无搜索词、设备入口优先 | 无搜索词、设备入口优先 |

原生窗口截图包含标题栏和边框；没有独立测量浏览器 CSS viewport 或 deviceScaleFactor，不把原生窗口像素当作 CSS 视口。未修改系统显示缩放。完整对照将两端分别等比缩至 1000 像素宽；Settings 各裁取 970 × 720 像素，不缩放。命令面板裁取约 740 像素宽的主体；其他局部按各自内容区域裁切、等比缩放，不拉伸图像。不同会话数值、数据曲线、证书安装状态和用户面板配置不算 UI 缺陷。

完整与局部证据均将两端放在同一张图片中；左为原版，右为当前实现：

- [Overview 全景](docs/ui-alignment-2026-11-26/compare-overview.png)、[指标和图表局部](docs/ui-alignment-2026-11-26/compare-overview-detail.png)
- [设置窗口局部](docs/ui-alignment-2026-11-26/compare-settings.png)
- [Compose 全景](docs/ui-alignment-2026-11-26/compare-compose.png)、[编辑区局部](docs/ui-alignment-2026-11-26/compare-compose-detail.png)
- [规则窗口局部](docs/ui-alignment-2026-11-26/compare-map-local.png)
- [命令面板局部](docs/ui-alignment-2026-11-26/compare-commands.png)

## 发现与修复历史

| 轮次 | 发现、影响和等级 | 修复 | 修复后证据 |
| --- | --- | --- | --- |
| 对齐前 | P1：Overview 切换筛选后仍停留图表；双重选中；空列表出现 1/0。P2：Overview 缺少五项指标、图表过窄；Compose 为模态框；设置结构和命令卡片不同 | 统一退出 Overview 的入口；按可见选择统计；重排五个主要页面 | 原始差异见 `docs/PROXYMAN_UI_COMPARISON.md`，结果见本文件全景和局部图 |
| 第一轮 | P2：General 留白过多，证书操作落到首屏下方；命令卡片偏高，首屏密度低于参考 | 压缩 General 行距和分隔；去掉重复按钮标签；命令面板采用 border-box，缩小卡片间距和内边距 | [旧设置对照](docs/ui-alignment-2026-11-26/iteration-1-settings.png) → [最终设置](docs/ui-alignment-2026-11-26/compare-settings.png)；[旧命令对照](docs/ui-alignment-2026-11-26/iteration-1-commands.png) → [最终命令](docs/ui-alignment-2026-11-26/compare-commands.png) |
| 第一轮 | P2：Overview 纵轴数值缺失、状态码缺少占比；来源图标为通用符号；慢请求路径过长 | 增加数值轴、分类堆叠与占比；复用进程图标；路径摘要只显示 pathname | [第一轮](docs/ui-alignment-2026-11-26/iteration-1-overview.png) → [最终局部](docs/ui-alignment-2026-11-26/compare-overview-detail.png)；原图 `01-overview.png` |
| 第一轮 | P2：Map Local 启用开关出现在底部；操作分散；表头和条纹过弱 | 开关置顶；操作集中为底部一行；增强表头、条纹和列表面积 | [第一轮](docs/ui-alignment-2026-11-26/iteration-1-map-local.png) → [最终规则窗口](docs/ui-alignment-2026-11-26/compare-map-local.png) |
| 功能复查 | P1：底部 KB/MB/GB 单位对应错误；Raw 编辑无请求头时不能稳定往返；跨工作区 URL 快捷键缺少焦点 | 修正单位；独立 Raw 解析、序列化；发送使用当前 Raw 内容；活动 Compose 处理 URL 焦点 | 底部原图、578 项单元检查、真实本地请求回归 |
| 最终复查 | 未发现本轮范围内仍需修复的 P0/P1/P2 项 | 复查上列页面和较窄窗口 | 最终对照图、`07-overview-narrow.png`、`08-settings-narrow.png` |

## 五项视觉表面

| 项目 | 判断 |
| --- | --- |
| 字体和排版 | 沿用项目 SF Pro / SF Mono 字体声明及系统回退；标题、指标、表头和辅助文字形成层级。长域名截断、说明换行、设置搜索与导航可读。没有测量字形栅格化误差，不宣称字体像素一致。 |
| 间距和布局 | 五指标＋图表网格、970 × 720 设置主体、全工作区 Compose、大规则表格和卡片命令列表已落实。1280 像素宽窗口下图表换行，设置搜索、关闭、导航和证书操作可见。 |
| 颜色和 token | 保留浅灰背景、白色卡片、蓝色导航、橙色设置复选框和彩色分类图标。成功、失败、进行中颜色有对应语义；实际证书与代理状态决定颜色。少量色值及边框强度仍有 P3 差异。 |
| 图像及图标质量 | 快捷入口由 emoji 改为 Fluent 图标；进程图标使用应用现有真实图像；无生成图片。开源产品图标、证书图标与 No Selection 文本为明确保留项，未用手绘插画冒充原版素材。 |
| 文案和内容 | 指标与占比来自真实数据，长会话时长能显示天/小时；查询参数从慢请求摘要收起。保留开源版名称、即时应用说明、扩展设置与功能入口。无购买、试用或未实现 MCP 的占位入口。 |

## 交互与自动检查

- 实机：Overview → Pinned 后进入流量表并显示 0 row selected；Compose 返回同一草稿后 URL 和 Query 保留；命令收藏可以切换；搜索 Map Local 后可用 Enter 打开；较窄窗口的 Overview 与设置可访问。
- 单元：578 项通过，含选择计数、方法匹配、Overview 大会话统计、Raw 请求边界。
- 应用回归：34 个套件的最终结果均通过；本地请求验证 Ctrl+Enter 只发送一次、Raw 方法/请求头/中文正文、重定向和取消；文件夹验证重新打开后保留及移除空文件夹。
- renderer 检查通过：16 个规则窗口挂载；20 个媒体 Blob URL 全部释放；100 次详情变化没有触发列表/选择订阅重绘；详情请求单并发。
- 当前开发应用输出未发现新 renderer 错误；隔离 UI 回归的最终错误列表为空。已有 DevTools Autofill 协议提示不作为应用错误。
- 置顶设置验证保存值及调用 Electron API；离屏测试未证明真实桌面窗口的置顶效果。深色新页面、读屏、完整键盘巡航和所有中文长文案未做完整视觉验收。

## 保留差异与后续精修

以下为 P3 或明确的产品边界，不属于未完成的 P0/P1/P2 修复：

- OpenProxyman 品牌和 OPEN SOURCE 标记；不复制商业授权、登录、试用与购买界面。
- 未实现 MCP 的入口不展示；保留项目已有 Platform、Menu 和辅助调试功能。
- 图标使用统一的 Fluent 系列，证书使用标准证书图标；No Selection 保留文字指引。没有复制商业版插画或证书缩略图。
- 继续尊重用户列顺序和详情布局；不是通过重置偏好得到相同截图。
- 原版来源流量条细分为上传/下载、慢请求彩色耗时标记，本次仍用总流量条和文字耗时。后续可继续精修这些小元素。
- Map Local 是一级文件夹，规则匹配顺序与显示顺序一致；跨文件夹移动会移动到目标文件夹最后一条规则后，编辑窗口明确说明。
- Share 复制 Markdown 摘要；不增加外部发布渠道。

## 验收清单

- [x] 修复 D24 / D25 导航与选择状态。
- [x] 对齐 Overview、Settings、Compose、Map Local、命令面板的主要结构。
- [x] 完整图与可读局部图合并比较，并保留迭代证据。
- [x] 较窄桌面窗口复查。
- [x] 类型、构建、单元、应用及 renderer 检查。
- [x] 明确保留的产品差异和测试边界。

previous result: superseded for Settings scope

## 请求响应布局补充验收（2026-11-26）

用户新增两张原版截图，明确 Vertical 是 Request 在上、Response 在下；Horizontal 是 Request 在左、Response 在右。两张图都把整个详情区放在流量表下方。原代码方向正确，本轮补齐与截图有差异的详情标题、页签、方法徽标和 Header 工具。

Source visual truth 为用户附件 `codex-clipboard-490bd905-b1a8-429d-90bc-1747c68bb69b.png`、`codex-clipboard-d389a958-a184-4ce9-a049-cdf4da7f66f5.png`。两张输入均为 3690 × 2015 像素；为避免保存认证信息，只裁取共享地址栏、Request / Response 标题、Key / Value 表头作为仓库参考，未保留 Header 值。参考裁切按 2/3 等比缩小，对照当前 2460 × 1340 的原生窗口截图；不将原生图像尺寸当作 CSS 视口。

Implementation screenshots：`docs/ui-detail-layout-2026-11-26/vertical.png` 与 `horizontal.png`。均为实机 Electron 窗口，使用独立示例配置和相同的 24 条示例请求；侧栏宽 400、底部详情高 700。两种状态由设置页真实切换，整个详情区停靠位置保持不变。

同图对照：[垂直标题](docs/ui-detail-layout-2026-11-26/compare-vertical-top.png)、[水平标题](docs/ui-detail-layout-2026-11-26/compare-horizontal-top.png)；[完整详情区的两种排列](docs/ui-detail-layout-2026-11-26/compare-layouts.png)。完整原生实现截图保留流量表、详情分区与滚动上下文；参考裁切保留原版控件和字体，不复制敏感数据。

发现与修复：

- P2：原详情区缺少 Request / Response 固定标题，事务状态占据 HTTP 方法位置。现已增加标题、真实 HTTP 方法徽标和共享 URL 行。
- P2：原页签是小尺寸填色按钮，低频视图与 Header 筛选占据常驻空间。现调整为主要文字页签与“＋”菜单，Header 工具由右端按钮展开。
- P2：长 Header 占用空间时，需要确保两个分区仍受各自高度约束。现补齐 min-height / overflow 约束，回归检查两个分区的位置、筛选独立及滚动独立。
- 最终并排比较未发现本次范围内仍需处理的 P0/P1/P2。保留项为不同示例内容、已有客户端名称，以及筛选图标外形与轻微边框颜色差异（P3）。

五项视觉表面：字体沿用 SF Pro / SF Mono，标题与正文层级、页签字号已比较；布局按共享地址栏与上下／左右等分组织；颜色沿用蓝色选中、HTTP 方法和状态语义；使用 Fluent Add / Filter 图标，无新增栅格图像或自绘替代素材；文案明确布局方向，低频功能保持可访问。

实际检查覆盖垂直和水平切换、方法与响应码、Header 长值换行。自动检查覆盖分区位置、底部停靠不变、筛选独立、长值滚动和 Comment 扩展视图；本轮类型、构建、578 项单元、renderer 检查通过。P0 UI、P1 UI、P2 UI、SSL Defaults UI 通过；Review UI 在显式选中两侧 Header 后复跑通过，最终错误列表为空。测试接受 1 像素内的分区边缘浮点误差，仍明确检查真实的上下／左右位置与分区尺寸。详见[详情布局说明](docs/DETAIL_LAYOUT.md)。

previous result: superseded for Settings scope


## 2026-11-26 设置页完整复查（覆盖此前设置页结论）

此前只检查 General 就判断整个设置窗口通过，范围不足。本轮实际打开本机原版全部设置分类，补看滚动内容，并逐页检查项目现有页面；详细发现及代码处理见 [完整设置对照](docs/SETTINGS_UI_COMPARISON.md)。

| 等级 | 发现 | 本轮处理 / 当前状态 |
| --- | --- | --- |
| P1 | 分区标题错误缩进、行分组和信息顺序不一致 | 已修正：独立分区、概述、标签列和控件列；Advanced 四个主要分区顺序与原版一致。 |
| P2 | 侧栏内容宽度叠加内边距；边框颜色引用无效 | 已修正：220 总宽，54 顶栏，border-box，使用有效的颜色。 |
| P2 | Appearance 选项间距使主题卡片明显下移，主题卡片横向收缩 | 已修正：选项组局部紧凑排列、恢复完整两列卡片宽度；保留现有功能。 |
| P2 | 中文回退不明确，部分名称未翻译 | 已修正并检查实际字体：Microsoft YaHei UI；英文 SF Pro Text。辅助说明为 12，控件 13，页标题 15。未声称栅格化像素一致。 |
| P2 | 工作区表单和扩展菜单操作在同一行挤压或溢出 | 已修正布局：字段独立成行，宽操作组换行。 |
| P1 | 原版 MCP 页在当前项目缺失 | 未实现；没有以假开关或无效配置命令替代。 |
| P1 | Products 当前内容为更新地址，与原版产品资源页面完全不同 | 未完成，明确列入后续信息架构工作。 |
| P2 | Workspace 内容及主要区域比例不同；额外导航页影响侧栏长度 | 表单可用性已修正，仍未按原版团队登录和功能卡布局实现；扩展项归并尚未处理。 |

比较条件：原版原生窗口截图约 2443 × 1250，项目约 2460 × 1340；均裁取实际设置主体 970 × 720，左右并排，不拉伸。设备缩放未改；CSS 窗口尺寸和原生截图像素分别记录，不把两者视为同一概念。标准布局回归实测侧栏 220、顶栏 54、标签右对齐，四个标题位于相同左缘。原版现有会话与项目合成会话的数据、证书状态、代理开关不同，未为匹配截图改变隐私或网络默认值。

五项视觉表面复查：

- 字体：核对标题、标签、辅助文字和中英文实际字体；保留长说明自然换行。字体检查通过后，未用 CSS 字体名称冒充实际字形检查。
- 布局：全窗口、顶部及滚动后内容分别比较；确认固定导航、独立内容滚动、双列对齐。General 证书按钮可见。不能把缺失 MCP、Products 和 Workspace 结构差异列为 P3。
- 颜色：设置为浅灰内容与侧栏、橙色选择状态、白色输入；修复失效边框变量。状态颜色依据实际启用和信任状态。
- 图像和图标：使用 Fluent 图标，证书为标准图标；主题卡片是可操作的 UI 示例，未复制原版商业宣传插画。图标形状和主题示例仍有差别，已披露。
- 文案：补齐分区概述和中文导航；授权、脱敏、自建工作区与报告端点按实际行为描述。没有把 PRO 限制加入现有开放功能。

证据目录：`docs/ui-settings-2026-11-26/`，包含原版、当前页面、第一轮截图、配对全图、局部和中英文字体检查。类型检查、生产构建、578 项单元与五个相关 UI 套件通过；最后的纯排版调整另复跑相关界面套件。两个依赖运行中 App 监听 9090 的手动网络测试未运行，本轮不将其计为通过。

本次逐页比较与已描述修正可以审查，但“全部设置页一比一对齐”不予通过。剩余主要项为 MCP 服务、Products 页面内容、Workspace 卡片结构与导航归并；本结论不推翻其他已验证的详情布局工作。

后续按用户要求移除了 Settings 的 Workspace、Products 页面及搜索结果；它们不再作为本次设置对齐的未完成项。其他原版差异仍以完整对照文档为准。

final result: blocked
