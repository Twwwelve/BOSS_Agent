# 文档导航

[返回项目首页](../README.md)

首次使用从部署和使用指南开始。专题文档解释实现细节；历史报告保留当时的测试结果，不代表当前所有功能已在真实平台完成验收。

## 上手与开发

| 文档 | 内容 |
| --- | --- |
| [部署指南](DEPLOYMENT.md) | 环境、安装、配置、开发模式、测试、备份、缓存清理与排错 |
| [使用指南](USAGE.md) | MOCK 演示、真实岗位采集、匹配、单岗/批量投递及恢复 |
| [Edge 扩展](../extension/README.md) | 安装、配对、权限、执行与回执 |
| [代码结构](STRUCTURE.md) | 分层职责、迁移表与兼容入口 |
| [GitHub 发布流程](GITHUB_PUBLISH.md) | 下次可复用的项目整理、凭据检查、授权与发布步骤 |
| [实现记录](IMPLEMENTATION.md) | 开发过程中的实现状态与阶段变更 |

## 功能专题

| 文档 | 内容 |
| --- | --- |
| [单岗位投递主流程](WORKFLOW.md) | 从资料、匹配到确认、执行和恢复 |
| [真实批量投递](REAL_BATCH_DELIVERY.md) | 队列、材料快照、串行执行与暂停/恢复 |
| [后台投递窗口](BACKGROUND_DELIVERY_0.6.17.md) | 执行窗口、标签导航与焦点处理 |
| [投递监控状态](DELIVERY_MONITOR.md) | **当前自动监控已关闭**；包含历史功能说明 |
| [JD 保留](JD_RETENTION.md) | 岗位描述的存储与清理策略 |
| [二筛人工反馈](OPTIONAL_REVIEW_FEEDBACK.md) | 审核反馈与结果处理 |
| [简历与招呼语方案](RESUME_AND_GREETING_PLAN.md) | 资料事实、文案准备与阶段设计 |

## 历史验证与调研

| 文档 | 内容 |
| --- | --- |
| [验证记录](VALIDATION.md) | 按开发阶段记录测试和实测边界 |
| [2026-11-16 发送审计](SEND_AUDIT_2026-11-16.md) | 该时间点的投递问题与核验 |
| [2026-11-17 发送审计](SEND_AUDIT_2026-11-17.md) | 后续发送问题与核验 |
| [简历自检](RESUME_SELF_CHECK.md) | 简历识别与资料处理验证 |
| [识别准确性审查](RECOGNITION_ACCURACY_REVIEW.md) | 字段识别质量及问题记录 |
| [采集界面修复](READING_UI_FIX.md) | 岗位读取与展示调整记录 |
| [BOSS 登录调研](BOSS_LOGIN_RESEARCH.md) | 浏览器接入历史调研；日常以普通 Edge 扩展为准 |
| [单岗方案](superpowers/plans/2026-11-10-single-application.md) | 历史设计计划 |
| [代码布局方案](superpowers/plans/2026-11-19-code-layout.md) | 历史迁移计划 |

## 本地参考资料

原始产品 Word 和个人项目描述已归档到 `docs/local-reference/`，保留本机阅读，不纳入 Git。它们不是部署依赖；公开仓库中的运行说明以项目首页及上述指南为准。

历史报告中的路径、版本和功能状态可能已变更。查当前入口请看 [代码结构](STRUCTURE.md)；查当前监控状态请看 [监控说明](DELIVERY_MONITOR.md) 的开头。
