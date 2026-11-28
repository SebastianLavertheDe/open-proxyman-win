# 设置页与 Proxyman Windows 的完整对照

2026-11-26。依据用户提供的 9 张图片，以及本机 Proxyman Windows 26.3.0 的实际设置窗口。除截图中的页面外，补查了 General、Appearance、Advanced 的滚动内容，以及 Workspace、Products；同时检查项目额外的 Platform、Menu 入口。

**后续调整：按用户要求，已从设置导航和设置搜索中移除 Workspace、Products 两页。更新地址保留在 Advanced；下面关于两页的原版比较作为本次审计记录保留，它们不再属于当前设置对齐的待办项。**

2026-11-28 后续调整：GitHub 授权/Gist 发布和 Workspace 登录/在线分享功能已整体移除，包括设置、Tools 中的管理入口及菜单。下文相关对照为历史记录，不代表当前功能或待办。

此前仅凭 General 的主要结构便把整个设置页视为“已对齐”，结论不成立。本文件覆盖该结论；当前不能宣称全部设置页与原版一致。

## 共性差异与本轮修正

| 项目 | 原来的问题 | 本轮处理 |
| --- | --- | --- |
| 页面骨架 | 侧栏宽度未包含内边距，实际比原版宽；内容区域变窄 | 统一 border-box，标准窗口侧栏总宽 220，顶部栏高 54，主体 970 × 720 |
| 分区标题 | 标题挂在单条复选框内部，跟着控件缩进；每个选项都可能产生新标题 | 独立 section，标题和概述从内容左缘开始；选项统一使用标签、控件双列 |
| 表单对齐 | 标签左对齐、控件位置不一致；空标签按钮跑到左边 | 标签右对齐，控件列统一；空标签行也保留列位 |
| 边框 | 把已经是 CSS 颜色的 `--border` 再套入 hsl，声明失效 | 设置页改用有效的 `--line`，恢复输入框、返回按钮、卡片和分隔线 |
| 字体 | CJK 回退未明确，中文和英文呈现不稳定；部分侧栏名称没有翻译 | 明确 SF Pro 与微软雅黑 UI 回退；限制 SF Pro 字符范围，补齐设置页中文文案 |
| 字号和节奏 | 按钮偏小，辅助文字、标签、标题缺乏一致规则 | 普通标签和控件 13、辅助说明 12、顶部标题 15；主要输入和按钮高 32 |
| 复选项 | 文字与勾选框分离，点击文字不能切换 | 整项使用 label，保留原来的保存逻辑和默认值 |
| 导航滚动 | 换页可能继承上一页滚动位置 | 页面切换重置内容滚动，侧栏和顶部导航固定 |
| 恢复操作 | 每行右边都有“恢复”，挤占控件和说明宽度 | 移除每行的恢复按钮；高级页保留一处明确的恢复默认值操作 |

字体不仅检查了 CSS 声明：隔离应用的实际字体报告显示，英文标签使用 **SF Pro Text**，中文“通用”使用 **Microsoft YaHei UI**。字号和字形并非像素级复刻；中文与英文也不应直接用文本宽度判断一致。

## 逐页结论

| 页面 | 原版结构 | 项目现状、本轮处理与剩余差异 |
| --- | --- | --- |
| General | 布局、截断；代理启动项；证书 | 修正双列和分隔，保留真正的上下／左右切换。证书来自当前项目自己的 CA，名称、日期、信任状态不同是实际数据差异；证书操作可访问。额外的会话默认项保留在后面。 |
| Appearance | Language；Editor defaults；App theme | 编辑器选项顺序和分组重排，主题改为并排可选卡片。保留系统主题、自定义字体、列表字号、列显示及初始正文页签。原版的 PRO 限制不适用于当前项目；主题示例和图标外形仍有差别。 |
| Privacy | Analytics；Crash reporting；Privacy Policy | 修正左缘标题、整行复选及说明层次。保留当前项目的自建报告端点和默认关闭的统计选项；不复制原版已勾选状态，也不把当前项目的报告送往 Proxyman。 |
| MCP | 服务状态；Claude Code / Codex / Manual 配置；脱敏；说明 | **功能缺口，未对齐**。项目只有部分 CLI 配置格式相关代码，没有可启动的 MCP 服务；目前没有此入口。不能用没有服务支撑的启用按钮或配置命令冒充实现。 |
| GitHub | Authorization；Publishing；可见性、脱敏、发布后动作、访问管理 | 改为同样的分区及双列结构，私有在前、公开在后。保留现有访问令牌授权方式，因此比原版多一个令牌输入框。发布脱敏说明保留对正文需另行检查的提示。未登录或发布真实数据。 |
| Tools | Copy and export；Debugging；Map Local | 按原版重排三组，恢复 Headers、timeout、path 和 delay 的标签位置。当前响应延迟保留数值毫秒输入，原版为预设选项；路径使用当前配置，不复制参考图中的用户目录。 |
| Workspace | 左侧团队登录卡；右侧功能卡 | **仍有明显内容和版式差异**。当前接入兼容的自建工作区服务，需要服务地址和令牌。修正表单挤在一行的问题，但未复制原版商业账号、套餐及功能宣传卡。 |
| Products | 平台产品入口；Device MCP、TCP Viewer、TinyShield 等产品卡 | **页面内容未对齐**。当前仍是 Update Manifest 输入项，不能把它算作同一产品页；更新地址还在 Advanced 中重复出现。这属于待处理的信息架构问题。 |
| Proxy | 出口代理概述；总开关卡；连接配置卡；说明卡 | 重做三张卡片，主机与端口同行、认证字段成组、禁用状态可见。保留 Save：此表单先编辑再保存。协议使用互斥单选，对应当前模型仅支持一个出口代理协议，不能照搬原版两个独立复选框。 |
| Advanced | System proxy；App updates；Time format；Miscellaneous | 恢复四个主要分区及原版顺序，补齐分区概述；Behavior、Clock、Notifications 回到左侧标签列。网络访问、正文限制、ADB、更新地址等额外选项保留在后面。 |
| Platform / Menu | 原版没有对应侧栏页 | 项目扩展入口仍在，导致侧栏长度与原版不同。保留现有证书、导出等功能；是否归并到 General、Advanced、Tools，需要作为信息架构后续处理，不能视作完全对齐。 |

## 对照证据

所有仓库截图都只保留设置弹窗区域，不包含背景抓包内容。原版和项目各裁取 970 × 720 像素，不通过拉伸把不同排版伪装成一致。截图时的窗口大小与用户截图的显示密度不同，判断使用同一密度的本机窗口参考。运行时的端口、信任状态、开关默认值和服务地址可能不同。

- [General 对照](ui-settings-2026-11-26/compare-general.png)
- [Advanced 对照](ui-settings-2026-11-26/compare-advanced.png)
- [Tools 对照](ui-settings-2026-11-26/compare-tools.png)
- [Appearance 对照](ui-settings-2026-11-26/compare-appearance.png)
- [Privacy 对照](ui-settings-2026-11-26/compare-privacy.png)
- [GitHub 对照](ui-settings-2026-11-26/compare-github.png)
- [Proxy 对照](ui-settings-2026-11-26/compare-proxy.png)
- [字体及控件局部对照](ui-settings-2026-11-26/compare-typography-controls.png)
- [较窄窗口](ui-settings-2026-11-26/final-narrow.png)
- [中文文字局部](ui-settings-2026-11-26/zh-typography-detail.png)
- 原版额外页面：[MCP](ui-settings-2026-11-26/reference-mcp.png)、[Workspace](ui-settings-2026-11-26/reference-workspace.png)、[Products](ui-settings-2026-11-26/reference-products.png)。

## 验证及验收边界

本轮保留已有设置的数据模型、隐私默认值、GitHub 授权逻辑和代理保存逻辑；没有连接真实工作区、授权 GitHub 或修改原版的代理与证书设置。视觉预览采用临时用户目录和合成请求。

类型检查、生产构建和 578 项单元检查通过；设置相关的 P0 UI、P1 UI、P2 UI、Review UI、SSL Defaults UI 回归通过。P0 增加了分区顺序、标题左缘、标签右对齐、侧栏宽度、顶部栏高度，以及中文实际字体检查。

**当前结论：逐页比较和共性排版修正已完成；整个 Settings 的一比一对齐尚未完成。** MCP 和其余扩展导航仍有差异；Workspace、Products 已按用户要求从设置中移除。它们不属于可忽略的 P3 微调；不得再用测试通过替代完整 UI 一致性验收。
