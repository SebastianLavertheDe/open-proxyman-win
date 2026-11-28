# OpenProxyman 与 Proxyman Windows 功能差异核查

> **开发更新（2026-11-27）：**已围绕 F01—F22 接入实现与回归测试。第 1—9 节保留修改前的核查基线，不能继续视为当前未实现清单。当前实现、使用入口、测试结果及尚待实机验收的边界见 [功能差异开发记录](FUNCTIONAL_IMPLEMENTATION.md) 与第 10 节。

核查完成日期：2026-11-27。项目：`D:\work\open-proxyman-win`，磁盘源码版本字段 `0.1.0`。参照：本机安装的 **Proxyman for Windows 26.3.0**。本文排除会员、价格、许可证激活及付费数量限制。

## 1. 结论

当前项目已经具备常见抓包、HTTPS 解密、HTTP/2、WebSocket、映射、断点、脚本、过滤、Compose、HAR 和证书等主体能力。剩余差距主要集中在 **AI 自动化、原版脚本与文件兼容、工具组合、专用预览和设备自动配置**。

本次归纳出 **22 组差异**，其中既有缺失功能，也有同名功能的部分实现和行为差异；这个数字是本次核查的发现数量，不代表原版全部功能的完整分母。尤其不能把“有相同菜单”直接判定为行为一致。

建议优先处理：脚本 JSON 写回与大整数保真、CLI/GUI 导出一致性、规则配置迁移、GraphQL 匹配和 MCP。对于 AI 创作与接口调试，OpenAI 流式内容合并也有较高使用价值。

## 2. 核查方法与证据边界

### 对象与方法

| 项目 | 本次实际执行 |
| --- | --- |
| 原版身份 | 读取安装包 `resources/app.asar` 的 package.json，确认 26.3.0；计算 ASAR 与相关成员 SHA-256 |
| REA | 按用户指定的 reverse-engineer-anything / REA 流程，使用本机已有 REA CLI 6.10.1 分析 ASAR；未安装新工具、未修改 MCP 注册 |
| REA 选定源码 | `package.json`、`dist/main/main.js`、`dist/main/preload.js` |
| 原版补充证据 | 从同一 ASAR 直接读取主进程和 renderer 成员，检查功能入口、处理函数及数据转换；核对仓库既有解包副本的哈希一致性 |
| 项目证据 | 检查当前 `src/`、CLI、相关测试与文档；另保存源码文件哈希快照 |
| 行为验证 | 直接调用当前源码构建的 CLI handler、RulesEngine、ScriptRunnerCore，运行 7 项合成数据探针 |
| 官方资料 | 核对 Windows 更新日志及相关官方功能文档；平台结论优先采用本机 Windows 包 |

REA 证据 ID：`ev_f4de9ea4f77eb89d5c85cd58153ab25224ca0f9a9aae8992b2cc798b8677952d`。

ASAR SHA-256：`76ec9e4d49628853ca1ba7916e2623071f34db588e10d8f89610ba3745b61e65`。

**覆盖限制：**REA 完成了包身份和所选来源的分析输出，但主 bundle 的 member-mutation 分析触及 524288 个 alias states 的资源限制，Electron/语义图为部分覆盖；另有 288 个相关文件未纳入 REA 源码分析。因此，REA 图中没有发现某项内容不能作为“功能不存在”的证明。下文原版语义结论还结合了直接读取的包内代码，且均不等同于逐项运行原版后的实测。

本次未对原版执行完整端到端验收，未修改系统代理或证书信任，未接入真实手机，未使用用户账号、真实抓包或外部分享服务。文中的“实测”仅指明确列出的项目合成数据探针。

### 状态与优先级

- **缺失**：当前源码和入口核查未见相应实现。
- **部分实现**：主体存在，但某个子能力或工作流未接通。
- **行为差异**：双方均有能力，执行语义、认证或文件结构不同。
- **P1**：影响常见调试、数据保真或迁移，建议优先处理；**P2**：主要影响特定工作流或使用便利性。这里的优先级不表示已经完成安全严重性评估。

## 3. 修改前差异总表（审计基线）

| 编号 | 功能 | Proxyman Windows 26.3.0 | 当前项目 | 状态 / 优先级 |
| --- | --- | --- | --- | --- |
| F01 | MCP 与 AI 控制 | 包含 MCP 桥接和处理流量、规则、断点、Compose 等命令 | 有本地 CLI HTTP 服务与部分命令；没有 MCP stdio 桥接、工具发现与对应设置入口 | 缺失 / P1 |
| F02 | 无界面后台运行 | `--headless` 分支支持后台运行，并与 MCP 生命周期配合 | 启动路径创建窗口和托盘；自动启动引擎的测试环境变量不等于 headless | 缺失 / P1 |
| F03 | GraphQL 与方法匹配 | 多种调试规则可结合 HTTP 方法和 GraphQL QueryName | Breakpoint 有 QueryName；Map Local/Remote、脚本等没有统一的 QueryName 条件，Map Remote/脚本也没有对应方法匹配 | 部分实现 / P1 |
| F04 | 脚本上下文 | 提供真实 matchingRule、matchingMethod、flow 的客户端/设备/连接信息 | `pmContext()` 只返回少数字段，匹配值固定为 `*`、`ANY`，无真实 `context.flow`；WS 别名还传入空 request/response | 部分实现 / P1 |
| F05 | 脚本执行与返回契约 | 选取匹配脚本并按 hook 返回对象重建请求/响应 | 按 URL 筛选后执行所有匹配脚本，原地修改即生效；HTTP hook 的返回对象未作为整体替换结果使用 | 行为差异 / P1 |
| F06 | 脚本结构化 Body 保真 | JSON 对象修改经返回对象写回，并有保留数字的转换路径 | Body getter 每次重新解析；直接改其属性不会写回；普通 JSON.parse/stringify 会损失大整数精度 | 部分实现 / P1 |
| F07 | 脚本修改抓包注释和颜色 | HTTP 脚本结果中的 comment/color 会写回 flow | 手动注释/颜色已有；HTTP 脚本响应 facade 没有相同的 flow 样式回写通路 | 部分实现 / P2 |
| F08 | Map Local 与脚本组合 | 包内 HTTP 工具调度包含先准备本地响应，再进入脚本等工具的分支 | HTTP/1 与 HTTP/2 的 Map Local 分支直接完成响应并返回，未进入后续响应脚本流程 | 部分实现 / P1 |
| F09 | 按应用排除 SSL 解密 | SSL 规则有 CLIENT 维度的排除处理 | 支持应用 Include 和域名 Exclude；未见对等的应用 Exclude 数据模型与检查 | 部分实现 / P2 |
| F10 | 原生日志与会话文件 | 文件入口包含 `.proxymanlogv2` 和 `.proxymansessionv2` | 原生 LogV2 编解码及 CLI 导出已实现；GUI 保存/“Proxyman Log”导出仍写自有 JSON，SessionV2 未接相同入口 | 部分实现 / P1 |
| F11 | CLI 导出 HAR / Raw | HAR 使用完整构建器；Raw 按请求/响应生成文本文件 | CLI HAR 遗漏正文、query 等并固定 HTTP/1.1；Raw 只输出每条请求的一行摘要 | 部分实现 / P1 |
| F12 | 规则文件迁移与覆盖导入 | 导入会转换原版节点和条目，override 会清空对应旧规则 | CLI 直接强转部分原版字段，空数组 override 保留旧规则；GUI 适配也未完整展开原版规则树和内部字段 | 部分实现 / P1 |
| F13 | MessagePack 预览 | renderer 包含 Msgpack 解码/JSON 显示组件 | Body 页签及预览路径中未见专用 MessagePack 解码 | 缺失 / P2 |
| F14 | OpenAI 流式内容合并 | renderer 包含合并流式 content 的专用查看器 | 普通 SSE 事件查看已实现；没有对应的 AI 内容合并查看器 | 缺失 / P2，AI 调试场景可升 P1 |
| F15 | WebSocket 消息检查器 | 有专用消息预览与更丰富的查看模式 | 抓取、过滤、改写、丢弃、注入消息及 Compose 已有；详情检查器目前主要为文本/HEX，缺同等 JSON Tree 等交互 | 部分实现 / P2 |
| F16 | 请求代码生成范围 | 原版代码选择器/生成器含 Axios、Dart、Go、Java 等 | 当前生成器主要提供 cURL、HTTPie、Python requests、JavaScript fetch | 部分实现 / P2 |
| F17 | 自动配置终端/Electron | 包内有终端注入、Electron 注入和相关 setup 命令；Windows 终端分支依赖 wt.exe/WSL | 有手动配置说明和证书导出，但未见同等注入启动服务；部分示例仍为 POSIX 语法及占位证书路径 | 部分实现 / P2 |
| F18 | Android 模拟器自动配置 | 包内提供系统 CA 配置、临时模拟器 root/VPN 等 setup 与 revert 流程 | ADB 发现设备、复制用户 CA、打开设置、写/移除代理已有；未实现同等模拟器系统 CA 自动配置和完整回滚 | 部分实现 / P2 |
| F19 | Workspace / 在线分享 | 使用原版账号和工作区服务 | 项目保留自定义兼容服务及 endpoint/token 登录、分享流程；与原版账号体系不同，当前 Settings 未展示同等 Workspace 页 | 行为差异 / P2 |
| F20 | GitHub 授权体验 | 包内 GitHub 授权流程与系统凭据存储配合 | Gist 发布和脱敏已有；当前由用户提供 access token，缺同等 OAuth 授权流程 | 行为差异 / P2 |
| F21 | 长时间/大正文保留 | 包内 BodyStorage 将正文写磁盘并有失败回退 | 捕获存储和若干工具有明确内存/体积预算，超过预算可能裁剪或淘汰记录/正文；导出只能包含保留的数据 | 保留策略差异 / P1 |
| F22 | 已泄露 CA 链拦截 | 包内明确检查并拒绝已知 compromised eMudhra CA 链 | 当前 TLS 出站路径未见同等泄露 CA 拦截；普通证书校验设置不能替代这项检查 | 缺失 / P1 |

F07 指 HTTP 请求/响应的脚本颜色与注释，不能据此声称 Windows 原版拥有最新版 macOS 的 WebSocket 消息着色。F15 也不将仅由 macOS 文档确认的 WS Protobuf 解码自动算作 Windows 缺口。

Workspace/Products 等设置页的移除在现有仓库文档中属于既有界面取舍；F19 记录的是入口和服务兼容范围的区别，不将该取舍判定为待修复的实现错误。

## 4. 已复现的行为差异

以下结果来自当前源码和合成 fixture，完整输入、输出见证据目录中的 `behavior-probes.json`。

### 4.1 CLI HAR 会丢失正文和协议版本（F11）

输入是一条含请求/响应 JSON 正文、URL query 的 HTTP/2 POST。CLI `export_log` 选择 HAR 后，结果为：

| 字段 | 输入 | 实际输出 |
| --- | --- | --- |
| request.httpVersion | `2.0` | `HTTP/1.1` |
| request.queryString | URL 含 `x=1` | `[]` |
| request.postData | 有正文 | 缺失 |
| response.content.text | 有正文 | 缺失 |

GUI 的 HAR 构建器已支持这些字段，因此问题是 **CLI 与 GUI 使用了不同导出实现**，不应写成“项目不支持完整 HAR”。

定位：`src/main/cli-handlers.ts:92`、`:207`；对照 `src/renderer/src/utils/har.ts:251`。原版 `handleExportLog()` 的 HAR 分支调用 `getHTTPArchiveFile()`。

### 4.2 override 空规则没有清空旧规则（F12）

预置一条 Map Local 规则，导入 `mapLocal.nodes=[]` 并选择 override。预期对应规则数为 0，实际仍为 **1**。原版包内导入路径在 override 时先执行 `removeAll()`。

另外，导入原版样式 SSL 条目 `{name,type,isEnabled}` 后，项目把该结构直接放进需要 `{host,enabled}` 的数组；关闭全域解密后，`shouldIntercept('api.example.test',443)` 为 **false**。

定位：`src/main/cli-handlers.ts:70`、`:140`；GUI 的 `src/renderer/src/utils/rulesConfig.ts:73` 虽然多做了 wrapper 处理，仍不能据此宣称原版 `.config` 已完整互通。

### 4.3 GraphQL/方法条件未形成统一匹配层（F03）

给 Map Remote 合成条目附加 `method=GET`、`graphqlQueryName=OnlyA`，用 POST 调用匹配 URL，仍命中该规则。这里是对引擎是否消费这些字段的探针；当前 UI 和类型本身也没有完整暴露它们。

定位：`src/engine/rules.ts:146`、`:151`；`src/shared/protocol.ts:169`、`:188`；Breakpoint 的 QueryName 处理在 `src/engine/breakpoint.ts:61`，说明该能力不是全局缺失。

### 4.4 脚本上下文不完整，多个匹配脚本依次运行（F04、F05）

放置两条同样匹配的 onRequest 脚本，分别添加不同 Header，输出中同时出现两个 Header。读取 context 得到的字段为 scriptName、matchingRule、matchingMethod、log、environment，没有真实 flow。

注意：探针规则使用 `*`，该输入本身不能证明 matchingRule 不随规则变化；其固定值来自 `pmContext()` 源码检查。原版包内 context 构建器从规则对象读取匹配信息，并创建 flow 上下文。

定位：`src/engine/scripting.ts:271`、`:544`、`:1277`、`:1319`。原版脚本对象的返回契约与当前直接修改 facade 的语义也不同，迁移已有脚本时需要专门验收。

### 4.5 结构化 JSON 修改可能无效或损失 ID 精度（F06）

合成脚本一：

```javascript
function onRequest(context, url, request) {
  request.body.changed = true;
  return request;
}
```

输入 `{"ok":true}`，输出仍为 `{"ok":true}`，且无脚本错误。原因是 getter 返回临时解析对象，修改属性没有调用 setter，hook 的返回值也没有统一提交整个结果。

合成脚本二采用读取、修改、重新赋值：

```javascript
function onRequest(context, url, request) {
  const body = request.body;
  body.changed = true;
  request.body = body;
  return request;
}
```

输入 `{"id":9007199254740993}`，输出为 `{"id":9007199254740992,"changed":true}`。对于数据库 bigint ID，这会改变实际提交的数据。

定位：`src/engine/scripting.ts:349`、`:376`、`:544`、`:1396`。原版包内存在 lossless 数字及 `__stringifyJSON` 路径；这里没有用原版做同一 fixture 的运行对照，不把静态路径等同于所有数字场景均已验证。

## 5. 其他差异的实施定位与验收要点

| 差异 | 当前主要定位 | 建议验收条件 |
| --- | --- | --- |
| F01 MCP | `src/main/cli-server.ts:1`、`src/main/cli-handlers.ts:129`、`src/main/index.ts:776` | MCP client 可发现工具，读取流量、管理规则、恢复断点；不能只返回一份 MCP 配置文本 |
| F02 headless | `src/main/index.ts:758` | 后台启动不创建窗口/托盘/交互对话框，能够启动、控制、退出并恢复代理状态 |
| F07 脚本样式 | `src/engine/scripting.ts:463`、`:1421` | HTTP 脚本返回 color/comment 后，表格和持久化结果同步更新 |
| F08 Map Local 联动 | `src/engine/http-relay.ts:425`、`:961`；`src/engine/http2.ts:339` | 对本地 JSON 响应追加脚本字段，在 HTTP/1、HTTP/2 均生效；明确请求/响应断点的工具顺序 |
| F09 SSL 应用排除 | `src/engine/rules.ts:128`；`src/shared/protocol.ts:443` | 全域 Include 时可以仅排除指定应用；明确应用/域名 Include、Exclude 的优先级 |
| F10 原生文件 | `src/renderer/src/utils/sessionCommands.ts:16`、`:78`、`:116`；`src/renderer/src/components/TrafficTable.tsx:800`；`src/main/proxymanlogv2.ts:507` | GUI 和 CLI 使用同一原生 codec；原版与项目分别打开对方生成的合成日志；另验证 SessionV2 |
| F13/F14 专用预览 | `src/renderer/src/components/detail/BodyView.tsx:74`；`src/renderer/src/components/detail/SseView.tsx:1`；`src/renderer/src/components/DetailPane.tsx:29` | MessagePack 结构可读；AI SSE 可查看逐事件记录及合并文本，不影响原始事件 |
| F15 WS 检查器 | `src/renderer/src/components/detail/WsFramesView.tsx:1` | JSON 格式化/树查看、方向过滤和消息选择稳定；二进制保留原始字节 |
| F16 代码生成 | `src/renderer/src/utils/codegen.ts:1` | 覆盖目标语言及认证/正文；生成代码实际请求与原流量一致，二进制不能简单 UTF-8 转换 |
| F17 自动配置 | `src/renderer/src/components/dialogs.tsx:786` | 在 Windows 原生命令行或明确依赖的 WSL 环境注入真实代理/CA 配置并启动；保留手动方式 |
| F18 Android | `src/main/android-adb.ts:1`；`src/renderer/src/components/AndroidSetup.tsx:1` | 在明确支持的模拟器镜像验证系统 CA 和回滚；不能把“用户 CA 已复制”当作“所有应用已信任” |
| F19 Workspace | `src/main/p2-ipc.ts:51`；`src/renderer/src/components/IntegrationPanels.tsx:44`；`src/renderer/src/components/SettingsWindow.tsx:51` | 明确自有服务和原版账号的兼容范围；恢复入口、登录、分享、退出形成完整可达流程 |
| F20 GitHub | `src/renderer/src/components/IntegrationPanels.tsx:9` | 若需原版同等体验，增加 OAuth；已有 token/Gist 能力继续可用 |
| F21 保留策略 | `src/engine/capture.ts:23`、`:34`；`src/shared/limits.ts:7`；`src/engine/request-body.ts:8`；`src/engine/websocket.ts:24` | 明确裁剪/淘汰提示；测试大响应可完整导出，并为长会话设计可控磁盘存储 |
| F22 CA 拦截 | `src/engine/upstream.ts:506`、`:536`、`:650` | 以合成证书链验证已知拦截列表，在直接、外部代理、HTTP/2 与 WS 出站路径保持一致 |

**关于 F08：**原版包内实际存在 Map Local 组合分支，但官方更新日志也说明某些 Map Local/Block List 规则会阻止断点暂停。因此这里只确认“当前项目未走相同的本地响应后处理链”，不声称原版所有 Map Local 与断点组合均可用。

**关于 F21：**当前一般会话约 20000 条上限存在受保护条目的例外；捕获数据还有约 256 MiB 总预算。流式与工具缓冲路径分别有不同上限，不能简单合并为“所有响应最多 8 MiB”：例如共享常量定义 8 MiB 与 24 MiB 的不同存储上限，工具请求体还存在 32 MiB 单体和 128 MiB 合计预算。限制通常影响保存和检查数据，不能据此推断网络转发一律被截断。原版采用磁盘正文存储也不代表无限容量或已证明性能更好。

## 6. 已有能力：不要重复列为缺失

以下各项在当前代码已有对应实现；“已有”只表示能力存在，不代表每个边界与原版完全一致。

| 能力 | 当前实现证据 |
| --- | --- |
| HTTP/HTTPS、CONNECT、MITM、SNI | `src/engine/proxy-server.ts`、`src/engine/http-relay.ts`、`src/engine/certs.ts` |
| HTTP/2 与上游协商/回退 | `src/engine/http2.ts`、`src/engine/upstream.ts`；不能沿用旧官网只标 macOS 的描述认定 Windows 没有 HTTP/2 |
| WebSocket 抓取、改写、丢弃、消息注入 | `src/engine/websocket.ts`、`src/engine/scripting.ts`；差距主要是兼容细节和检查器 |
| WebSocket Compose | `src/main/ws-compose.ts`、`src/renderer/src/components/WebSocketCompose.tsx` |
| Map Local 文件/目录、Map Remote、Block/Allow、No Caching | `src/engine/map-local.ts`、`src/engine/rules.ts`、`src/shared/mapping.ts` |
| 请求/响应断点与编辑恢复 | `src/engine/breakpoint.ts`、`src/renderer/src/components/BreakpointBar.tsx` |
| 脚本库、npm 模块、环境变量、共享状态、模板、自定义预览 | `src/engine/scripting.ts`、`src/renderer/src/components/ScriptingWindow.tsx`；上下文缺字段不等于全局 sharedState 缺失 |
| 出站 HTTP/HTTPS/SOCKS5/PAC、入站 SOCKS、Reverse Proxy | `src/engine/upstream.ts`、`src/engine/socks-server.ts`、`src/engine/reverse-proxy.ts` |
| DNS Override、Network Conditions、Access Control、TLS Key Logging | `src/engine/dns.ts`、`src/engine/rules.ts`、`src/engine/access-control.ts`、`src/engine/tls-keylog.ts` |
| 根、客户端、服务端自定义证书 | `src/main/custom-certs.ts`、`src/engine/client-tls-match.ts`、`src/engine/certs.ts` |
| 多条件过滤、JSONPath、jq、自定义 Header 列 | `src/shared/filter-rules.ts`、`src/shared/jq.ts`、`src/renderer/src/components/detail/BodyView.tsx`、`src/renderer/src/components/TrafficTable.tsx` |
| 多标签、Split View、横/纵布局、Overview | `src/renderer/src/App.tsx`、`src/renderer/src/components/SplitTrafficPane.tsx`、`src/renderer/src/components/OverviewTab.tsx` |
| Compose、cURL 导入、Repeat、Diff | `src/renderer/src/components/ComposeWindow.tsx`、`src/renderer/src/utils/curlParse.ts`、`src/renderer/src/utils/diff.ts` |
| GUI HAR 导入导出、Charles CHLZ 导入 | `src/renderer/src/utils/har.ts`、`src/main/chlz.ts` |
| 原生 ProxymanLogV2 codec | `src/main/proxymanlogv2.ts`；README 中“CLI LogV2 只是 JSON”的说法已过时，剩余问题见 F10 |
| OpenAPI YAML/HTML 导出 | `src/renderer/src/utils/openapi.ts`；双方本次基准没有证据表明具备 OpenAPI 规格导入 |
| HTTP/gRPC Protobuf 与 .proto 辅助解码、SSE、Multipart | `src/renderer/src/components/detail/GrpcView.tsx`、`src/renderer/src/utils/protoschema.ts`、`src/renderer/src/components/detail/SseView.tsx`、`src/shared/multipart.ts` |
| Gist 发布、脱敏、自定义在线分享服务 | `src/renderer/src/utils/sessionCommands.ts`、`src/shared/sharing.ts`、`Scripts/workspace_server.mjs`；不等于原版账号互通 |

独立 Rewrite/Redirect/Abort 规则、可自部署的分享服务是当前项目可保留的设计差异，不应为了菜单名称一致而删除。它们是否构成超过原版的独有能力，需要另行核对原版等效工作流，本报告不作独有性结论。

## 7. 建议补齐顺序

| 阶段 | 建议范围 | 完成标准 |
| --- | --- | --- |
| 第一阶段：数据与迁移正确性 | F06、F11、F12、F10 | 脚本不静默丢改动或改 bigint；CLI/GUI 输出一致；原版配置与日志使用真实双向 fixture 验证 |
| 第二阶段：调试规则与组合 | F03、F04、F05、F08、F22 | 匹配条件统一、脚本契约明确、Map Local 组合行为有矩阵验证，泄露 CA 拦截覆盖出站路径 |
| 第三阶段：AI 工作流 | F01、F02；按使用频率提前 F14 | MCP 可发现、可控制、可恢复断点；后台生命周期完整；流式 AI 响应可连续阅读 |
| 第四阶段：专项体验 | F07、F09、F13、F15–F21 | 按真实使用场景补充预览、代码生成、设备配置、分享授权和保留策略 |

F05 可选择保留“多脚本串行执行”作为项目能力，同时增加原版兼容模式。应先明确契约，再决定默认值；不能一边宣称原版兼容，一边静默采用不同执行顺序。

## 8. 验证记录与未决项

### 本次验证

- 7 项合成探针成功执行，保存了每项输入与观察结果；这些是差异复核，不是声称产品功能全部通过的验收测试。
- 现有 `har.test.ts`、`protobuf.test.ts`、`default-rules.test.ts` 共 **3 个文件、59 项测试通过**。
- 原生 LogV2 codec 现有测试 **86 项通过、0 项失败**，包含 ZIP 结构、请求/响应字段及 WebSocket 数据 round-trip；这不是在原版中打开文件的运行验证。首次启动受到宿主临时路径中的 `#` 与测试动态导入 URL 构造方式影响，使用任务临时目录重跑后通过，不计作产品功能缺口。
- 本次只新增调查文档、证据和临时复核脚本，没有修复产品代码，也没有运行全套 GUI、网络性能与设备测试。

### 需要后续运行对照的项目

1. Map Local + 请求/响应脚本 + 请求/响应断点，在 HTTP/1、HTTP/2 各组合下的实际顺序。
2. 原版与项目的 SessionV2、复杂规则树、日志连接追踪元数据的完整双向互通；当前 LogV2 自身 round-trip 不能替代原版打开验证。
3. Protobuf 完整 descriptor、import/package/oneof 等 schema 边界；项目已有 .proto 解析器，但没有进行全规格兼容验收。
4. 大正文和长会话的两端同机基准；不能用原版 macOS 的十万请求宣传替代 Windows 性能测量。
5. 终端注入、Android 系统 CA、真实 GitHub OAuth/Workspace 服务的运行可用性；本次只确认相应代码与流程差异。
6. macOS 专属透明代理、Atlantis、iOS Simulator、WS 消息着色等跨平台能力，单列为产品生态差异，不计入 Windows 26.3.0 的 22 组剩余差异。

## 9. 证据与参考资料

本报告是当前结论入口。仓库旧的 `docs/specs/proxyman-gaps-spec.md`、UI 对比和历史修复记录仅作调查线索，不作为当前尚缺功能清单。

### 本地证据

| 文件 | 用途 |
| --- | --- |
| [rea-summary.json](evidence/proxyman-comparison-2026-11-26/rea-summary.json) | REA 身份、选择范围、统计、完整限制摘要 |
| [rea-proxyman.evidence.json](evidence/proxyman-comparison-2026-11-26/rea-proxyman.evidence.json) | 本次保留的完整 REA Evidence 记录；完整记录本身仍声明部分语义覆盖 |
| [shipped-artifact-observations.json](evidence/proxyman-comparison-2026-11-26/shipped-artifact-observations.json) | 普通工具直接读取的 ASAR 成员哈希、字符串位置和处理函数上下文，区别于 REA 自动语义结论 |
| [behavior-probes.json](evidence/proxyman-comparison-2026-11-26/behavior-probes.json) | 7 项当前项目合成探针的实际输入/输出 |
| [source-snapshot.json](evidence/proxyman-comparison-2026-11-26/source-snapshot.json) | 当前 src 和相关脚本文件的 SHA-256 快照 |
| [validation.json](evidence/proxyman-comparison-2026-11-26/validation.json) | 现有测试、文档引用与证据完整性核验记录 |

### 官方资料

- [Windows/Linux 更新日志](https://proxyman.com/changelog-windows)：核对 26.3.0 的 headless、MCP，以及 26.2.0 的泄露 CA 保护；避免与同号 macOS 版本混用。
- [Windows 产品功能页](https://proxyman.com/windows)：用于发现功能线索，平台和版本结论以实际 Windows 包为准。
- [Scripting](https://proxyman.com/docs/scripting/script)：对象结构、返回契约、GraphQL 和脚本使用方式。
- [WebSocket](https://proxyman.com/docs/advanced-features/websocket)：消息查看、脚本支持及 macOS 专属能力边界。
- [官方代理技能中的 Windows MCP 说明](https://github.com/ProxymanApp/proxyman-SKILL.md/blob/main/skills/proxyman-download-setup/SKILL.md)：确认 Windows 使用 stdio bridge 与本地认证服务的结构。
- [Automatic Setup](https://proxyman.com/docs/automatic-setup/automatic-setup)：理解配置工作流；页面含 macOS 步骤，Windows 分支另由本机包内代码确认。

以上资料访问于 2026-11-26 至 2026-11-27；本报告冻结的对比对象始终为本机 Windows 26.3.0，不自动套用访问时其他平台的新功能。

## 10. 开发更新与验收边界

2026-11-28 后续产品取舍：按用户要求移除 F19（Workspace 登录/在线分享）和 F20（GitHub 授权/Gist 发布），包括相关界面、IPC、命令、凭据使用及参考服务器。旧本地授权数据由启动迁移清理。本节此前的实现与验证结果、第 2—9 节的原始核查记录均作为历史证据保留，F19/F20 不再属于开发或账号验收待办。

F01—F22 均已有对应代码变更：MCP/headless、统一规则匹配、脚本上下文与写回、Map Local 工具链、应用 SSL 排除、原生日志/会话、完整 HAR/Raw、规则迁移、专用正文与 WS 预览、多语言代码生成、终端/模拟器设置、自托管 Workspace 入口、GitHub Device Flow、磁盘正文存储和已泄露 CA 拒绝策略。

当前实现明细和使用方法集中在 [FUNCTIONAL_IMPLEMENTATION.md](FUNCTIONAL_IMPLEMENTATION.md)，逐项区分“已实现”“已验证”和“已移除”。Android 系统 CA 需要已具备 root ADB 的模拟器。

2026-11-28 已在当前完整访问会话完成复测：独立 TCP 回环探针通过，网络专项 56 项和全量单测 624 项全部通过；此前失败的 23 项逐项确认通过。GUI 夹具修正测试脚本的引号转义、设置标签点击范围及共享服务器对话框路径后，4 项入口/IPC 检查通过。真实 MCP stdio→认证 HTTP→应用/引擎链路，以及 headless 启动、转发/记录和桥接退出后的应用/端口清理均通过。本次未修改网络安全配置，旧会话 `EACCES` 的具体拦截原因仍未确定。

完整 GUI 流程和打包应用、原版双向文件打开、真实设备及长时性能仍待验收。不能把这些本机自动化结果等同于与 Proxyman Windows 26.3.0 完全一致。

移除账号功能后的最新验证见 [2026-11-28 账号功能移除验证](evidence/account-removal-2026-11-28/validation.json)。移除前的 [网络复测](evidence/network-followup-2026-11-28/validation.json) 和 [2026-11-27 实现验证](evidence/functional-implementation-2026-11-27/validation.json) 保留为历史结果。第 2—9 节原始证据保留，不用开发后的源码覆盖核查时的源码快照。
