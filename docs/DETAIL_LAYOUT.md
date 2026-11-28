# 请求与响应的垂直、水平布局

依据用户在 2026-11-26 提供的两张 Proxyman Windows 截图补充对齐。

| 设置 | Request | Response | 流量表 |
| --- | --- | --- | --- |
| Vertical／垂直 | 详情区上半部分 | 详情区下半部分 | 两张参考图中均位于详情区上方 |
| Horizontal／水平 | 详情区左半部分 | 详情区右半部分 | 两张参考图中均位于详情区上方 |

Content Layout 决定 Request / Response 的相对位置；工具栏 Bottom Window / Right Window 决定整个详情区停靠在底部还是右侧。这两组设置独立，切换垂直、水平不会移动详情停靠位置。

代码原有的上下、左右方向已经与参考一致，本次主要补齐详情区的呈现：

- 每个分区始终显示 Request 或 Response 标题。
- 共享地址栏显示 HTTP 方法和响应码，方法位置不再显示 COMPLETE 等事务状态。
- 主要视图采用文字页签，选中项为蓝色。Cookies、Timing、Comment、Summary 等扩展视图放到“＋”菜单，已有功能仍可访问。
- Header 筛选和复制工具默认收起，从分区右端的筛选按钮打开；请求和响应筛选独立。
- 对齐地址栏、页签、Header 表头和行的高度；长值换行，各分区独立滚动。
- 设置中的说明明确写出“垂直：请求在上、响应在下；水平：请求在左、响应在右”。

## 实际效果

![垂直与水平详情布局](ui-detail-layout-2026-11-26/compare-layouts.png)

- [垂直完整窗口](ui-detail-layout-2026-11-26/vertical.png)
- [水平完整窗口](ui-detail-layout-2026-11-26/horizontal.png)
- [垂直标题区域对照](ui-detail-layout-2026-11-26/compare-vertical-top.png)
- [水平标题区域对照](ui-detail-layout-2026-11-26/compare-horizontal-top.png)

截图使用隔离的示例会话，域名为 `example.test`，长 Header 是用于换行验证的重复文本。用户参考图包含认证内容，仓库只保留不含 Header 值的标题区域裁切，没有复制完整参考图。

## 验证

已在运行的 Windows 应用中切换两种布局，确认两种情况下流量表均在上方，详情区内的 Request / Response 分别上下或左右排列。自动回归检查两区的实际位置、停靠位置不变、Header 独立筛选和滚动，以及扩展视图可访问。

类型检查、生产构建、578 项单元检查及 renderer 检查通过。5 套相关应用回归的最终结果通过：P0 UI、P1 UI、P2 UI、Review UI、SSL Defaults UI。视觉验收见[验收记录](../design-qa.md#请求响应布局补充验收2026-11-26)。
