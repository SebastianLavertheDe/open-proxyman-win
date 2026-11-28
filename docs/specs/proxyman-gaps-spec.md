# Proxyman Windows 26.3.0 —「尚未复刻」功能实现规格

> 研究对象：本机安装的 Proxyman for Windows `26.3.0`（`C:\Users\say\AppData\Local\Programs\proxyman\`）。
> 用途：为 open-proxyman-win 补齐功能差距的实现规格。
>
> 证据来源缩写：
> - `[asar:dist/main/main.js]` = 解包后 `D:\work\_rea_proxyman_extract\app\dist\main\main.js`（11MB webpack bundle，来自 app.asar）
> - `[asar:dist/renderer/*]` = renderer bundle（renderer.js 7.2MB 及各 chunk）
> - `[i18n blob_3]` = renderer.js 内嵌的英文 UI 字符串目录（已导出至 `D:\work\_rea_proxyman_extract\i18n\`）
> - `[cli --help]` = `proxyman-cli.exe` 只读帮助输出
> - `[userData]` = `C:\Users\say\AppData\Roaming\Proxyman\`（只读观察）
> - `[addon:<file>]` = `C:\Users\say\AppData\Local\Programs\proxyman\resources\assets\addons\<file>`
> - `[docs]` = Proxyman 官方文档（补充核对）
>
> 标注约定：所有结论均来自上述实际观察；推断处标「(推断)」；无法从静态证据确定的标「未确认」。

---

## 1. Charles Converter

### 结论（重要）
**Windows 26.3.0 没有独立的「Charles Converter」工具。** 证据：
- Tools 菜单完整文案 `[i18n blob_3].menuBar.menuTools` 中无 Charles 项；
- 全部 renderer/main bundle 中 `Charles` 仅出现在：CHLZ 会话打开、Charles 格式 cURL 识别、以及无关词（Charleston 等）。

实际提供的 Charles 相关能力有两处：

### 1.1 打开 Charles 会话文件（File → Open File）
- 入口：菜单 File → Open File；文件过滤器包含 `[asar:dist/main/main.js]`：
  - `HTTP Archive (*.har)`、`ProxymanLogV2 (*.proxymanlogv2)`、`ProxymanSessionV2 (*.proxymansessionv2)`、`Charles CHLZ (*.chlz)`
  - 错误文案：`Proxyman only support open HTTP Archive, ProxymanLogV2, ProxymanSessionV2 and Charles CHLZ file.`
- CHLZ 解析算法 `[asar:dist/main/main.js]`（类 `tX`）：
  - CHLZ 本质是 ZIP。遍历 entries，顶层条目名必须匹配正则 `/^(\d+)-([^/\\]+)$/`，即 `<序号>-<文件名>`：
    - `<n>-meta.json` → 流的元数据 JSON
    - `<n>-req.*` → 原始请求体
    - `<n>-res.*` → 原始响应体
  - 有 zip-slip 防护：拒绝绝对路径、盘符（`/^[a-zA-Z]:/`）、路径含 `..`，否则抛 `Unsafe CHLZ archive entry: <name>`。
  - meta.json 关键字段（`buildFlow`）：`scheme`、`host`、`actualPort`（必需，正整数）、`clientAddress`、`clientPort`、`remoteAddress`、`protocolVersion`、`times.start`（时间戳）、`request.header.firstLine`（`METHOD URI HTTP/x.x` 正则解析；HTTP/2 时用 `:method`/`:path` 头）、`request.header.headers`、`query`、`response{...}`。
  - 解析失败的单个条目静默跳过（`catch → []`）；按 `index` 排序重建会话。

### 1.2 Charles 风格 cURL 自动转换（Compose / Copy as cURL 的反向）
- 入口：Compose Request 的 Import from cURL（`ui:compose.dropdownMenuComposeTemplate.importFromCurl`）。
- 检测：`detectCharlesProxyCurlFormat(curl)` = 同时包含 `--data-binary` 与 `--compressed` `[asar:dist/main/main.js]`（`Gue.parseCURL`）。
- 转换：`convertCharlesProxyCurlToNormalCurl` — 剥掉 Charles 附加的结尾 URL 引用、取 `curl`/`curl.exe` 命令头、重组为 ``curl '<url>' \` 形式并把 `--data-binary` 替换为 `--data-raw`；再走常规 cURL 解析器。
- 若非 Charles 格式：先移除 `--location/-L`。

### 边界行为
- CHLZ 中缺失 `scheme`/`host`/`actualPort` 的流被丢弃；`times.start` 缺省 `Date.now()`。
- meta.json 解析失败 → 丢弃该条目，不中断整体导入。

来源：`[asar:dist/main/main.js]`（`getFlowsFromCHLZFile`、`readArchiveEntries`、`buildFlow`、`Gue.parseCURL`）、`[i18n blob_3].menuBar.menuFile`。

---

## 2. Swagger / OpenAPI 导入

### 结论（重要）
**Windows 26.3.0 没有 Swagger/OpenAPI 导入功能**（无「导入生成 GraphQL query / Mock」之类行为）。i18n 目录中无任何 import-swagger 文案；main.js 中 Swagger/OpenAPI 相关代码全部是**导出**。实际能力：

### 2.1 从抓包导出 OpenAPI / Swagger
- 入口：主表格选中流 → 右键 → Export → `OpenAPI`（子菜单：`HTML...`；同一级还有 `YAML Schema...`）`[i18n blob_3].contextMenuFlowTableView`。
- 行为 `[asar:dist/main/main.js]`：
  - 按选中的 flows 的 `host` 分组；单 host → `exportSingleYAMLShema`（单文件）；多 host → `exportMultipleYAMLShema`（生成 `<name>_MM_DD_YYYY_HH_mm_ss.folder` 目录，每个 host 一个文件）。
  - 规格生成：`generateSpec(har, { relaxedMethods: true })` — 输入是先把 flows 转成 HAR（`getHTTPArchiveFile`），再生成 OpenAPI YAML（`yamlSpec`）。
  - Swagger HTML：`exportSwaggerHTML`/`exportSingleSwaggerHTML` — 生成内嵌 `swagger-ui-dist@5`（CDN: `cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css`）的单文件 HTML，标题 `API Documentation`，最大宽度 1460px。
- 完成后 `exportFile` 走系统保存对话框，默认目录 `getDefaultExportPath()`。

### 2.2 OpenAPI Streaming 合并查看
- 响应检查器有一个 tab：`This tab will try to merge all 'content' key in OpenAPI Streaming Mode Response. Support /completion and /response endpoint` `[asar:dist/renderer/4432.renderer.js]`、`[i18n blob_3].tabs.openaiTab`——针对 AI 流式响应（/completion、/response）把多个 SSE chunk 的 `content` 合并显示。

来源：`[asar:dist/main/main.js]`（`exportSingleYAMLShema`、`exportSwaggerHTML`、`generateSwaggerHTML`）、`[i18n blob_3].contextMenuFlowTableView`。未确认点：`generateSpec` 依赖的具体 openapi 生成库名（bundle 内已混淆）。

---

## 3. CLI（proxyman-cli.exe）

### 3.1 基本信息
- 二进制：`C:\Users\say\AppData\Local\Programs\proxyman\proxyman-cli.exe`（92MB，Swift Argument Parser 风格帮助），`--version` → `1.0.0`。
- CLI 与 GUI **不是**直接进程内通信，而是 HTTP：GUI（Electron main）起一个本地 HTTP Server，CLI 读握手文件后 POST 命令。

### 3.2 完整子命令（`proxyman-cli --help` 原文）
```
Commands:
  export --output <file> [--mode all|enabledRules]
  import --input <file> [--mode append|override]
  proxy <on|off>
  proxy-host
  clear-session
  scripting <on|off>
  maplocal <on|off>
  breakpoint <on|off>
  export-log --output <path> [--mode all|domains] [--domains <host>] [--format proxymanlogv2|har|raw] [--since <flow_id>]
  custom-cert add|replace client <certificate.p12> --password <password> --host <host> [--port <port>]
  custom-cert remove client --host <host> [--port <port>]
  activate <license_key>
  unlink
  quit
Options: -h, --help / --version
```
子命令细节（各 `--help` 输出）：
- `export`：`-m/--mode`（all 默认 / enabledRules），`-o/--output`。导出所有调试工具规则。
- `import`：`-m/--mode`（append 默认 / override），`-i/--input`。
- `export-log`：mode `all|domains`（默认 all）；`--domains` 可重复；无端口 host 匹配所有端口（`localhost` 也匹配 `localhost:3000`），带端口则只导出该端口（例 `--domains localhost:3000`）；`--since <flow_id>` 导出该 flow id 之后的流；format 默认 `proxymanlogv2`，可选 `har`、`raw`。
- `custom-cert`：kind 只支持 `client`；`--port` 缺省 443。
- `activate <license_key>` / `unlink`（unlink 解绑本机 license）。
- `quit`：`It quits through Proxyman's own quit, which turns the system proxy off first.`（先关系统代理再退出，headless 与窗口模式都支持）。

### 3.3 IPC 机制（GUI 侧实现，`[asar:dist/main/main.js]` 类 `RFe` = CLIHTTPServer）
- GUI 启动时 `startCLIHTTPServer()`：监听 `127.0.0.1`，端口在 **49152–65535** 随机取（`NFe.setBasePort(49152); setHighestPort(65535)` + get-port）。
- 握手文件：`userData/proxyman-cli-handshake.json`，内容 `{port, token, pid}`，写盘 mode `0600`（384）；退出时删除。实测 userData 路径 `C:\Users\say\AppData\Roaming\Proxyman\`（headless 判断也读这个文件拿 pid）。
- 协议：CLI 读握手文件 → `POST http://127.0.0.1:<port>/cli`，header `Authorization: Bearer <token>`（token = `crypto.randomBytes(32).toString("base64")`）；body `{command, params}` JSON。
- 限制：body ≤ 1MB（`MAX_BODY_SIZE=1048576`，超限 413）；server timeout 60s；仅允许 POST（否则 405 `Only POST method is allowed`）；路径非 `/cli` → 404；token 不符 → 401；JSON 解析失败 → 400；其他异常 → 500 `Internal error: <msg>`。
- GUI 端 commandHandler 与 MCP 服务器共用同一个 `MCPCommandHandler.handleCommand`（响应经 `redactResponse` 脱敏）。CLI 动词到命令的映射（推断自 routeCommand 命令名，命令名为 snake_case）：`proxy→set_system_proxy`、`proxy-host→get_system_proxy_status/get_proxy_host`、`export→export_config`、`import→import_config`、`export-log→export_log`、`clear-session→clear_session`、`scripting|maplocal|breakpoint on|off→toggle_tool{tool,enabled}`、`custom-cert→custom_cert{action,kind,host,port,certificate_path,password}`、`activate→activate_license`、`unlink→unlink_license`、`quit→quit_app`。「(推断)」：CLI exe 中确认存在字符串 `proxyman-cli-handshake` 与 `Bearer`，具体动词→命令映射未从 CLI 侧逐一确认。
- `custom_cert` 行为 `[asar:dist/main/main.js].handleCustomCert`：action 仅 `add|replace|remove`，kind 仅 `client`；`remove` 删除匹配 host+port（或文件名）的全部条目（返回 `removed_count`）；`add/replace` 需 `certificate_path` + `password`，P12 校验失败报 `Invalid P12 file or incorrect password`；`replace` 先删旧再插新。持久化 `client-certificates.json`。

### 3.4 MCP 服务器（同机制，命令面更大）
- Preferences → MCP tab：`Enable MCP Server`、`Running on port …`、Redaction 开关、Claude Code / Codex 一键配置。握手文件 `mcp-handshake.json`（同 `{port, token, pid}` 格式，类 `DFe`）；mcp-server.exe（94MB）与 GUI 内的 HTTP 服务配合（`__dirname/../../mcp-server/dist`）。
- MCP 命令清单（`routeCommand` 全量，`[asar:dist/main/main.js]`）：`get_version`、`get_system_proxy_status`/`get_proxy_host`、`get_proxy_status`、`get_flows`、`get_flow_detail`、`get_traffic_overview`、`clear_session`、`export_log`、`export_flows`、`export_flow_curl`、`export_config`、`import_config`、`list_rules`、`create_breakpoint`、`create_map_local(_from_flow)`、`create_map_remote`、`create_blacklist`、`create_allow_list`、`create_scripting_rule`、`create_reverse_proxy`、`create_network_condition`、`create_dns_spoofing`、`list_network_conditions`、`list_dns_spoofing`、`update_*`（8 种规则）、`delete_rule`、`toggle_rule`、`toggle_tool`、`toggle_no_caching`、`toggle_recording`、`toggle_ssl_proxying_domain`、`enable/disable_ssl_proxying`、`get_ssl_proxying_list`、`list_reverse_proxies`、`list_pending_breakpoints`、`resolve_breakpoint`、`create_compose_http(_from_flow)`、`get/update/send/delete_compose_http`、`list_websocket_sessions`、`get_websocket_messages`、`close_websocket_session`、`get_certificate_status`、`install_certificate`、`install_root_cert`、`custom_cert`、`uninstall_certificate`、`get_external_proxy`、`set_external_proxy`、`set_system_proxy`、`list_tool_status`、`get_terminal_manual_command`、`inject_terminal`、`inject_electron`、`run_guided_setup`、`open_session_file`、`open_proxyman_screen`、`list_script_templates`、`list_setup_workflows`、`list_popular_workflows`、`activate_license`、`unlink_license`、`quit_app`。
- Rule type 名映射：`allow_list→whitelist`、`map_local→maplocal`、`map_remote→mapremote`、`network_throttling→network_condition`。
- Headless 模式：GUI 支持 headless 运行（`open_proxyman with headless`；env `PROXYMAN_HEADLESS_VERBOSE=1` 显示日志；`DISABLE_PROXY` env 跳过系统代理）。已有实例在跑时再启动会打印 `Proxyman is already running (pid N). MCP and proxyman-cli work with it; quit it first to run headless.` 并 exit(1)。

来源：`[cli --help]` 全部输出、`[asar:dist/main/main.js]`（`RFe/DFe` 类、`routeCommand`、`handleCustomCert`、`handleExportConfig`）、exe 字符串抽样。

---

## 4. Bypass Proxy List（绕过代理列表）

### 入口与 UI
- **入口：SSL Proxying List 工具的 bottom bar** 按钮 `Bypass Proxy Setting...`（`[i18n blob_3].sslProxying.sslProxyingBottomBar`）；该工具从 Tools → `SSL Proxying List...` 打开（无独立菜单项、无 command palette 项）。
- UI（`windows.bypassProxySettings`）：
  - 标题：`Bypass Proxy Settings for these List & Domain:`
  - 多行文本框（h-40, w-600 dialog），placeholder 为默认列表 `dns.google, one.one.one.one, beacons.gvt2.com, beacons2.gvt2.com, ocsp.digicert.com`
  - 提示：`Support Wildcard (* and ?); Separate by Comma.`
  - 按钮：`Reset to Default`（填回内置默认列表）、`Cancel`、`Done`（Ctrl+Enter 也可提交）
  - 问号按钮打开 `https://docs.proxyman.com/basic-features/bypass-proxy-list`
- 加载/保存 IPC：`SSL_PROXYING_SERVICE_GET_BYPASS_PROXY_ENTRIES` / `SSL_PROXYING_SERVICE_UPDATE_BYPASS_PROXY_ENTRIES {domains: "a, b, ..."}` `[asar:dist/renderer/renderer.js]`。

### 语义（关键）
属于 **SSL Proxying 工具**的应用内语义，不是系统代理 bypass：命中 bypass 列表的 host **不进行 HTTPS 解密**（`shouldIntercept → false`），即使它同时也在 Include List `[asar:dist/main/main.js]`（SSL Proxying service `shouldIntercept(host, port, client)`）。

完整优先级（自上而下短路）：
1. `port === 80` → true（明文，无需解密）
2. `host === "cert.proxyman.io"` → true（证书校验助手）
3. SSL Proxying 工具未启用 → false（纯隧道）
4. Exclude 条目（类型 CLIENT，按 client 名匹配）enabled → false
5. Exclude 条目（host 精确/DOMAIN）enabled → false
6. **Bypass 条目（DOMAIN 精确匹配）→ false**
7. Exclude 条目（WILDCARD 通配）→ false
8. **Bypass 条目（WILDCARD 通配）→ false**
9. Include 条目（CLIENT）→ true
10. Include 条目（DOMAIN 精确）enabled → true
11. Include 条目（WILDCARD）→ true
12. 都不中 → false（不解密）

### 通配符规则
- 条目类型 `DOMAIN` / `WILDCARD`（持久化 JSON 可见）；通配符支持 `*` 与 `?`（UI 文案 + 底层用 npm `matcher` 库做 pattern→regex `[asar:dist/main/main.js]`，`mg` 函数）。
- SSL Domain 对话框提示 `Only Host: without Port, Path and Query`、`Support wildcard: * and ?`。

### 数据结构与持久化
- `userData/user-data/ssl-proxying-list-tool.json`（实测文件）：
```json
{"isSSLProxyingTool":true,
 "entries":[{"isEnabled":true,"name":"api.cheduoh.com","type":"DOMAIN"}],
 "excludeEntries":[],
 "bypassProxyEntries":[{"isEnabled":true,"name":"dns.google","type":"DOMAIN"}, …]}
```
- 默认 bypass 列表（`Reset to Default` 与首次初始化）：`dns.google`、`one.one.one.one`、`beacons.gvt2.com`、`beacons2.gvt2.com`、`ocsp.digicert.com` `[asar:dist/renderer/renderer.js]` 常量 `S1`。

### 相关但不同的另一个 bypass
- **External Proxy 的 Bypass List**（`APP_CONFIG_KEY_EXTERNAL_PROXY_BYPASS_LIST`）：对话框文案 `Bypass List for External Proxies:`，示例 `localhost, mydomain.com, *.api.com`，开关 `Always bypass external proxies for localhost`——这是「出站链到外部代理时哪些 host 不走外部代理」的语义，注意不要混淆。

来源：`[i18n blob_3]`、`[asar:dist/main/main.js]`、`[asar:dist/renderer/renderer.js]`、`[userData]/user-data/ssl-proxying-list-tool.json`。

---

## 5. Custom Header Columns（自定义列）

### 入口
- Tools → `Customize Columns...`（`[i18n blob_3].menuBar.menuTools`）；command palette `Custom Columns`（描述：`Customize columns in the session list to display headers or fields.`）；表格头右键菜单（`contextMenuHeaderFlowTableView`）。
- 表格内右键自定义列：`Add Column... / Delete / Enable / Disable`（`customColumn.contextMenuCustomColumnTable`）。

### UI（Add Column 对话框）
`[asar:dist/renderer/renderer.js]`（dialog 实现）：
- 当新增的是 Request 列时标题 `Enter Request Header Name`；Response 列则 `Enter Response Header Name`。
- 还有一个文本输入 `Content-Type`（placeholder，id `textInputContentType`）——可选的内容类型过滤条件。
- 按钮 `Add` / `Cancel`（Enter 提交、Escape 取消）。
- **没有** JSONPath / JQ 自定义列输入（Windows 版仅支持 header 名 + Content-Type 过滤）。「与 macOS 版差异未确认」。

### 数据结构
- 列 field 命名：`requestHeaders_<HeaderName>` / `responseHeaders_<HeaderName>`（前缀常量 `Hp="requestHeaders"`, `Up="responseHeaders"`）`[asar:dist/main/main.js]`。
- CSV / Markdown 导出时的列标题：`Request Header: <Name>` / `Response Header: <Name>`（`getHeaders()`：`field.split("_")` 取第二段）。
- 取值：`getCustomColumnData(flow, column)` 按 field 前缀从 flow 的 request/response headers 取对应 header 值。

### 持久化与 IPC
- 配置键（config.json）：`APP_CONFIG_KEY_CUSTOM_COLUMN_REQUEST_HEADERS`、`APP_CONFIG_KEY_CUSTOM_COLUMN_RESPONSE_HEADERS`；对话框窗口状态键 `WINDOWS_CUSTOM_COLUMN_TAB`。
- IPC channels：`CUSTOM_COLUMN_SERVICE_GET_REQUEST_HEADER_COLUMNS`、`CUSTOM_COLUMN_SERVICE_ON_ADD_REQUEST_HEADER_COLUMN`、`CUSTOM_COLUMN_SERVICE_ON_DELETE_REQUEST_HEADER_COLUMN`、`CUSTOM_COLUMN_SERVICE_ON_RESET_COLUMNS`（+ 对应 RESPONSE 系列）。
- 自定义列参与导出：CSV（`asCsv`）、Markdown Table；列状态另存 `APP_CONFIG_KEY_TABLE_VIEW_COLUMNS_STATE_V4`（实测 config.json 中有该数组）。

来源：`[i18n blob_3].customColumn`、`[asar:dist/renderer/renderer.js]`、`[asar:dist/main/main.js]`、`[userData]/config.json`。

---

## 6. Filter 中的 JSONPath / JQ 响应查询

### 位置与模式
- 位置：Request/Response 检查器的 JSON tab 顶部 filter bar（`filterBarJsonTab`）。模式枚举：`Search / Filter / JSON Path / JQ` `[asar:dist/renderer/renderer.js]`。
- 模式菜单（`menuFilterBarJsonTreeView`）：`Search`、`Filter`、`JSON Path`、`jq`、`How to use` → 打开 `https://docs.proxyman.com/basic-features/jsonpaths` 与 `https://docs.proxyman.com/basic-features/jq` `[asar:dist/renderer/4432.renderer.js]`。
- 输入框 placeholder：
  - JSON Path：`e.g. $.users[0].name (Ctrl+Shift+F)`
  - JQ：`e.g. .[42] | {name: .last_name} (Ctrl F)`
  - Search：`Search all Keys/Values`；Filter：`Filter JSON keys/values`
- 作用对象是 JSON tree view 的显示过滤（不修改原数据）。当前用户配置显示模式被持久化：`APP_CONFIG_JSON_TREE_VIEW_FILTER_MODE_IN_REQUEST_PANEL / …_RESPONSE_PANEL`（实测值为 `"JSON Path"`）。

### JSON Path 行为
- 引擎：renderer 内打包的 npm **jsonpath** 库（s3u/jsonpath：`Handlers/Parser/grammar/generated parser`，含安全断言 `Unsafe key in JSONPath`；API `.query/.nodes/.value`）`[asar:dist/renderer/3524.renderer.js]`。评估在渲染进程内完成（无独立 IPC）。
- 失败时显示提示视图（`Learn how to use Filter with JSON Path...` 链接到 docs）。

### JQ 行为
- 引擎在 **main 进程**：IPC `JSON_FILTER_SERVICE_PROCESS_JQ_FILTER`，参数 `{jqExpression, jsonData}` `[asar:dist/main/main.js]`。
- 内置完整 jq 方言实现（`compile(expr)` → Scanner→parse→optimize→evaluate，`evaluate(json)`；带 `patternCache` 按表达式缓存编译结果）。
- 错误/空结果文案：`JQ processing failed or returned no results`；空表达式直接返回 `JQ expression is required`。
- 支持管道等 jq 语法（placeholder 示例 `.[42] | {name: .last_name}`；bundle 内含 jq 的 parse/optimize 管线；具体支持的内建函数集未逐项确认「未确认」）。

### 其他过滤相关
- 主表格过滤（FILTER_CONFIGS）：`{matching: "Contains"|"…"，key: "URL"|"Host"|"Query String"|"Request Header"|"Response Header"|"Request Body"|"Response Body"|"Method"|"Status code"|"GraphQL"|"Comment"|"IP Address"|"WebSocket Message"，textInput, isOn}`，组合 `FILTER_CONFIG_AND_OR: "AND"|"OR"`（实测 config.json）；Case Sensitive/Insensitive 开关（`menuFilterHeader`）；Recent/Saved filters（`UserCustomFilterService.json`、`savedJsonFilterRow`、`saveJsonFilterDialog`）。

来源：`[i18n blob_3].filterBar*`、`[asar:dist/renderer/3524.renderer.js]`、`[asar:dist/main/main.js]`（JSON_FILTER_SERVICE）、`[userData]/config.json`。

---

## 7. Scripting 工具

### 入口
- Tools 菜单区：`Scripting`（toggle，快捷键 Ctrl+Shift+ 前缀组）、`Breakpoint` 等；command palette `Scripting` / `Toggle Scripting`；底部导航栏 `Scripting`；flow 右键 → `Scripting...`；独立菜单 `Scripting`（`Beautify...`、`Save and Activate`、`Script List...`）。

### UI 结构（规则表 + 编辑器）`[i18n blob_3].scripting`
- 规则树表格（名称/匹配规则/Method 列；filter 输入 `Filter (Show: Ctrl F, Hide: ESC)`；菜单模式 Name/Matching Rule/Method）：右键/下拉：`New Rule...`、`New Folder`、`Edit`、`Duplicate`、`Delete`、`Enable Rule`、`Rename Folder`、`Reorder Rule`、`Relocate to... (to Root)`、`Import Settings`、`Export Settings...`、`From Proxyman...`、`Only Scripts...`、`Scripts and All Imported Files...`。
- 编辑器（Monaco）：`Run Script on:` 复选 `Request`（`Run onRequest() function`）/ `Response`（`Run onResponse() function`）/ `Modify WebSocket Messages`（`onWebsocket() can edit, drop and send WebSocket messages: each text and binary message waits until it returns. It applies to new WebSocket connections.`）/ `Run as Mock API`（`If Mock API is enabled, the request never hits your server. You have to provide the response. It's useful for testing.`）；Matching Rule 区域；底部 `Beautify (Ctrl+B)`、`Save & Activate (Ctrl S)`、`Templates`（`Browse built-in script templates`）、`Show Console Log Panel`、`Use 'npm install'`、`More`。
- Console Log 面板：日志类型过滤 `User Logs / Errors / Warnings / System`；`Clear Console Log`；More 菜单：`Scroll to the bottom when there are new logs in Console Log`、`Hide Proxyman Logs in Console Log`、`Toggle Console Log Panel`。
- More 菜单（工具菜单）：`Scripting Docs...`、`Addon Docs...`、`Built-in JS Libraries Docs...`、`Environment Variables Docs...`、`Snippet Code Docs...`（`Open a list of useful snippet code`，跳 docs）、`Write your Custom Addons...`、`Open Custom Addons Folder...`、`Import JSON or Other File...`、`Reset Shared State`、`Configs`。
- npm install popover：显示 `Run this in your terminal. Replace <pkg> with the package you want to use.` + `Copy Command`。Windows 生成的命令 `[asar:dist/main/main.js]`：`Set-Location -LiteralPath '<scripting dir>'; npm.cmd install --prefix . <pkg> --ignore-scripts --no-audit --no-fund`。

### 执行引擎 `[asar:dist/main/main.js]`
- Node `vm`：`vm.createContext(engineContext)` + `runInNewContext`；编译器生成 wrapper，入口 `async function __main(context, isRequest, url, request, response)`：
  - isRequest → `onRequest(context, url, request)`（支持 sync 与 async）
  - else → `onResponse(context, url, request, response)`
  - 未定义对应函数 → 返回 undefined（不修改流量）
  - WebSocket：`onWebsocket(context, url, request, response, message)`（async 支持，内部 `complete(true/false, value/error)` 协议；默认动作 `{action:"forward"}`）
- 注入的全局函数：
  - `writeToFile(content, filePath, opt)`：`content` 为 Buffer/Uint8Array/ArrayBuffer 或 `opt.binary===true` 时按二进制写；object 用 lossless JSON stringify；number 转字符串。
  - `abort()`：`throw new Error('Abort this')`（内部错误码 `ABORT_THIS="Abort this"`）。
  - `sleep(time)`：Promise + setTimeout（有 `checkSleepWithoutAwait` 检查：sleep 未 await 会告警）。
  - `clearSharedState()`：清空全局 `sharedState` 对象（for-in delete 实现）。
  - `__stringifyJSON`（lossless 数字安全 stringify，供 writeToFile 用）。
- `sharedState`：全局单例对象，跨脚本/跨 flow 持久共享；`Reset Shared State` 菜单清空。
- 执行结果处理：`addCommentAndFlowStyle(flow, result)`（脚本可设置 comment/color）；`buildRequest(result, urlEncoding)` / `buildResponse(result)` 重建 HTTP 消息（Content-Length 重算；customPreviewerTabs → customTabData）。

### context 对象完整结构
- context = `{ scriptName, matchingRule, matchingMethod, isEnableOnRequest, isEnableOnResponse, filePath, flow, urlEncoding:true, sharedState }`
- `flow`（类 `qZ`）：`{ id, clientName, clientPath, remoteDeviceName(按 DEVICES_NICK_NAME_MAP 别名), remoteDeviceIP, clientIpAddress, clientPort, serverIpAddress, serverPort, mapRemoteOriginalURL }`
- **request 对象**（类 `WZ.toObject`，按 Content-Type 解析）：
  - `host, port, path, scheme, method`
  - `headers`（HTTP/2 时大小写不敏感包装；脚本修改后 Host 头会被按 URL 重写，除非 `preserveHostHeader`）
  - `queries` `{k: v | v[]}`
  - `body`：JSON / GraphQL → **解析后的 JS 对象**；TEXT / XML / M3U8 → 字符串；FORM(URLEncoded) → **对象**（`URLSearchParams` 解析，重复 key 合并为数组）；IMAGE / BINARY / OTHER / MULTIPART → 原始 Buffer
  - `multipart`：`[{name, fileName?, contentType?, data}]`（`buildScriptingMultipartParts`）
  - `rawBody`：string（image 时为 Buffer）
  - `bodyFilePath`：设置后用本地文件做 body（Map Local 同款，`<FILE_URL>` 支持）
  - `preserveHostHeader`（bool）、`isURLEncoding`（默认 true，重建时决定 queries 是否 encode）
  - `comment`, `color`, `customPreviewerTabs`（脚本可给 flow 加自定义预览 tab）
- **response 对象**（类 `GZ.toObject`）：`{ httpVersion, statusCode, headers, body(同上规则), rawBody, bodyFilePath, color, comment, customPreviewerTabs }`
- **websocket message 对象**：`{ type: "text"|"binary"|"ping"|"pong"|"close", from: "client"|"server", data: string, rawData: Uint8Array, closeCode }`；返回值语义：返回 message（含修改）→ 发送；`return null` → 丢弃；无返回 → 原样转发；`abort()` → 双侧关闭；`sendToClient(data)` / `sendToServer(data)` → 注入新消息（String 文本 / Uint8Array 二进制）。Ping/pong/close 始终透传给脚本但不可改类型。
- body 回写序列化（`getBodyBufferFromJSBody`）：multipart 数组 + Content-Type multipart → 重新组包（boundary 取自 headers）；Buffer 原样；object + FORM → `k=v&…`（encodeURIComponent）；object → JSON.stringify；其余 `String()`。

### require 体系与沙箱 `[asar:dist/main/main.js]`（类 `a1`）
- `@libs/<file>` → 内置库目录（安装目录 `assets/addons/libs`）；`@addons/<file>` → 用户 Addons 目录（`userData/addons/`，首次从内置拷贝）；`@users/<file>` → 用户自定义文件目录；普通路径 → 按文件路径加载（二进制内容返回 Buffer）；npm 包 → 从 Proxyman 的 scripting packages 文件夹解析（`require.resolve(pkg, {paths:[scriptingNodeModules]})`），若包装了 Node 内置模块会报错。
- **被屏蔽的 Node 内置模块**：`child_process, cluster, dgram, dns, fs, http, http2, https, inspector, module, net, os, perf_hooks, process, readline, repl, tls, tty, vm, worker_threads`（错误文案：`Node module "x" is not available in Proxyman Scripting. Use pure JavaScript npm packages or the built-in scripting globals instead.`）。
- npm 包必须在指定 scripting 包目录内安装，否则报 `Package "x" must be installed in Proxyman's scripting package folder. Run: npm install --prefix . <pkg> …`（配置 IPC `EVENT_INVOKE_GET_SCRIPTING_PACKAGES_FOLDER_PATH`）。

### 内置 JS 库（Addons）`[addon:*]`
格式：文件头 JSON 注释 `{name, description, author, tags}` + `exports.*`。清单（`resources/assets/addons/`）：
- Base64（atob/btoa/base64Decode；btoa 自动处理 ArrayBuffer）、BeautifyJSON、UglifyJSON、FormatJSON/FormatCSS/FormatXML、MinifyJSON/CSS/XML、CamelCase/KebabCase/SnakeCase/StartCase、CryptoJS（crypto-js 3.3.0：encrypt/decryptAES、DES、Rabbit、HmacSHA256）、MD5、SHA1/SHA256/SHA512（libs/hashes.js）、JWTDecode、JSONValidator、DateToTimestamp、DateToUTC、EncodeURI/DecodeURI、JsonToQuery、QueryToJson、Hex2rgb、Pako（gzip）、UUID、HelloWorld。
- `libs/`：`atob.js, btoa.js, base64.js, crypto-js.min.js, hashes.js, lodash.js, pako.js, vkBeautify.js`。
- 用户 Addons 目录（实测 `userData/addons/`）是内置 addons 的拷贝，用户在此添加自定义 addon；`Open Custom Addons Folder...` 直达。

### Script Templates（编辑器 Templates popover）`[i18n blob_3].scripting.scriptTemplates`
- 弹窗：`Script Templates`，副标题 `Start from a ready-made script. Copy it, or replace the script in the editor.`；过滤框 `Filter by name, description, or code`；每个模板有 title/summary/icon/tint/keywords/badge（`onRequest` / `onResponse` / `onWebsocket` / `Mock API` / `Modify Messages` 帮助文案）；操作：`Copy the code`（粘贴进自己的函数）或 `Replace`（整脚本替换 + 自动设置 Request/Response/Mock/WS 复选框；Ctrl+Z 可撤销）；底部 `See All Snippet Code`（打开 docs）；提示 `Use your AI agent with Proxyman MCP to write complex scripts.`
- 模板清单（26 个）：Block Requests by Regex、Bypass CORS、Change Status Code、Decode JWT、Drop WebSocket Messages、Highlight & Comment、Log Request & Response、Log WebSocket Messages、Map Local File、Mock JSON Response、Modify Form Body、Modify GraphQL Response、Modify Headers、Modify JSON Request Body、Modify JSON Response Body、Modify JSON WebSocket Messages、Modify Query Parameters、Redirect to Another Host、Replace Text in WebSocket Messages、Reply to a WebSocket Message（`Answer a message of the client from the script with sendToClient(). The server never sees it.`）、Report Errors to a Webhook、Reuse Auth Token（`Save the token from the sign-in response, then add it to the next requests.`）、Rewrite URL Path、Save Response to File、Simulate Server Error、Simulate a WebSocket Disconnect。
- 默认模板全文（`getDefaultTemplate`，onRequest + onResponse 完整注释示例）与 WebSocket 模板（`getWebSocketTemplate`，onWebsocket 注释全文）已从 main.js 提取（见上文 API 描述；完整文本在 bundle `O1` 类）。Templates popover 的各模板预览代码在 renderer chunk 中（`preview` 属性）；因 bundle 混淆未逐一导出「未确认」。

### 持久化
- 规则树：`userData/` 下 `ScriptingFiles-RuleTree.json`（同族文件还有 `MapLocalFiles-RuleTree.json`、`BreakpointFiles-RuleTree.json`）；脚本文件本体在 `userData/scripts/`。
- 配置键：`APP_CONFIG_KEY_SCRIPTING_TOOL_IS_ENABLED`、`APP_CONFIG_KEY_SCRIPTING_EDITOR_CONSOLE_VIEW_SIZE`、`APP_CONFIG_KEY_IS_SCROLL_TO_BOTTOM_IN_SCRIPTING_CONSOLE_VIEW`、`APP_CONFIG_KEY_IS_HIDE_PROXYMAN_LOGS_IN_SCRIPTING_CONSOLE_VIEW`、`APP_CONFIG_KEY_SCRIPTING_EDITOR_ENTRY_LOG_TYPES`。
- 导入/导出：`Only Scripts...`（仅 .js 文件）与 `Scripts and All Imported Files...`（脚本 + 其 require 的本地/JSON 文件打包）「导出归档具体格式未确认」。

来源：`[i18n blob_3].scripting`、`[asar:dist/main/main.js]`（`WZ/GZ/jZ/qZ/YZ/a1`、wrapper、模板类）、`[addon:*]`、`[userData]`。

---

## 8. HAR 导出保真度

### 信封 `[asar:dist/main/main.js]`
`log = {version:"1.2", creator:{name:"Proxyman", version:<app version>}, pages, entries}`；保存对话框名 `as HAR (HTTP Archive)`。

### entry 字段（实测构建代码 `getEntry`）
- `startedDateTime`：moment 格式 `"YYYY-MM-DDTHH:mm:ssZ"`（本地时区偏移）
- `time`：`flow.duration`，无则 `0`
- `cache`: `{}`；`timings`: **全部 -1**：`{blocked:-1, dns:-1, connect:-1, send:-1, wait:-1, receive:-1, ssl:-1}`
- `comment`：flow 有 comment 才输出
- **Proxyman 私有下划线字段**（这是与标准 HAR 的差异点，任务中猜的 `_headersSize/_cookies/_timing` 实际不存在）：
  - `_id` = `idForFlowFromFile`（字符串 id）
  - `_name` = 同 `_id`
  - `_isIntercepted`（bool）
  - `_isHTTPS`（bool）
  - `_clientAddress`、`_clientPort`、`_serverPort`
  - `serverIPAddress`（**标准字段**，来自 httpSummary.serverIpAddress）
  - `_webSocketMessages`（仅当该流是 WebSocket 且有消息时）

### request
- `{method, url, httpVersion, cookies, headers, queryString, postData?, headersSize:-1, bodySize}`
- `headersSize` 恒为 **-1**（未测量）；`bodySize` = `bodySize>=0 ? bodySize : -1`
- `cookies`：从请求 `Cookie` 头解析为 `[{name, value}]`（cookie 库 parse）
- `queryString`：flow.queries → `[{name, value}]`
- `postData`：仅当有 Content-Type 且 body 非空；**IMAGE / ZIP 类型跳过**；`{mimeType, text, params}`；`params`：`application/x-www-form-urlencoded` → `{type:"form-urlencoded", value:{k:v}}`

### response
- `{status, statusText, httpVersion, cookies, headers, content, redirectURL:"", bodySize}`（+ 默认响应时的 `headersSize:-1`）
- `statusText`：内部状态 `"Completed"` → `"OK"`，否则原始 message
- `cookies`：从 **Set-Cookie** 头解析，输出 `[{name, value, path?, domain?, expires?, httpOnly?, secure?}]`（仅在有对应属性时带）
- `content`：`{size, mimeType, text}`（可选参数控制是否含 body）
- `bodySize`：304 → `0`；否则 `bodySize || -1`
- **注意**：正常响应的 `getResponseHAR` **不写 headersSize 字段**（只有占位默认响应 `getDefaultResponseHAR` 写 -1）→ 真实响应条目 headersSize 缺失（undefined）。「复刻时建议仍写 -1；此为 Proxyman 产物的实际形态」

### pages
- 每个唯一 host:port 一页：`{startedDateTime, id:"<host>:<port>", title:"http(s)://<host>[:port]", pageTimings:{onContentLoad:-1, onLoad:-1}}`

### _webSocketMessages
- `[{data, type:"send"|"receive", time, opcode, _scriptAction?}]`
- `type`：from client → `send`，from server → `receive`
- `time`：`createAt/1000`（unix 秒，浮点）
- `opcode`：text=1, binary=2, ping=9, pong=10, close=8
- `data`：close 消息 → `` `Close (code=${code}, reason=${message})` ``；binary → **base64**（`Buffer.from(bytes).toString("base64")`，已核实 Nm 函数）；文本 → 原文
- `_scriptAction`：脚本对消息做过操作时附带

### 导入侧（Open File HAR）
- 读取时 entries 归一化：`{bodySize:0, headersSize:0, headers:[], cookies:[], httpVersion:"HTTP/1.1", queryString:[], postData:{mimeType:…||"application/octet-stream"}, …request}`；`_isIntercepted` 默认 true。

来源：`[asar:dist/main/main.js]`（HAR builder 全链路）、`[i18n blob_3].contextMenuFlowTableView.export`。

---

## 9. Settings 导入 / 导出

### 入口
- **每个工具表格**（Allow List / Block List / Breakpoint / Map Local / Map Remote / Network Conditions / Reverse Proxy / Scripting / SSL Proxying）右键菜单与下拉菜单：`Import Settings`、`Export Settings...`、`From Proxyman...`（从当前会话/flow 快速建规则）。
- CLI：`export --output --mode all|enabledRules`、`import --input --mode append|override`。
- MCP：`export_config` / `import_config`。

### 导出文件格式（`handleExportConfig` 完整定义）`[asar:dist/main/main.js]`
```json
{
  "format": "proxyman-mcp-config",
  "version": 1,
  "exportedAt": "2026-11-21T…ISO…",
  "mode": "all" | "enabledRules",
  "rules": {
    "sslProxying":  { "isEnabled": bool, "entries": [...], "excludeEntries": [...] },
    "breakpoint":   { "isEnabled": bool, "nodes":   [...] },
    "mapLocal":     { "isEnabled": bool, "nodes":   [...] },
    "mapRemote":    { "isEnabled": bool, "entries": [...] },
    "scripting":    { "isEnabled": bool, "nodes":   [...] },
    "blockList":    { "isEnabled": bool, "entries": [...] },
    "allowList":    { "isEnabled": bool, "entries": [...] },
    "networkConditions": { "isEnabled": bool, "entries": [...] },
    "externalProxy":{ "isEnabled": bool }
  }
}
```
- `mode=enabledRules` 时只导出 enabled 的条目/规则（folder 节点下无 enabled 子节点则整支剔除）。
- 导入：`format !== "proxyman-mcp-config"` 报 `Unsupported config format`；`append`（默认，追加）与 `override`（先 `removeAll` 再导入，并恢复各工具 isEnabled）；节点用 `D1.initFromJSON` 重建后 `addNodeAtRoot`（逆序插入）。
- 各工具条目 JSON 即各自持久化文件的条目结构（如 SSL 条目 `{isEnabled,name,type}`；见 §4）。

### Reverse Proxy 单独导出
- Reverse Proxy 表格导出生成 `proxyman_reverse_proxy_settings.config`（对话框 filter name `Reverse Proxy Settings`，扩展 `.config`，默认保存到桌面）。

### 未包含（观察）
- 该格式只覆盖调试工具规则；**不包含** Preferences 全局设置、证书、会话数据。（导出 Preferences 的功能未发现「未确认是否存在」）

来源：`[asar:dist/main/main.js]`（`handleExportConfig/handleImportConfig`）、`[i18n blob_3]` 各工具 contextMenu、`[cli --help]`。

---

## 10. Reverse Proxy（含 WebSocket/Upgrade 处理）

### 入口与 UI
- Tools → `Reverse Proxy...`；底部导航 `Reverse Proxy`；command palette（`Forward a local port to a remote HTTP or HTTPS server and capture its traffic.`）；Toggle Reverse Proxy 开关。
- 编辑器字段（`reverseProxy` i18n）：`Name:`、`Local Port:`、`Remote Host:`、`Remote Port:`、`Always use SSL to connect to Remote Server`（`Otherwise, Proxyman uses SSL automatically when the remote port is 443.`）、`Preserve Host in Header Fields`、`Advanced Settings:`。
- 表格操作：New/Edit/Duplicate/Delete/Enable/Reorder + `Import Settings` / `Export Settings...`（.config）。
- IPC：`REVERSE_PROXY_SERVICE_GET_CONFIG / SAVE_ENTRY / DELETE_ENTRIES / SET_ENTRIES_ENABLED / SET_FEATURE_ENABLED / GET_AVAILABLE_LOCAL_PORT / CHECK_LOCAL_PORT_IS_AVAILABLE / ON_CONFIG_CHANGED / IMPORT/EXPORT_SETTINGS`。

### 服务器架构（每条 entry 一个实例，类 `X0`）`[asar:dist/main/main.js]`
- 三个 server：
  - `tcpServer`（net）— 双栈监听 `entry.localPort`（`listenOnDualStackHost`）
  - `httpServer`（http）与 `httpsServer`（https）— 各自监听 loopback 随机端口
- 首包协议嗅探：tcpServer 收到首个字节后 pause，`22 (0x16 TLS) || 128 (0x80 SSLv2) || 0` → 转 `httpsServer`，否则 `httpServer`；连接级 Access Control（`authorizeSocket`，失败即 destroy）；记录 client endpoint（remoteDevice 映射）。
- `httpsServer` 证书：`getReverseProxyTLSOptions(["localhost","127.0.0.1","0.0.0.0","::1", …本机别名 aliasNamesFromCurrentMachine])`；`"keylog"` 事件 → TLS Key Logging（`j0.handleKeyLogLine`）。
- 防回环：启动前检查 remote 是否指向本 listener（含本机地址集合），报错 `The remote server cannot point back to this Reverse Proxy listener.`；端口冲突报 `Reverse Proxy "<name>" listener failed on port <localPort>.`；stop() 时销毁全部 socket 与映射。

### 请求转发（核心点：所有出站都过 Proxyman 引擎，因此被记录）
- `createOutboundRequest`：目标 URL = `(http|https)://remoteHost[:remotePort] + path?query`（IPv6 host 加方括号）；**出站代理固定走 Proxyman 核心 `127.0.0.1:<proxyPort>`**：
  - 非 SSL：`http.request({host:"127.0.0.1", port:<proxyPort>, method, path: fullURL, headers})`
  - SSL：`https.request(url, {agent: new HttpsProxyAgent({host:"127.0.0.1", port:<proxyPort>, protocol:"http:", headers: getReverseProxyConnectHeaders()}), rejectUnauthorized:false})`
  - 并 `Object.assign(headers, proxyServer.getReverseProxyRequestHeaders({host, port, isSSL, path, client}))`（引擎注入记录所需头）
- `buildForwardHeaders`：剔除 hop 头（此处集合 `J0 = {"proxy-authorization", "proxy-connection"}`）；`preserveHostInHeader` 为 false 或无 Host 头时，Host 改写为 `remoteHost:remotePort`。
- `handleRequest`：`e.pipe(outReq)`；响应 `writeHead(statusCode||502, statusMessage, headers)` + `res.pipe(clientRes)`；客户端 aborted → 销毁出站请求；错误 → `respondWithProxyError`：若 headersSent 则 destroy socket，否则 **502 text/plain** `Reverse Proxy could not reach the remote server: <err>`。
- URL 规范化：绝对 URL 只取 pathname+search；不以 `/` 开头自动补；非法抛 `The incoming request URL is invalid.`。

### WebSocket / Upgrade 处理（`handleUpgrade`，`httpServer` 与 `httpsServer` 都监听 `upgrade`）
1. 构造同上的出站 upgrade 请求（经引擎）。
2. 出站 `once("upgrade")`（101 响应）：向客户端 socket 手写响应头（`writeHTTPResponseHead(clientSocket, resHeaders, 101, "Switching Protocols")`）；若客户端 upgrade 请求带 body 片段（首包缓冲 `n.length>0`）先写给服务端，服务端首包缓冲写给客户端；然后 **`serverSocket.pipe(clientSocket).pipe(serverSocket)`** 双向裸管道。
3. 出站 `once("response")`（远端拒绝 upgrade，返回普通响应）：向客户端写 `502 Bad Gateway` 响应头并 pipe body。
4. 出站 `error`：`destroyUpgradeWithError(clientSocket, err)`。
- 即：握手由 Node 完成（含头改写），握手成功后不再解析帧——WebSocket 帧内容不被 Reverse Proxy 本身解析/修改（抓包展示由引擎侧的 CONNECT/隧道层负责）。「(推断)：帧级展示来自代理引擎的 websocket 存储」

来源：`[i18n blob_3].reverseProxy / windows`、`[asar:dist/main/main.js]`（`X0` 类全量）。

---

## 11. 入站 SOCKS 代理

### 入口与 UI
- Tools → `SOCKS Proxy Settings...`；底部导航 `SOCKS Proxy`；command palette `SOCKS Proxy` / `Toggle SOCKS Proxy`。
- 对话框（`windows.socksProxyDialog`）：`Enable SOCKS Proxy`（checkbox）、`SOCKS Proxy Port:`、`Auto select available port`（`Proxyman will choose an available port if it's occupied.`）、角标 `Compatible with SOCKS 5`、`Cancel/Done`。底部弹窗显示 `SOCKS Proxy is listening at 0:0:0:0:<port>`。

### 行为 `[asar:dist/main/main.js]`
- 配置：`{isEnabled, port, isAutoSelect}`；IPC `SOCKS_PROXY_SERVICE_GET_CONFIG / ON_UPDATE_CONFIGURATIONS / ON_UPDATE_TOOL_AT_BOTTOM_NAVIGATION_BAR / CHECK_PORT_IS_FREE`（端口校验范围 100–65000）。
- 实现：代理引擎方法 `_startSocks5IfEnabled(port)`（缺省端口 **8889**）→ `this._socks5.start(port)`；关闭 `_shutdownSocks5Server()`；随主代理 server 启停/重启。
- 握手状态机（手写实现，逐字节缓冲，缓冲 >65536 断开）：
  - greeting：版本必须 `05`，否则 destroy；回复 `05 00`（无认证）。
  - request：版本必须 05；**仅支持 CONNECT（cmd=1）**，其他命令回 `05 07`；atyp 支持 `1=IPv4`、`3=域名`、`4=IPv6`（回 `05 08` 地址类型不支持）。
  - 之后的目标连接进入与 HTTP 代理相同的处理管线（与主代理共享记录/规则）。「(推断)」：SOCKS5 与 HTTP 共用引擎的转发与抓包路径，未逐行确认 TLS MITM 分支。
- 另注意区分：**External Proxy 的 SOCKS 是出站**（上游链 `SocksProxyAgent`，`External HTTP & SOCKS Proxy`），本节是**入站**监听。

来源：`[i18n blob_3].windows.socksProxyDialog / bottomNavigationBar / popovers`、`[asar:dist/main/main.js]`（`_startSocks5IfEnabled` 状态机全文、SocksProxyService IPC）。

---

## 12. 可能被遗漏的其他子功能（工具面板全面盘点）

以下为 Tools 菜单、底部导航栏、command palette、右键菜单中观察到、但通常复刻清单容易漏掉的子功能 `[i18n blob_3]` + `[asar]`：

**Tools 菜单全量**：Access Control...、Allow List...、Block List...、Breakpoint（toggle）、Breakpoints...（活动断点列表）、Compose Request...、Customize Columns...、Customize Previewer Tab...、External Proxy Settings...、Map Local...、Map Remote...、Network Conditions、No caching（toggle）、Override Windows Proxy、Proxy Settings、Reverse Proxy...、SOCKS Proxy Settings...、SSL Proxying List...、TLS Key Logging...、Use External Proxy（toggle）。

逐项要点：
1. **Access Control**（`windows.accessControl`）：远程设备 IP 白名单（IPv4/IPv6），表格 + 启用开关；连接级校验（`authorizeSocket`，reverse proxy 也调用）。
2. **TLS Key Logging**（`windows.tlsKeyLogging`）：记录 TLS session key 供 Wireshark；反向代理 httpsServer 与引擎 `keylog` 事件都接入（`handleKeyLogLine`）。
3. **Network Conditions**：规则表（按 host 匹配，Wildcard/Regex/GraphQL QueryName，Advanced Settings，Delay Response）；profile 字段 `Download (Mbps) / Upload (Mbps) / Delay (ms) / Packet Loss (%)`；预设（如 `Office VPN`）+ `Custom Profile` 保存/删除；文案 `All traffic being proxied through Proxyman will be affected by Network Throttling`；`Apply System-wide`。
4. **No Caching**（Ctrl+Shift+N）：禁缓存工具 toggle。
5. **External Proxy**：出站链 HTTP/HTTPS/SOCKS 代理（`SocksProxyAgent`），Bypass List（见 §4），`Always bypass external proxies for localhost`；`Use External Proxy` 开关。
6. **Compose Request**（mini-Postman）：新建/从 cURL 导入（含 Charles 格式识别）；MCP 可 CRUD compose 并发送；Bash/PowerShell 两种 curl 复制风格（`curlStyleMenu`）。
7. **Edit and Repeat / Repeat**：修改重发与重发（右键菜单，含批量 `Repeat {{n}} requests`）。
8. **Diff View**：Add to Diff Pool（左/右），Open Diff View。
9. **Custom Previewer Tab**（`customizePreviewerTab`）：给响应检查器加自定义 tab；由 Scripting 的 `customPreviewerTabs` 输出驱动；用户 tab 可 `Delete / Edit / Show Script Code...`（`customTabs.userCustomTabItem`）。
10. **Publish to Gist**：GitHub OAuth（token 存系统 Keychain，keytar）、public/private gist、敏感头自动 redact（`Authorization, Cookies, Set-Cookies… are censored`）、`copyGistUrlToClipboard`、revoke。
11. **Share Online**（`shareLogOnline`）：上传分享会话日志。
12. **GraphQL 支持**：匹配规则可按 GraphQL QueryName；`GRAPHQL_QUERY_NAME` 列；复制响应 GraphQL 操作。
13. **WebSocket 支持**：检查器 Websocket tab + WebSocket Editor；MCP `list_websocket_sessions / get_websocket_messages / close_websocket_session`；HAR `_webSocketMessages`；onWebsocket 脚本。
14. **SSE**：`text/event-stream` 特殊处理 + `sseSuggestionTopBar`（提示 bar）；OpenAPI streaming 合并 tab（§2.2）。
15. **Connection Log tab**：每连接的 UpstreamConnection/UpstreamTLS/OriginServerCertificate、DNSLookup、TLSVersion/Cipher/ALPN、证书验证结果（TrustStore、Subject/Issuer/SAN、ValidFrom/Until）。
16. **流标记**：Highlight（11 色 + 快捷键 Ctrl+Shift+1..8，scriptingName red/orange/…）、Comment、Pin、Strikethrough、Reset。
17. **导出矩阵**：HAR、Proxyman Log（.proxymanlogv2）、Raw Request & Response、Save this Request、CSV、Markdown Table、OpenAPI（HTML/YAML Schema）、Copy as cURL（bash/PowerShell）、Publish to Gist、Share Online。
18. **Body 存储与截断**：body 落盘 `userData/body-storage/`（`bodyStoragePath`）；检查器 `Body over 2 MiB hidden for performance reasons`；Settings 的 Truncation Style `Head/Tail`。
19. **系统代理管理（Windows 特有）**：reg.exe 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 的 `ProxyEnable/ProxyServer`；退出还原之前设置（`Restore to previous HTTP/HTTPS Proxy when Proxyman is closed`）；`Override Windows Proxy` 菜单；注册表被禁用时抛 `RegistryEditingDisabledError`。
20. **Headless 模式**（§3.4）与 **MCP**。
21. **客户端检测/扫描**：`@proxyman/client-scanner`（app.asar.unpacked 原生模块）；一键启动带代理的临时浏览器 profile（Chrome/Brave/Edge 用 `--proxy-server` + `--proxy-bypass-list=<-loopback>` + `--ignore-certificate-errors`）；Terminal/Node/Python/Ruby/Golang/React Native/Flutter 指南；`user-data/proxyman_env_automatic_setup.sh`；`Copy Client Detection Diagnostics`。
22. **Android 模拟器**：`assets/android-emulator/magisk/v30.7`（Magisk 模块资源）。
23. **设备昵称**：`DEVICES_NICK_NAME_MAP`（client IP → 昵称，scripting flow.remoteDeviceName 使用）。
24. **多语言**：内置 en + zh-CN（i18n blob_3/blob_6）。
25. **HTTP/2**：`Use HTTP/2` 开关（`Proxyman prefers HTTP/2 and falls back to HTTP/1.1. Changing this closes all alive connections.`）；headers 大小写不敏感包装。
26. **Workspace/许可证**：license activate/unlink（CLI+MCP）、Workspace 登录、Buy Pro。

来源：`[i18n blob_3]` 各节、`[asar:dist/main/main.js]`、`[asar:dist/renderer/renderer.js]`、`[userData]`、`app.asar.unpacked`。

---

## 附：持久化位置总表（实测 + bundle 证据）

| 位置 | 内容 |
|---|---|
| `userData/config.json` | 所有 `APP_CONFIG_KEY_*`（列状态 V4、FILTER_CONFIGS、custom column 请求/响应头列表、JSON tree 过滤模式、scripting 开关/控制台设置、truncation、时制等） |
| `userData/user-data/ssl-proxying-list-tool.json` | SSL Proxying include/exclude/bypass 条目 |
| `userData/user-data/proxyman_env_automatic_setup.sh` | 终端代理 env 脚本 |
| `userData/*-RuleTree.json` | Scripting/MapLocal/Breakpoint 等规则树 |
| `userData/scripts/`、`addons/`、`map-local/`、`body-storage/`、`certificate/`、`custom-certificate/` | 脚本、用户 addons、Map Local 文件、响应体、CA、客户端证书 |
| `userData/proxyman-cli-handshake.json`、`mcp-handshake.json` | `{port, token, pid}`，mode 0600，退出删除 |
| `userData/client-certificates.json`、`ssl-proxying-list-tool.json` 等各工具 json | 各工具条目（`*Service.json` 命名可见于 bundle） |
| `userData/headless-clients/` | headless 客户端相关 |
| `userData/user-data/` | 用户脚本附带文件（`@users/` require 目标） |
