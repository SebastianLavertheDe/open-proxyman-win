# 本地数据与隐私

2026-11-28：按用户要求移除了 GitHub 授权/Gist 发布和 Workspace 登录/在线分享。相关设置、菜单、命令、IPC 和附带的参考共享服务器均已移除。多标签、分栏、深色模式、自定义预览器和本地导入/导出继续可用。

## 本地数据

应用启动读取配置时会清理旧的 GitHub client ID、明文/加密令牌及 Gist 设置，同时删除本地 `storage/workspace-auth.json`。该迁移保留其他设置、规则和本地抓包文件。它不访问远端账号，不删除已发布的 Gist 或外部服务器上的分享。

抓包可保存或导出为本地 HAR、Proxyman 日志/会话等格式。本地工作区标签页仍用于组织流量，与已移除的在线账号服务无关。

## 其他外部连接

- 更新检查只请求自行配置的 JSON manifest，字段为 `version,url,notes`。没有更新服务时显示未配置，不显示虚假的更新徽标。
- Analytics/Crash Reporting 默认关闭，且必须配置报告端点。Analytics 仅发送应用版本、平台和启动事件；错误报告仅发送错误类型，不附带流量、URL、正文或完整错误消息。
- Android 操作使用本机 Android Platform Tools 的 ADB。发现设备、复制 CA 并打开安全设置、配置/移除代理都有真实执行结果。Android 的 CA 信任确认必须在设备中完成，应用还需允许用户 CA。默认不会尝试 root 或修改系统 CA 分区。
