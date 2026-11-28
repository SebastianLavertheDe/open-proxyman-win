# OpenProxyman

[English](README.md) | **简体中文**

开源 Proxyman 风格的 HTTP/HTTPS 抓包调试工具,Windows 原生实现(Electron + React + Node 引擎)。

全部功能免费开放，无付费墙、订阅、试用期或许可证激活要求。

![platform](https://img.shields.io/badge/platform-Windows%2010%2B-blue)
![license](https://img.shields.io/badge/license-MIT-green)

## 功能

- HTTP/1.x 明文代理(绝对 URI)与 CONNECT 隧道抓包。
- HTTPS MITM:自签根 CA + SNI 嗅探 + 按域动态签发证书;SSL Proxying 规则控制解密范围,未匹配规则的隧道直通。
- WebSocket 拦截与逐帧视图(明文 `ws://` 绝对 URI 与隧道内 `wss://` 升级)。
- Map Local / Map Remote、Block/Allow、No Caching。
- 断点(请求 / 响应暂停与改写)、脚本(`onBeforeRequest` / `onBeforeResponse`)。
- DNS Override、Network Conditions(按主机延迟、限速、抖动等)、反向代理、外部上游代理(HTTP / HTTPS / SOCKS5)。
- 客户端进程归因:Client 列显示发起连接的本机进程。
- 系统代理接管与还原;根证书经 `certutil` 安装到当前用户 Root 存储,无需管理员权限。
- 流量表全列、筛选标签、Apps / Domains 侧栏。
- 详情面板:Headers、Query、Body(Raw / Pretty JSON)、连接日志。
- HAR 导入导出、会话保存 / 打开、CSV 导出、响应 Diff、Compose / Repeat、复制 cURL。
- 高亮 / 注释 / 置顶 / 收藏标记。

## 构建 / 运行

要求:Windows 10+,Node.js 24（与 CI 一致）,Python 3.8+(仅回环测试,只用标准库)。

```powershell
npm install
npm run dev            # 开发模式(Electron + Vite)
npm run build          # 生产构建,输出到 out/
npm start              # 运行生产构建
npm run typecheck      # TypeScript 双工程检查
npm run dist           # electron-vite build + electron-builder,产出 dist/ 下 NSIS 安装包与便携版

py Scripts/test_loopback.py --full --proxy http://127.0.0.1:9090
```

## 测试与性能

`npm test` 经 pretest 钩子先自动构建(`npm run build`),再依次跑单元测试与自动发现的 E2E 套件:

| 命令 | 内容 |
| --- | --- |
| `npm run test:unit` | vitest 单元测试(`tests/unit/`,直接加载 `src/` TS 源码,实际用例数以输出为准) |
| `npm run test:network` | 先运行独立 TCP 回环探针，再运行网络专项单测；仅诊断可加 `-- --check` |
| `npm run test:coverage` | vitest + v8 覆盖率报告 |
| `npm run test:e2e` | `Scripts/run_all_tests.mjs` 顺序运行所有 `Scripts/test_*.mjs` 套件，包含引擎网络夹具和隔离的 Electron 界面检查，无需手动启动 App |
| `npm run test:perf` | 性能金丝雀 quick 档:`perf_soak --quick`(1500 事务灌注 + 内存检查点)→ `perf_backpressure --quick`(8/4 MiB 慢客户端)→ `perf_throughput --quick`(400 请求吞吐基线) |
| `npm run test:perf:ui` | 隔离 Electron 组件回归：大 JSON 节点上限、Blob URL 回收、细粒度订阅、详情单请求与节流、16 个规则编辑器挂载；不读取实际用户配置，不接管系统代理 |
| `npm run test:perf:full` | 性能金丝雀完整档(8000 事务灌注 / 50 MiB 慢客户端 / 2000+200 请求吞吐基线) |
| `npm run test:loopback` | 回环回归(需先启动 App 监听 9090,见下) |

E2E runner 自动发现 `Scripts/test_*.mjs`，汇总各套件断言和耗时；单套件也可独立执行，例如 `node Scripts/test_mitm_ws.mjs`。

CI 建议:`npm test`(构建 + 单元 + 自动发现的 E2E 套件)加 `npm run test:perf`(quick 档金丝雀)。性能脚本定位是**防回归金丝雀而非严格基准**:判据刻意宽松(内存灌注取「相邻检查点 RSS 增长 <30% 或 <150 MiB」的宽者;慢客户端 RSS 峰值增量 <250 MiB),吞吐脚本默认不设阈值、可选 `--threshold-min-rps <n>` 开启门限,避免在 GC 与机器负载噪声上抖动。

### 回环测试(需运行中的 App)

`npm run test:loopback` 等价于 `py Scripts/test_loopback.py`(基础组)。脚本自带本地夹具 HTTP 服务(默认 `127.0.0.1:18080`),全部用例经代理回环验证:

```powershell
py Scripts/test_loopback.py                    # 基础组(经代理的 5 个用例)
py Scripts/test_loopback.py --full             # 基础组 + 20 线程并发 + 直连对照
py Scripts/test_loopback.py --concurrency      # 仅追加并发组
py Scripts/test_loopback.py --direct           # 仅追加直连对照
py Scripts/test_loopback.py --fixture-port 18080 --proxy http://127.0.0.1:9090
```

全过退出码 0,任一失败退出码 1;连接代理失败时会提示先启动引擎监听。

自动化冒烟：在 PowerShell 中使用隔离的用户数据目录，可启动 App 自动监听而不接管系统代理（先完成构建）：

```powershell
$env:OPENPROXYMAN_AUTOSTART = '1'
$env:OPENPROXYMAN_NO_SYSTEM_PROXY = '1'
$profilePath = Join-Path $env:TEMP ('openproxyman-smoke-' + [guid]::NewGuid())
npx electron . --user-data-dir $profilePath
```

## 使用说明

- 首次解密 HTTPS:菜单「Certificate → Install Certificate」安装并信任自签 CA(certutil 写入当前用户 Root 存储,无需管理员)。SSL Proxying 默认解密所有域名，无需逐个点击启用；已有配置首次升级时也会启用通配，之后手动关闭或调整的设置会保留。SSL Proxying 列表中的排除规则仍然生效。
- 默认监听 `127.0.0.1:9090`。
- 本地抓包和导出无需登录账号。
- 启动监听时默认接管系统代理(可在 Settings 关闭「自动接管」);停止监听或退出应用时自动还原,浏览器与多数客户端无需手动配置代理。
- 明文 HTTP 以绝对 URI 形式转发,兼容各类 HTTP 客户端;回环自测见上方 `Scripts/test_loopback.py`。

## 架构

```
src/
  main/      # Electron 主进程:窗口与菜单、IPC、系统代理接管/还原、证书(certutil)、进程扫描、引擎宿主
  engine/    # 代理引擎(utilityProcess 子进程):代理服务器、HTTP 中继、MITM 证书、规则引擎、捕获存储
  preload/   # contextBridge:renderer 可用的受控 IPC API
  renderer/  # React UI:流量表、侧栏、筛选、详情、工具栏与状态栏
  shared/    # 三方共享协议类型(Transaction / Rules / EngineStatus / 命令与事件)
Scripts/     # 自动化桥接、测试、性能和构建辅助脚本
```

数据流:`renderer ←(IPC,经 preload contextBridge)→ main(EngineHost)←(utilityProcess MessagePort)→ engine(ProxyServer)`。引擎把流量行(`engine:rows`)、状态(`engine:status`)、断点待决等事件推给 main,main 转发给 renderer;详情查询、规则下发、断点处置等命令沿相反方向传递。

引擎要点:明文 HTTP 走绝对 URI;CONNECT 先应答 `200 Connection Established` 并建立隧道,命中 SSL Proxying 规则时暂停客户端流、嗅探 ClientHello 中的 SNI,用按域签发的证书做 MITM;未命中规则时字节级直通。

## 已知限制

- WebSocket over HTTP/2(RFC 8441)未支持;`ws://`/`wss://` 走 HTTP/1.1 Upgrade。
- 捕获正文默认使用磁盘存储：100,000 条事务、每方向 256 KiB 内存预览、4 GiB 会话正文预算，可在设置调整。配额、写盘或解压失败会显示不完整状态，并拒绝把部分正文导出为完整文件；重复请求和导出按需回读原文。关闭磁盘存储后使用已有内存预算。
- HTTP/1 与 HTTP/2 共用按需缓冲策略。正文修改工具的请求缓冲上限为单请求 32 MiB / 合计 128 MiB；缓冲响应和解压输出上限为 32 MiB，超限明确拒绝，不发送截断的成功响应。普通流式转发不受该修改上限影响。
- 大 JSON 默认展示前 128 KiB 的无高亮预览，避免创建大量 DOM；可主动启用完整 JSON 工具，复制与保存保留完整已捕获正文。视频和 multipart 图片预览在切换、卸载时释放 Blob URL。
- WebSocket 分片捕获按 256 KiB 消息预算处理；脚本改写模式的单帧/重组/解压处理上限为 16 MiB。脚本作用域随连接关闭释放，上游连接池随配置变化失效、空闲回收或停止引擎关闭。
- jq 与会话 JSON/CHLZ 转换在独立 Worker 执行，任务超时 10 秒；jq 限制范围和输出数量，失败会返回错误。会话保存通过临时文件原子替换目标文件。
- 过滤器 `body contains` 等子句走引擎侧搜索,单响应体最多检索前 1 MiB 解码文本。
- 未做代码签名,首次运行安装包时 Windows SmartScreen 可能告警。
- 进程归因基于本机 TCP 连接表,极短连接可能暂时无法归因,引擎会异步补全。
- 透明抓包(不经系统代理的流量)暂不支持,流量入口依赖系统代理接管。
- 通用上游 TLS 信任策略仍保留调试模式；另外独立拒绝已知泄露 eMudhra CA 密钥。
- GUI/CLI 支持原生 `.proxymanlogv2` / `.proxymansessionv2` ZIP 和 HAR；原版双向文件互操作仍待实机验收。
- i18n 中文基于 Proxyman 官方 zh locale 映射(菜单/详情页签/过滤器页签等主要 chrome);部分深层面板文案仍为英文。

## 第三方开源组件声明(Third-party notices)

脚本沙箱 `@libs` 内置的以下第三方库为官方 npm 发行文件,原样内嵌于 `src/engine/scripting-libs/`,随应用自动落盘到 `scripting-modules/@libs/`,许可证见下表：

| 库 | 版本 | 许可证 | 来源文件 |
| --- | --- | --- | --- |
| pako | 2.1.0 | MIT AND Zlib | `dist/pako.min.js` |
| crypto-js | 4.2.0 | MIT | `crypto-js.js` |
| lodash | 4.17.21 | MIT | `lodash.min.js` |

- pako — Copyright © 2013-2023 Nodeca (<https://github.com/nodeca/pako>),MIT(部分 zlib 派生代码遵循 Zlib 许可)。
- crypto-js — Copyright (C) 2009-2013 Jeff Mott, Copyright (c) 2013-2023 Evan Vosberg (<https://github.com/brix/crypto-js>),MIT。
- lodash — Copyright OpenJS Foundation and other contributors (<https://lodash.com/>),MIT。

各库的完整许可证文本见其 npm 包内 LICENSE 文件。

## 实现与验收记录

MCP / headless、GraphQL 匹配、脚本数据契约、原生文件、专用预览、代码生成、终端与设备设置等实现和验收状态见 [功能实现记录](docs/FUNCTIONAL_IMPLEMENTATION.md)（中文）。本地数据和已移除的账号功能说明见 [本地数据与隐私](docs/WORKSPACE_AND_PRIVACY.md)（中文）。
