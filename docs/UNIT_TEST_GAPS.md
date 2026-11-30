# OpenProxyman Windows 单元测试缺口与补齐计划

评审日期：2026-11-29。代码基线：`1e90a64`。

P1 范围为进程和 Worker 故障恢复、异步请求竞态、保存失败后的清理等七组测试。这些路径影响请求能否完成、应用能否恢复服务，以及退出时数据能否落盘。七组已实施，具体结果见文末的 P1 实施记录。

以下优先级表示补测试的顺序。各节保留评审时的缺口证据和验收场景；P1 已补齐，P2 待实施。测试中复现并修复的问题单独列在实施记录中。

## 当前测试基线

评审阶段执行命令：

```powershell
npm run test:coverage -- --reporter=dot --coverage.reporter=json-summary --coverage.reporter=text-summary
```

| 指标 | 结果 |
| --- | --- |
| Vitest 测试文件 | 53 个通过 |
| Vitest 测试用例 | 762 条通过 |
| 行覆盖率 | 40.89% |
| 分支覆盖率 | 32.43% |
| 语句覆盖率 | 37.57% |
| 函数覆盖率 | 25.06% |

覆盖率统计范围包含 UI 和内置第三方脚本库，且运行时提示 `src/renderer/index.html`、`src/renderer/src/monacoSetup.ts` 解析失败并被排除；总百分比只能用于定位候选缺口。Worker 内和 `Scripts` 集成测试的执行也不能仅凭宿主 Vitest 覆盖率判断。

评审阶段核对了 `tests/unit`、`Scripts` 和对应源码，上表为补齐前的测试基线。已有的 [全面审查修复记录](D:/work/open-proxyman-win/docs/evidence/review-fixes-2026-11-29/REPORT.md) 单独记录了此前集成与打包验证结果。

## 优先级与实施顺序

| 顺序 | 优先级 | 测试主题 | 主要风险 | 建议测试文件 |
| --- | --- | --- | --- | --- |
| 1 | P1 | EngineHost 请求生命周期 | 串结果、调用挂起、timer 残留 | `tests/unit/engine-host.test.ts` |
| 2 | P1 | 后台任务异常恢复与关闭 | 导入、导出和 jq 队列停止服务 | `tests/unit/background-tasks.test.ts` |
| 3 | P1 | 脚本 Worker 并发故障恢复 | 请求挂起、恢复后状态丢失 | `tests/unit/scripting-worker-recovery.test.ts` |
| 4 | P1 | 自动保存与退出握手 | 退出前快照未落盘、互斥锁未释放 | `tests/unit/session-autosave.test.ts` |
| 5 | P1 | 应用出站请求边界 | 凭据误用、超时和超限后资源未释放 | `tests/unit/outbound-request.test.ts` |
| 6 | P1 | gRPC 增量帧解析 | 错误拆包、超限或解压导致资源消耗 | `tests/unit/grpc-frame-parser.test.ts` |
| 7 | P1 | 正文搜索异步状态 | 旧结果覆盖新查询、搜索不再重跑 | `tests/unit/traffic-search-lifecycle.test.ts` |
| 8 | P2 | 详情选择竞态 | 显示旧请求详情、失败后停止刷新 | `tests/unit/selected-detail.test.ts` |
| 9 | P2 | 手动保存命令 | 容量判断错误、失败后无法再保存 | `tests/unit/session-commands.test.ts` |
| 10 | P2 | MCP session 和握手文件 | 客户端状态残留、错误清理握手文件 | `tests/unit/mcp-lifecycle.test.ts` |
| 11 | P2 | 反向代理配置恢复 | 端口失败后不能重试、热更新目标错误 | `tests/unit/reverse-proxy-config.test.ts` |
| 12 | P2 | 脚本正文文件读取 | 大文件越界、异常后文件句柄泄漏 | `tests/unit/script-flow.test.ts` |
| 13 | P2 | MessagePack 输入边界 | 恶意或损坏正文导致卡顿、错误展示 | `tests/unit/messagepack.test.ts` |

第一批对应顺序 1 至 4，第二批对应顺序 5 至 7，均已实施；第三批为尚待补齐的 P2 项。

## 第一批测试用例

### EngineHost 请求关联与进程退出

源码：[engine-host.ts](D:/work/open-proxyman-win/src/main/engine-host.ts:196)。

现有 [IPC 契约测试](D:/work/open-proxyman-win/tests/unit/ipc-contract.test.ts:604) 检查通道和结果字段；[启动回滚探针](D:/work/open-proxyman-win/Scripts/verify_startup_rollback.mjs) 覆盖真实 Electron 的启动失败、重试和退出恢复。请求级并发关联和清理仍需直接测试。

- 同时发送不同类型请求，反序返回时，按 requestId 返回各自正确的结果。
- 未知、重复、超时后的迟到回复不影响其他请求。
- 普通请求在 30 秒后超时；Compose 使用正数 `timeoutMs + 5000`，未指定正超时时不误套普通请求期限。
- 成功回复、错误回复和 child 退出都清除对应 pending 与 timer；退出时立即拒绝全部未完成请求。
- 并发调用 spawn 只 fork 一次、只发一次 init；ready 前退出能拒绝启动，之后允许重新 spawn。
- postMessage 同步抛错时，调用失败后不留下 pending 或 timer。

测试方式：mock `utilityProcess.fork`，用 EventEmitter 模拟 child，使用 fake timers。通过公开 spawn/request 接口驱动行为。

### 后台任务队列恢复与关闭

源码：[background-tasks.ts](D:/work/open-proxyman-win/src/main/background-tasks.ts:37)。

现有 [后台任务集成测试](D:/work/open-proxyman-win/Scripts/test_background_tasks.mjs) 覆盖 jq 业务错误恢复、大 JSON 往返、缺失文件和成功写入的临时文件清理，未断言 Worker 崩溃、容量边界与关闭清算。

- Worker error 或意外 exit 时，当前任务 reject，下一项在新 Worker 中继续执行。
- 超过 10 秒时拒绝当前任务，terminate 完成后继续队列；旧 Worker 的迟到事件不能影响新任务。
- 一个执行中加 16 个排队任务时，再提交被拒绝；空位释放后可继续提交。
- postMessage 抛出结构化克隆错误后，后续任务仍可执行。
- stop 同时拒绝执行中和排队任务、清除 timer；之后提交被拒绝，迟到事件不重启 Worker。
- 正常结果、业务失败和进程失败都只结算对应任务一次。

测试方式：mock Worker 与 terminate 完成时机，隔离模块级队列状态；每个用例显式关闭队列。

### 脚本 Worker 并发故障与状态恢复

源码：[scripting-host.ts](D:/work/open-proxyman-win/src/engine/scripting-host.ts:371)。

现有 [脚本生命周期单测](D:/work/open-proxyman-win/tests/unit/scripting-lifecycle.test.ts:25) 主要覆盖 WebSocket scope 释放；[脚本循环保护测试](D:/work/open-proxyman-win/Scripts/test_script_loop_guard.mjs) 已覆盖卡死和单请求恢复，仍缺多个在途调用及完整状态重放。

- 同时挂起 request、response 和 WebSocket RPC，模拟 exit 或宿主超时；全部调用只结算一次，保留原始正文并返回故障信息。
- 并发超时只产生一个替代 Worker；旧 Worker 的迟到回复不污染新连接。
- 重建后恢复 scripts、environments、activeEnvironmentId、executionMode 和 toolEnabled。
- warmup 完成后首个请求使用恢复后的配置。
- postMessage 抛错时返回受控的故障结果，不遗留 timer。
- dispose 与 exit、超时同时发生时，不自动复活；后续显式使用仍遵守现有重新启动语义。

测试方式：扩展现有 Worker mock，允许控制消息、退出、超时和初始化回复；断言可观察输出与配置消息，避免依赖私有 Map 的结构。

### 自动保存与退出保存互斥

源码：[useSessionAutosave.ts](D:/work/open-proxyman-win/src/renderer/src/hooks/useSessionAutosave.ts:12)。

现有 [状态生命周期 E2E](D:/work/open-proxyman-win/Scripts/test_state_lifecycle_ui.mjs) 覆盖正常退出保存及多窗口结果；[详情读取单测](D:/work/open-proxyman-win/tests/unit/traffic-detail.test.ts) 覆盖数据读取与预算，未验证 hook 的保存调度和异常握手。

- 周期保存进行中收到 prepareQuit，等待当前保存后执行最终保存；最终写入完成之后才回复退出握手。
- 手动保存占用 busy 时，周期保存跳过，退出保存等待。
- sessionAutosave 返回 `{ ok: false }` 或抛错时，退出握手带错误，busy 释放；周期保存失败后下一轮可重试。
- 卸载后，挂起的详情读取完成也不再启动文件写入；清除 interval、取消事件订阅并通知 autosaveReady(false)。
- 保持最多 300 条、48 MiB 的快照策略，并将 truncated 结果传给保存 API。

测试方式：使用 hook 测试宿主、fake timers 和可手动完成的 Promise；若为测试提取调度逻辑，保留现有 E2E 验证 hook 与真实退出流程的接线。

## 第二批测试用例

### 应用出站请求的凭据和中止边界

源码：[outbound-request.ts](D:/work/open-proxyman-win/src/main/outbound-request.ts:20)。

现有 [P0 界面测试夹具](D:/work/open-proxyman-win/Scripts/fixtures/p0-ui.cjs) 已覆盖 HTTP/HTTPS 代理认证成功、关闭代理后直连；[资源池回归测试](D:/work/open-proxyman-win/tests/unit/review-regressions.test.ts) 覆盖资源池容量和准备失败恢复。

- 源站认证挑战 `isProxy: false` 不接收代理账号密码。
- 同一请求重复收到代理挑战时不重复提供凭据；关闭 authentication 时不提供凭据。
- 30 秒超时后 reject 且 abort；成功、request error、response error 均清除 timer。
- 响应恰好 8 MiB 可接受，超过 1 字节拒绝并 abort；失败后后续请求仍可使用资源池。
- 代理配置变化时先关闭旧连接、清认证缓存，再应用新代理，验证调用顺序。

测试方式：mock Electron net.request 和 session，保留已有真实代理认证集成测试。

### gRPC 增量帧解析与资源限制

源码：[GrpcFrameParser](D:/work/open-proxyman-win/src/engine/http2.ts:1099)。

原有 [HTTP/2 生命周期测试](D:/work/open-proxyman-win/tests/unit/http2-lifecycle.test.ts) 覆盖 trailers、取消和普通 gRPC 流；评审时尚无 parser 直接单测。

- 5 字节帧头在每个位置拆分、正文分片、多帧粘包、零长度消息，消息顺序和字节保持正确。
- 合法 gzip、损坏 gzip 和未压缩帧，验证输出内容与 compressed 标记。
- 声明超大帧长度、16 MiB 未完成帧缓冲边界，以及超限后的恢复行为。
- 压缩后很小、解压后很大的消息，验证明确的资源限制策略。

本轮确定的策略是：单条消息的 wire payload 和 gzip 解压输出分别最多 16 MiB；超过 wire 上限按声明长度跳过，超过解压上限跳过消息展示，后续正常帧继续解析。原始流量继续完整转发，抓包注释记录省略原因。同一方向同类超限注释去重。复杂度用例在带超时保护的子进程中执行。

### 正文搜索结果失效与重跑

源码：[TrafficStore.runSpecialSearch](D:/work/open-proxyman-win/src/renderer/src/store/traffic.ts:552)。

现有 [debounce 单测](D:/work/open-proxyman-win/tests/unit/traffic-store.test.ts:379) 只断言 timer 已触发；[引擎搜索测试](D:/work/open-proxyman-win/Scripts/test_filter_search.mjs) 没有验证 renderer 的异步结果状态。

- 查询 A 在途时切换到 B，A 的迟到结果和错误不能修改 B 的视图。
- 搜索期间新增流量或再次修改条件，只保留一个在途调用，结束后重跑最新条件。
- reset 后旧返回不能恢复已清空的结果。
- 失败时设置 filterSearchError，修改条件或成功重试后正确清除。
- 本地导入数据与引擎返回结果共同决定可见行。

测试方式：直接 mock api.engineFilterSearch，以可控 Promise 安排返回顺序，并验证最终可见行、错误状态和调用次数。

## 第三批测试用例

### 详情读取的选择竞态和重试

源码：[useSelectedDetail.ts](D:/work/open-proxyman-win/src/renderer/src/hooks/useSelectedDetail.ts:17)。

现有 [renderer 性能夹具](D:/work/open-proxyman-win/Scripts/fixtures/renderer-performance.tsx) 检查刷新节流和单个在途调用，仍需补：

- 选择 A 后立即选择 B，A 最后返回时详情仍为 B；卸载后返回不更新 store。
- 首次读取失败，即使 row 未变化，下一周期仍可重试。
- 仅返回 version 时保留当前详情，下一次请求携带新版本。
- 本地导入详情命中时不调用引擎；清空选择时清空详情。

### 手动保存的容量和异常清理

源码：[sessionCommands.ts](D:/work/open-proxyman-win/src/renderer/src/utils/sessionCommands.ts:14)。

现有 [session-csv.test.ts](D:/work/open-proxyman-win/tests/unit/session-csv.test.ts) 只覆盖 exportNode(csv)。需要验证：

- 取消对话框不读详情、不保存；busy 已占用时不启动第二次保存。
- 恰等于 1.5 GiB 可保存，超过边界不调用 saveSession，并显示明确提示。
- 详情读取或保存抛错时释放 busy、显示错误，后续保存可继续。
- 缺失部分详情时保存可用详情并提示 Saved with gaps；成功写入 version 2。

容量用例直接 mock 返回的字节统计，不分配 GiB 级内存。

### MCP session 和握手文件生命周期

源码：[mcp-server.ts](D:/work/open-proxyman-win/src/main/mcp-server.ts:19)。

现有 [automation.test.ts](D:/work/open-proxyman-win/tests/unit/automation.test.ts:29) 主要直接调用请求处理逻辑，覆盖鉴权、初始化和工具派发。需要补：

- session id、pid 有效性边界；重复 open 不增加数量，close 不存在项保持幂等。
- 每 5 秒清扫只删除退出的客户端，数量回调正确。
- start 幂等，stop 清 timer、session 和连接。
- stop 删除本进程握手文件，保留已被其他 pid 替换的文件。
- 握手文件写入或 rename 失败后的清理与重新启动。
- 请求正好 4 MiB 和超限、非法 JSON-RPC、非对象工具参数。

使用临时目录和模拟进程存活检测，不读取或改写实际用户配置。

### 反向代理配置失败和目标热更新

源码：[reverse-proxy.ts](D:/work/open-proxyman-win/src/engine/reverse-proxy.ts:116)。

已有测试覆盖停止或删除规则时关闭 WebSocket、停止期间修改规则、无 SNI TLS 和下游断开取消上游。需要补：

- 监听端口占用时配置完成且不登记成功 listener；占用释放后可再次配置成功。
- 同 listen key 修改 target 后，新请求到达新目标，已开始的请求保留其目标。
- 重复监听地址规则的选择语义。
- TLS listener 证书初始化失败后，后续配置操作仍可执行。

端口重试和热更新适合使用本地临时服务器；这部分可作为小型集成测试放入现有 Vitest 套件。

### 脚本正文文件大小和句柄释放

源码：[readScriptBody](D:/work/open-proxyman-win/src/engine/script-flow.ts:9)。

现有 [脚本工具测试](D:/work/open-proxyman-win/Scripts/test_script_pm.mjs) 覆盖 bodyFilePath 成功，[引擎评审测试](D:/work/open-proxyman-win/Scripts/test_review_engine.mjs) 覆盖缺失文件。需要直接验证：

- 恰好 32 MiB 成功，32 MiB 加 1 字节拒绝。
- 流读取中途抛错仍关闭 handle；超限也关闭 handle。
- `~/` 和 `~\` 展开正确，返回二进制字节不变。

### MessagePack 不可信输入边界

源码：[messagepack.ts](D:/work/open-proxyman-win/src/renderer/src/utils/messagepack.ts:22)。

现有 [功能补齐测试](D:/work/open-proxyman-win/tests/unit/functional-completion.test.ts:72) 覆盖普通嵌套、二进制、不安全整数和截断字符串。需要补：

- 深度 64/65、超过 100000 元素、伪造超长 array/map 长度。
- 重复键、非字符串键保留为 `$map`；`__proto__` 不污染原型。
- timestamp 32/64/96、负秒数、非法纳秒和未知 extension。
- 非法 UTF-8、保留 tag `0xc1`、尾随数据、非零 byteOffset 的 Uint8Array。

## 测试组织和验收

异步状态测试统一使用 fake timers 和可控 Promise，主动安排乱序、异常及迟到事件。Worker 和 Electron 边界使用 mock；文件句柄、端口绑定等需要真实资源语义的部分使用临时文件或本地服务器。已有真实 Electron、Worker 和代理集成测试继续保留。

每组完成后验证行为输出、异常结果及资源释放；失败恢复用例应继续执行下一项操作，证明恢复后服务可用。避免仅断言私有字段，或只检查 timer 数量而没有验证最终结果。

分批验收命令：

```powershell
# 修改某组后先运行对应测试文件
npx vitest run tests/unit/engine-host.test.ts

# 每批结束运行完整单测和类型检查
npm run test:unit
npm run typecheck

# 全部补齐后重新生成覆盖率
npm run test:coverage
```

如果调整生产代码或进程接线，再执行 `npm test` 中对应集成验证；仅新增隔离测试时先完成上述检查。发现行为缺陷时，先明确正确行为，再让回归用例约束修复结果。

## 覆盖率配置改进

配置位置：[vitest.config.ts](D:/work/open-proxyman-win/vitest.config.ts:11)。

- 将统计范围收敛到可执行的 TS/TSX，排除类型声明、静态资源和内置第三方脚本库，消除当前解析排除提示。
- 分别建立 engine、main、renderer utils/store/hooks 的覆盖基线；补齐关键失败路径后，再逐步设置模块门槛。
- 单独记录 `Scripts` 集成结果。`curlParse.ts`、`openapi.ts`、`protoschema.ts` 已分别有自动发现的脚本测试，不能将 Vitest 的 0% 解读为完全缺测。
- 按本计划中的行为验收测试价值，避免为提高总覆盖率而大量添加 UI 快照或重复实现逻辑的断言。
