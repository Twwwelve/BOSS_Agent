# BOSS 登录空白页：同类项目调查

调查日期：2026-11-10。当前没有完成真实登录、真实岗位读取或外发验收。

## 本机证据

- 用户普通 Edge 可正常显示 `https://login.zhipin.com`，有截图。
- Playwright 启动 Edge、独立 Chromium，均出现登录页面后退回 `about:blank`。
- 脱敏日志显示同一会话只有一个页面，登录域名 → 约 5 秒后空白页；不是选错另一个标签页。
- 用户双击 `open-login.cmd` 从桌面启动，也复现“页面闪一下变空白”。因此后台启动不是充分解释。
- 独立登录域名白名单确实需要修复，已修复；该修复本身没有消除闪白。

## 直接匹配的问题记录

[loks666/get_jobs Issue #256](https://github.com/loks666/get_jobs/issues/256)
报告了同样的登录后空白现象。页面目前显示已关闭，也有贡献者给出修复分支，
但问题关闭不等于该修复已在本机或当前站点版本验证通过。

[维护者 Discussion #250](https://github.com/loks666/get_jobs/discussions/250)
讨论将页面回退与程序驱动浏览器、调试检测联系起来。部分评论提出修改检测行为的做法；
本项目未复制、执行这些脚本，也不把评论当成 BOSS 官方机制说明。

判断：本机现象与上述报告高度相似，优先怀疑自动化/调试检测。
这仍是根据共同现象和维护者报告作出的推断，未获得本机具体触发脚本的直接证据。

## 可借鉴的接入方式

| 项目 | 已核实的实现方向 | 对本项目的价值 |
|---|---|---|
| [AutoCast-Boss](https://github.com/gstranded/autocast-boss-assistant) | 浏览器扩展，用户先正常登录；README 描述图片简历和逐项回执 | 参考页面适配、会话核对和图片发送的边界；README 不等于本机实测 |
| [boss-auto-apply](https://github.com/zhangxinyong12/boss-auto-apply) | Plasmo/Chrome 扩展 + DeepSeek 分析 | 证明扩展与 AI 分析可以分工；不把样例项目视为成熟生产方案 |
| [BossAutoApply](https://github.com/FanzhiZeng/BossAutoApply) | Manifest V3，登录后在现有标签页工作 | 参考复用用户正常登录会话的交互模式 |

已查看 [AutoCast 的 manifest](https://github.com/gstranded/autocast-boss-assistant/blob/main/extension/manifest.json)：
存在 content_scripts、后台 service worker、站点权限。这是扩展架构的代码证据。
它还声明了主世界网络 hook，因此不能把整套代码描述成“只读 DOM”，也不应整包照搬权限和实现。

## 推荐的改造边界（尚未实现）

保留 React、FastAPI、LangChain、LangGraph、DeepSeek 和 SQLite 业务台账。
把 BOSS 页面执行器改为用户普通 Edge/Chrome 中的最小扩展：

1. 用户自行正常扫码登录；扩展不处理账号密码，不导出 Cookie。
2. 首次仅在用户点击读取时提取当前可见岗位列表/详情，通过配对令牌发送到本机服务。
3. 后端继续负责筛选、事实校验、招呼语生成、任务额度、去重和恢复。
4. 实际发送仍须先确认具体测试岗位及全部材料；所有图片与文字均有回执才记成功。

第一道验收：读取若干真实岗位及完整 JD，核对公司/岗位链接/来源，刷新后仍可使用。
通过后再验证单岗位文字和图片发送。扩展不修改站点检测脚本，不走隐藏接口；
遇到验证或平台限制暂停，交给用户处理。

代价：多一项扩展安装和配对步骤，需要维护页面选择器及本地通信权限。
收益：正常登录与 Agent 编排解耦；能复用用户已经证实可用的登录路径。
尚不能保证扩展在当前站点永远可用，必须先做小范围只读验证。
