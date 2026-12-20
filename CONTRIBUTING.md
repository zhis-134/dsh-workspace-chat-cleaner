# 参与贡献

欢迎提交 Issue 和 Pull Request。请说明 Windows 版本、目标应用及版本、复现步骤及预期行为。
不要上传真实聊天、附件、账号令牌、完整用户目录或备份；请用虚构样例复现。

## 本地检查

使用 Node.js 22.15+ 或 24（聊天日志功能需要运行时支持 zstd）：

```powershell
npm test
```

完整测试和打包在 Windows 上运行，另需 Python 3.12–3.14，无需安装第三方 Python 包：

```powershell
npm run test:folder
npm run test:codex
npm run build:release
```

测试使用临时目录中的虚构文件和合成 SQLite 数据库，不需要真实聊天数据。打包脚本按文件白名单将三份 ZIP 与 `SHA256SUMS` 写入 `dist/`，不会递归打包工作区。`cleanup-kit/` 中的模板仅在便携 ZIP 解压后使用，不在源码根目录运行 `CHECK.ps1`。
修改清理逻辑时，应验证预览只读、范围限制、确认码失效、备份与恢复行为。
测试覆盖预览、范围限制、确认码、备份恢复、回滚、活动任务和残留复查等，不代表完整安全审计。

DSH 正常使用时仍通过 `bin/run.ps1` 和 `bin/run-folder.ps1` 启动。

仓库附带 [Windows CI 配置示例](docs/check.yml.example)，需要在 GitHub 上启用时可将它复制为 `.github/workflows/check.yml`。
