# UI 对齐验证结果

日期：2026-11-26。最终构建完成后独立运行，未与构建并发执行。

| 检查 | 最终结果 |
| --- | --- |
| TypeScript | 通过 |
| 生产构建 | 通过，renderer 构建 23.90 秒 |
| 单元检查 | 34 个文件，578 项通过 |
| 完整应用回归 | 34 套件通过，0 失败，95.42 秒 |
| Renderer 检查 | 通过：16 种规则窗口；Blob URL 全部释放；详情更新与行/选择订阅隔离；详情请求单并发 |
| 界面检查 | 五个主要页面、草稿返回、命令收藏与搜索、Overview → Pinned、1280 像素宽窗口 |

完整应用回归汇总如下。脚本解析的 418 项断言不包含以 JSON 记录结果的 UI 检查，套件通过情况单独计数。手动 loopback 和 streaming 检查不包含在本次自动运行中。

```text
=== 汇总 ===
套件                          结果    断言             耗时
----------------------------------------------------------------------
test_access_control.mjs     PASS    8 passed / 0 failed  258ms
test_background_tasks.mjs   PASS    6 passed / 0 failed  165ms
test_batch_new.mjs          PASS    9 passed / 0 failed  555ms
test_big_body.mjs           PASS    4 passed / 0 failed  389ms
test_chlz.mjs               PASS    11 passed / 0 failed  86ms
test_cli.mjs                PASS    16 passed / 0 failed  162ms
test_curl_parse.mjs         PASS    18 passed / 0 failed  93ms
test_custom_certs.mjs       PASS    3 passed / 0 failed  493ms
test_detail_updates.mjs     PASS    5 passed / 0 failed  175ms
test_filter_search.mjs      PASS    5 passed / 0 failed  247ms
test_jq.mjs                 PASS    50 passed / 0 failed  114ms
test_mitm_ws.mjs            PASS    7 passed / 0 failed  386ms
test_openapi.mjs            PASS    24 passed / 0 failed  93ms
test_p0_ui.mjs              PASS    (未解析)             11.24s
test_p1_engine.mjs          PASS    13 passed / 0 failed  555ms
test_p1_ui.mjs              PASS    (未解析)             19.41s
test_p2_ui.mjs              PASS    (未解析)             14.02s
test_protoschema.mjs        PASS    12 passed / 0 failed  128ms
test_proxymanlogv2.mjs      PASS    86 passed / 0 failed  118ms
test_review_engine.mjs      PASS    10 passed / 0 failed  800ms
test_review_ui.mjs          PASS    (未解析)             9.48s
test_rp_ws.mjs              PASS    2 passed / 0 failed  280ms
test_rules_new.mjs          PASS    10 passed / 0 failed  691ms
test_script_globals.mjs     PASS    9 passed / 0 failed  233ms
test_script_libs.mjs        PASS    16 passed / 0 failed  302ms
test_script_loop_guard.mjs  PASS    9 passed / 0 failed  11.55s
test_script_pm.mjs          PASS    11 passed / 0 failed  1.81s
test_socks.mjs              PASS    10 passed / 0 failed  611ms
test_socks_pipeline.mjs     PASS    4 passed / 0 failed  279ms
test_ssl_defaults_ui.mjs    PASS    (未解析)             4.68s
test_startup_lifecycle.mjs  PASS    4 passed / 0 failed  2.29s
test_streaming_order.mjs    PASS    16 passed / 0 failed  9.08s
test_vm_timeout.mjs         PASS    27 passed / 0 failed  4.50s
test_workspace.mjs          PASS    13 passed / 0 failed  131ms
----------------------------------------------------------------------
34 套件: 34 PASS, 0 FAIL
总断言: 418 passed / 0 failed（解析自各脚本输出）
总耗时: 95.42s

=== manual（未自动运行）===
- test_loopback.py: manual（需运行中的 App 监听 9090）: npm run test:loopback
- verify_streaming.mjs: manual（需运行中的 App 监听 9090）: node Scripts/verify_streaming.mjs
```

置顶设置检查保存值及实际调用 Electron setAlwaysOnTop；后台测试窗口不用于判断真实桌面的置顶效果。
