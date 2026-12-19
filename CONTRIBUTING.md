# 参与贡献

欢迎提交 Issue 和 Pull Request。请说明 Windows 版本、DSH 版本、复现步骤及预期行为。
不要上传真实聊天、附件、账号令牌、完整用户目录或备份；请用虚构样例复现。

## 本地检查

使用 Node.js 22.15+ 或 24（聊天日志功能需要运行时支持 zstd）：

```powershell
npm test
```

测试只使用系统临时目录里的虚构文件，不读取真实 DSH 数据。
修改清理逻辑时，应验证预览只读、范围限制、确认码失效、备份与恢复行为。
目前自动测试覆盖启动、只读预览、选择边界和无效确认码拒绝；不代表完整安全审计。

正常使用时仍通过 `bin/run.ps1` 和 `bin/run-folder.ps1` 启动。

仓库附带 [Windows CI 配置示例](docs/check.yml.example)，需要在 GitHub 上启用时可将它复制为 `.github/workflows/check.yml`。
