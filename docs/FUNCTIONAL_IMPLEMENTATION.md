# Proxyman 功能差异开发记录

更新日期：2026-11-28。对应 [功能差异核查](PROXYMAN_FUNCTIONAL_COMPARISON.md) 中 F01—F22。本文记录代码实现、使用入口与验证范围；原核查记录保留为修改前基线。

本日后续按用户要求移除 F19（Workspace/在线分享）和 F20（GitHub 授权/Gist 发布），这两项不再属于待验收功能。此前的自动化验证记录保留为历史证据，功能移除说明见 [本地数据与隐私](WORKSPACE_AND_PRIVACY.md)。

## 实现清单

| 编号 | 本次实现 | 主要代码 | 验证情况 |
| --- | --- | --- | --- |
| F01 | MCP stdio 桥接、本机令牌认证、工具发现、流量分页、规则增删改、断点、Compose、重复请求、WS 会话关闭、证书、导出、设置及脱敏 | `src/main/mcp-server.ts`、`mcp-tools.ts`、`Scripts/opx-mcp.mjs` | 纯逻辑测试通过；真实 stdio→认证 HTTP→应用→引擎链路通过，发现 34 项工具，Compose 与抓包列表通过；其他工具未全部逐项实机执行 |
| F02 | `--headless` 无窗口/托盘启动，主进程初始化设置、抓包引擎和 MCP，桥接进程退出后清理；后台启动不接管系统代理 | `src/main/index.ts`、`automation-options.ts` | 启动参数、设置及构建通过；本机 Electron 后台启动、HTTP 转发/记录、桥接退出后应用退出和监听端口清理通过；打包版本待验收 |
| F03 | Map Local/Remote、Block/Allow、No Cache、Breakpoint、Scripting 共用方法和 GraphQL operationName 匹配；支持 GET 查询、JSON POST、批量操作与命名 query/mutation/subscription | `src/engine/rule-match.ts`、`rules.ts`、`breakpoint.ts`、规则编辑器 | 方法、批量、URL、正则及子路径测试通过 |
| F04 | 脚本传递真实匹配规则、方法、flow、请求信息及 WS 握手；本机进程路径和显示名按权限补全，无法取得的值保持缺省 | `src/engine/scripting.ts`、`script-flow.ts`、`attribution.ts` | HTTP/WS 上下文测试通过；真实进程/设备归因待联调 |
| F05 | Proxyman 风格 hook 使用返回对象写回；默认首个匹配脚本，提供显式全部执行选项，保留项目原生 hook | `src/engine/scripting.ts`、`ScriptingWindow.tsx` | 返回对象、首个/全部及原生 hook 共存测试通过 |
| F06 | 结构化正文保留稳定对象引用，支持原地修改写回、重复 form 字段和超安全整数/小数精度；只读解析保持原字节 | `src/engine/scripting.ts` | 数据契约与精度测试通过 |
| F07 | HTTP 脚本 comment/color 写入抓包记录，参与既有列表显示与保存 | `src/engine/script-flow.ts`、HTTP relays | 脚本输出及本地响应写回测试通过 |
| F08 | HTTP/1 与 HTTP/2 Map Local 接入请求断点、响应脚本、响应断点公共链，处理文件正文、样式、日志、Content-Length 与已知压缩格式 | `src/engine/local-response.ts`、`http-relay.ts`、`http2.ts` | 公共链顺序、gzip、正文与样式测试通过；真实转发待联调 |
| F09 | SSL 应用 Exclude 数据、界面、开关和优先级；首次连接归因后再决定是否解密，启用应用排除时无法归因的本机连接直通 | `src/engine/rules.ts`、`proxy-server.ts`、`SslEditors.tsx` | 规则路径及编译验证通过；Windows 首次进程归因待联调 |
| F10 | GUI/CLI 原生 LogV2 与 SessionV2 ZIP；导入保留 WS、客户端、样式及可识别的原生元数据 | `src/main/proxymanlogv2.ts`、`background-worker.ts`、`sessionCommands.ts`、`TrafficTable.tsx` | 二进制、SessionV2 合成样本及既有 86 项 codec 测试通过；原版双向打开待验证 |
| F11 | CLI 与 GUI 共用完整 HAR 编解码；Raw 写独立请求/响应 HTTP 报文与原始正文 | `src/shared/har.ts`、`src/main/cli-handlers.ts` | CLI 文件输出、HAR 协议/query/正文及 Raw 二进制后缀测试通过 |
| F12 | 原生规则树展开、禁用祖先传播、字段转换、SSL 应用排除、空集合 override；GUI 导出使用原生 wrapper，CLI 使用统一 envelope | `src/shared/rules-config.ts`、renderer `rulesConfig.ts` | 规则树、method、空 override、append 与 round-trip 测试通过；原版文件互操作待验证 |
| F13 | MessagePack 专用预览，支持嵌套结构、bin/ext/timestamp、保真 int64，并限制深度和元素数量 | renderer `utils/messagepack.ts`、`detail/BodyView.tsx` | 嵌套、二进制、大整数及截断输入测试通过 |
| F14 | SSE 原始事件和 OpenAI 合并视图；支持 Chat Completions、Completions、Responses，完成快照替换 delta，保留真实重复文本 | renderer `utils/sse.ts`、`detail/SseView.tsx` | 多行 SSE、中文 delta、完成快照测试通过 |
| F15 | WS 消息 Text、JSON、Tree、HEX、Protobuf、MessagePack，搜索、方向筛选和 Ping/Pong 隐藏 | renderer `utils/websocketPreview.ts`、`detail/WsFramesView.tsx` | JSON/Protobuf 解析及 MessagePack 测试通过；界面交互待实机验证 |
| F16 | 请求代码生成扩展至 Axios、Node HTTP、Go、Dart、Java、Kotlin、PHP、Rust、Swift 等；二进制经 base64 保留；Edit & Repeat 保留原始正文 | renderer `utils/codegen.ts`、`DetailPane.tsx`、`ComposeWindow.tsx` | 所有目标保留二进制；生成的 fetch/Node 代码在替身传输器中实际执行通过；其他语言未逐一编译 |
| F17 | 真实代理/CA 路径的 PowerShell、Bash 配置，启动隔离终端、WSL 终端及指定 Electron 可执行文件 | `src/main/automation-setup.ts`、renderer `dialogs.tsx` | 端口与 CA 路径引用/转义测试、构建通过；真实终端、WSL 网络模式和 Electron 证书信任待验证 |
| F18 | 已提供 root ADB 的 Android 模拟器系统 CA 临时覆盖挂载、状态记录、失败回滚及恢复原代理；物理设备保留用户 CA 流程 | `src/main/android-adb.ts`、renderer `AndroidSetup.tsx` | 物理设备安装阻止测试通过；root 模拟器挂载/恢复待设备验证 |
| F19 | 已按用户要求移除 Workspace 登录、在线分享、管理入口、IPC 和参考服务器 | `state-store.ts` 仅保留旧凭据清理迁移 | 不再验收账号/分享流程 |
| F20 | 已按用户要求移除 GitHub 授权、Device Flow、Gist 发布、设置与命令 | `state-store.ts` 仅保留旧授权字段清理迁移 | 不再验收 GitHub 账号流程 |
| F21 | 正文磁盘存储、可调磁盘/条数/预览预算、完整导出及重复请求按需回读；配额、写盘和解压失败明确标记并拒绝冒充完整导出 | `src/engine/body-store.ts`、`capture.ts`、relays、`trafficDetail.ts` | 27 MiB 正文逐字节、配额、写盘失败、覆盖、清理、预览元数据更新、解压失败测试通过；长时性能待测 |
| F22 | 拒绝已知泄露 eMudhra CA 密钥，遍历可用证书链，接入 HTTP/1、HTTP/2、外部 HTTPS 代理及 WSS TLS 连接 | `src/engine/certificate-policy.ts`、`upstream.ts`、`proxy-server.ts` | 合成证书、循环证书链与连接守卫测试通过；真实 TLS 路由待联调 |

## 使用入口

MCP：设置 → Integrations → MCP，启用后复制配置到 MCP 客户端。桥接使用 Node.js，配置中的脚本和程序路径由实际运行位置生成。后台模式示例：

```powershell
node Scripts/opx-mcp.mjs --headless --app 'C:\path\OpenProxyman.exe'
```

源码开发环境可用：

```powershell
node Scripts/opx-mcp.mjs --headless --app 'D:\work\open-proxyman-win\node_modules\electron\dist\electron.exe' --entry 'D:\work\open-proxyman-win'
```

桥接仅连接本机认证端点；默认脱敏敏感 header、URL 参数与可解析 JSON 中的常见凭据字段。自由文本与任意二进制内容无法保证自动识别全部秘密，可在设置中关闭 MCP 或调整脱敏。

规则：选中条目后设置 HTTP Method、GraphQL Query Name、子路径和正则匹配选项；Scripting 的 Execution mode 选择 First matching script 或 All matching scripts。SSL Proxying List → Exclude 可添加进程名，例如 `chrome.exe`。

文件：保存会话默认 `.proxymansessionv2`，也可选择项目 JSON；请求列表右键和侧边栏节点的 Proxyman Log 导出生成 `.proxymanlogv2`。Open File 支持两种原生格式和旧 JSON。导入后仍需核对规则路径指向本机可访问文件。

预览：正文识别 MessagePack；SSE 可切换 OpenAI 合并文本；WS 选中消息后切换解析模式；请求详情代码生成页提供完整目标列表。

自动设置：Manual Setup 提供终端和 Electron 启动操作。WSL 需要已安装的发行版、`wslpath`，以及能访问 Windows 代理的网络配置；默认 localhost 配置依赖互通能力，NAT 环境可能需要手动选择可达地址。部分 Electron 应用的 Chromium 证书信任仍依赖系统已信任本项目 CA。

Android：只在 root-capable 模拟器上选择系统 CA 安装。需要用户已准备好的 root ADB shell 和 `nsenter`；应用不会 root 物理设备。使用恢复操作撤销覆盖挂载并恢复记录的代理；重启模拟器后挂载可能已消失，仍应清理本地恢复记录。

GitHub/Gist 和 Workspace/在线分享已移除；旧本地凭据在下次启动读取配置时清理，已有本地抓包和其他设置保留。

## 存储与行为边界

默认捕获预算为 100,000 条事务、每方向 256 KiB 内存预览、4 GiB 会话正文磁盘空间，可在设置中调整。完整正文保存在本次引擎会话的私有目录，预览不会替换原文；删除记录时释放对应磁盘正文。重复请求和代码生成可只回读请求方向，响应捕获失败不会阻止使用完整请求。临时磁盘存储不是跨重启的会话文件，需使用保存会话持久保留。

正文修改工具仍有单请求/响应 32 MiB、请求缓冲合计 128 MiB 的边界。代码生成界面也将请求正文限制在 32 MiB，预览前 128 KiB，复制保留完整生成代码；正在上传的请求显示当前捕获快照提示。普通流式转发可以继续处理更大正文，磁盘配额控制捕获完整性。WS/gRPC 继续使用各自的消息预算。关闭磁盘捕获后回到已有内存预算模式。这里没有承诺无限存储或与原版完全相同的性能。

通用上游 TLS 信任策略保留项目原有行为；泄露 CA 拒绝策略独立生效。未经过代理的直通加密隧道无法检查其中的服务器证书。

## 验证记录

当前结果见 [账号功能移除验证](evidence/account-removal-2026-11-28/validation.json)。测试使用隔离应用配置，没有修改系统代理、安装 CA、使用真实账号或变更 Android 设备。

### 移除账号功能后的验证

| 验证 | 结果 |
| --- | --- |
| 类型检查与生产构建 | 通过 |
| 全量 Vitest | 40 个文件、621 项通过；删除了 3 项已移除功能的测试，旧凭据加密测试改为迁移清理与数据保留测试 |
| Electron 功能 GUI 夹具 | 4 项通过，含账号导航、搜索和 preload API 已移除，MCP 与本地 Tools 仍可用 |
| P2 GUI/网络回归 | 通过，无 renderer 错误；覆盖本地标签/分栏、设置、Compose Multipart、WebSocket、脚本及本地更新/诊断端点 |
| 源码核查 | 没有残留的账号 IPC、GitHub API 调用、在线分享事件或命令；旧字段名仅用于清理迁移、脱敏及相关回归检查 |

### 移除前的网络复测记录

以下记录来自本日移除账号功能之前的 [网络复测](evidence/network-followup-2026-11-28/validation.json)，包含此前 23 项失败用例的逐项对应；[2026-11-27 实现验证](evidence/functional-implementation-2026-11-27/validation.json) 也保留为历史证据。

| 验证 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过，主进程、preload、renderer 均生成 |
| `npm run test:network` | 独立 TCP 回环探针通过；5 个文件、56 项测试通过，包含此前失败的全部 23 项 |
| 全量 Vitest | 40 个文件、624 项全部通过；0 失败、0 跳过 |
| 功能专项 Vitest | 93 项通过，包含在全量用例中 |
| 既有原生 LogV2 codec | 86 项通过 |
| Electron GUI 夹具 | 4 项检查通过，无捕获到的 renderer 错误：MCP 配置/IPC、GitHub 授权入口、Tools 中共享服务器入口、SSL 应用排除入口 |
| MCP/headless 实机冒烟 | 真实桥接启动应用、initialize、34 项工具发现、代理 HTTP 转发/抓包、Compose/流量列表、桥接退出后应用与端口清理通过 |

2026-11-27 的会话中，独立 TCP 探针曾在监听成功后连接返回 `EACCES`，网络测试及 Electron GUI 未通过。2026-11-28 在当前完整访问会话中未复现该拒绝，HTTP、HTTP/2、WS/WSS 相关回归和全量单测全部通过。旧会话失败的具体拦截层没有查明，不能仅根据新会话通过就断言旧故障一定来自沙箱、防火墙或某条系统策略；本次未修改防火墙和网络安全配置。

GUI 夹具恢复执行后发现三处测试问题：传入 renderer 的选择器引号转义错误、全局 `Tools` 文本点击命中了主菜单而非设置标签、共享服务器配置现在需要打开管理对话框。已修正 `Scripts/fixtures/functional-ui.cjs` 的选择器、点击范围及对话框等待，保留原检查目标；4 项检查通过。此结果属于开发构建的入口/IPC 冒烟，不代表所有 GUI 流程或打包应用均已验收。

针对网络限制，增加了 `npm run test:network`：先运行完全独立于项目的 TCP 回环探针，通过后再运行涉及失败用例的 5 个真实网络测试文件。诊断输出写入 `_re_work/network-check.json`。探针失败时退出码为 2，回归不会被记为通过。

在普通 PowerShell 中执行：

```powershell
cd D:\work\open-proxyman-win
npm run test:network
```

仅诊断可用 `npm run test:network -- --check`。当前会话的随机端口监听、连接和响应均已通过。若后续再次失败，应在对应会话和普通 PowerShell 中运行相同探针，结合阶段、错误码及当时权限配置定位；单凭连接失败不能确定拦截原因。

继续验收命令：

```powershell
npm run typecheck
npm run build
npm run test:unit
node Scripts/test_proxymanlogv2.mjs
node Scripts/test_functional_ui.mjs
```

本机网络回归、MCP/headless 生命周期及上述历史 GUI 冒烟已完成。完整 GUI 流程、打包应用、原版双向文件兼容性、root Android 模拟器、终端/WSL/Electron 客户端配置，以及长时性能仍待对应实机验收。GitHub 和 Workspace 账号功能已移除，不再列为待验收项。
