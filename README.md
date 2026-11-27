<div align="center">

# BOSS 求职 Agent

**把岗位收集、简历匹配与投递记录，放进一个本地工作台。**

基于 LangGraph 的求职助手 · Windows 本地运行 · Edge 扩展连接

![Python](https://img.shields.io/badge/Python-3.12%2B-3776AB?style=flat-square&logo=python&logoColor=white)
![React](https://img.shields.io/badge/React-18-149ECA?style=flat-square&logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-Local_API-009688?style=flat-square&logo=fastapi&logoColor=white)
![Status](https://img.shields.io/badge/Status-Prototype-D97706?style=flat-square)

[快速开始](#quick-start) · [使用指南](docs/USAGE.md) · [部署指南](docs/DEPLOYMENT.md) · [代码结构](docs/STRUCTURE.md) · [文档导航](docs/README.md)

</div>

---

BOSS 求职 Agent 将真实岗位读取、求职资料管理、AI 匹配、招呼语准备与确认后的投递串成一条流程。模型负责分析与文案；执行代码负责岗位核验、发送顺序和回执记录。

> **当前阶段：可本地运行的工程原型。** 真实岗位读取和在线匹配已有验证记录；单岗与批量投递已实现，隔离浏览器测试不等同于真实平台验收。真实图片回执和平台限制仍待完整验收。自动消息监控目前已关闭。

<a id="features"></a>
## 能做什么

| 能力 | 使用方式 |
| --- | --- |
| 📥 岗位与 JD 采集 | 在已登录的普通 Edge 中读取可见页面，支持 1–200 条采集、去重与补读 |
| 📄 求职资料库 | 上传 PDF / JPG / PNG，提取简历内容，维护技能、经历、求职偏好和预设招呼语 |
| 🧠 AI 匹配与文案 | 结合 JD 和资料给出四档匹配结果、依据与缺口；准备可核对的招呼语 |
| ✅ 单岗与批量投递 | 核对材料后启动；批量每次 1–50 岗，串行执行并记录文字及每张图片的回执 |
| 🧾 进度与恢复 | 保留材料快照、失败原因和动作状态；结果未知时暂停，避免盲目重复发送 |
| 🧪 无 Key 演示 | 使用固定样例体验匹配、故障注入与恢复，不发送真实招聘消息 |

### 一条完整工作流

```mermaid
flowchart LR
    A[Edge 读取岗位与 JD] --> B[本地岗位库]
    C[简历与求职偏好] --> D[AI 匹配与准备]
    B --> D
    D --> E[人工核对材料]
    E --> F[Edge 扩展执行]
    F --> G[逐项回执与投递记录]
```

<a id="quick-start"></a>
## 快速开始

### 1 · 准备环境

| 环境 | 要求 |
| --- | --- |
| 系统 | Windows 10 / 11，64 位；当前安装和启动脚本面向 Windows |
| Python | 3.12+；建议使用已验证的 3.12 |
| Node.js | 22+，包含 npm |
| 浏览器 | Microsoft Edge，真实岗位操作需手动登录 BOSS |
| 模型凭据 | 真实 AI 匹配使用自己的 DeepSeek Key；MOCK 演示无需 Key |

克隆仓库并进入项目目录（也可从 GitHub 下载 ZIP 后解压）：

```powershell
git clone https://github.com/Twwwelve/BOSS_Agent.git
Set-Location BOSS_Agent
```

确认当前目录包含 `setup.ps1` 和 `backend/`，再执行安装。

### 2 · 安装并启动

```powershell
# 首次安装：创建 Python 环境、安装锁定依赖、构建前端
.\setup.ps1

# 日常启动
.\start.cmd
```

在 Edge 打开 **[http://127.0.0.1:8765](http://127.0.0.1:8765)**。保持启动窗口运行，按 `Ctrl+C` 停止服务；日常使用也可以双击 `start.cmd`。

> 脚本执行策略、手动安装、开发模式、升级和备份方法见 [部署指南](docs/DEPLOYMENT.md)。默认安装不下载专用浏览器。

### 3 · 连接 Edge

1. 在 Edge 地址栏输入 `edge://extensions`，开启**开发人员模式**。
2. 点击**加载解压缩的扩展**，选择项目中的 `extension` 文件夹。
3. 工作台 → **BOSS 岗位** → 生成配对码；在扩展弹窗中粘贴并连接。
4. 按提示授予 BOSS 页面访问权限，在同一个 Edge 中登录 BOSS。

配对码 10 分钟有效且只能使用一次。配对只连接本地工作台，BOSS 账号仍需自行登录。详见 [扩展说明](extension/README.md)。

<a id="usage"></a>
## 开始使用

| 步骤 | 操作 | 得到什么 |
| --- | --- | --- |
| **01 准备资料** | 上传简历，核对文本、学历、技能、经历和全部图片；设置求职偏好与招呼语 | 可复用的求职资料 |
| **02 配置模型** | 在“设置”中填写自己的 DeepSeek Key | AI 匹配与文案能力；当前模型固定为 `deepseek-flash` |
| **03 收集岗位** | 在 BOSS 筛选岗位，点击扩展中的“读取岗位和 JD” | 自动回传的岗位库 |
| **04 匹配二筛** | 选择岗位及资料进行单岗匹配，或进入“批量二筛” | 匹配结论、依据与待审核结果 |
| **05 确认投递** | 单岗核对后“开始投递”；批量页核对整批后“确认并批量投递” | 执行队列及逐项进度 |
| **06 查看记录** | 查看文字和图片回执，按提示处理暂停或待核验结果 | 可追溯的投递记录 |

批量执行期间可关闭工作台标签页，但 **Edge 和本地服务必须保持运行**。同一时间执行一个批次；文字和全部图片确认后才计为成功。当前投递监控页的“刷新记录”仅读取本地历史数据，不会自动轮询 BOSS 会话。

首次体验建议从 **设置 → 测试演示** 开始，使用虚构资料和“确定性样例”模式。完整步骤及异常处理见 [使用指南](docs/USAGE.md)。

<a id="architecture"></a>
## 项目结构

```text
BOSS_Agent/
├── backend/                 # Python 后端
│   ├── api/                 # FastAPI 路由与应用生命周期
│   ├── agent/               # 匹配准备、MOCK 任务的 LangGraph 编排
│   ├── services/            # 岗位、简历、真实投递与批量队列
│   ├── integrations/        # DeepSeek、扩展桥、OCR、通知等适配
│   ├── persistence/         # SQLite 存储与事务
│   ├── domain/              # 数据模型与共享契约
│   └── prompts/             # 招呼语生成规范
├── frontend/
│   ├── src/app/             # 导航、设置与全局样式
│   ├── src/features/        # 岗位、求职资料、匹配与投递界面
│   ├── src/shared/          # HTTP 请求与共享类型
│   └── tests/               # 前端及扩展 Node 测试
├── extension/               # Edge 扩展：采集、执行、身份核验与弹窗
├── tests/                   # Python 业务、API 与隔离浏览器测试
├── scripts/                 # 项目维护脚本
├── docs/                    # 部署、使用、架构与历史验证文档
├── data/                    # 本地业务数据（不纳入 Git）
├── work/                    # 本地缓存与调试产物（不纳入 Git）
├── requirements.lock.txt    # Python 锁定依赖
├── setup.ps1                # 首次安装 / 更新依赖及构建
└── start.cmd                # 本地启动入口
```

后端提供 API 并托管前端构建产物，日常只需一个本地服务。完整职责、执行链和旧入口兼容说明见 [代码结构](docs/STRUCTURE.md)。

<a id="data"></a>
## 数据与配置

- **本地数据**：默认保存在 `data/`，包括数据库、上传资料和简历图片。可通过 `BOSS_AGENT_DATA` 指定绝对路径。
- **API Key**：设置页保存到 Windows 凭据存储；也支持进程环境变量 `DEEPSEEK_API_KEY`，环境变量优先。项目不会自动加载 `.env`。
- **云端调用**：匹配、招呼语生成会提交必要的资料/JD；配置 Key 后，简历结构化提取也可能调用 DeepSeek。不能把本地部署理解为所有计算都离线。
- **部署边界**：当前使用本机 Edge 会话、固定本地连接地址和 Windows 凭据存储，暂无 Docker、Linux 或公网多用户部署方案。

<a id="development"></a>
## 开发与维护

在项目根目录运行：

```powershell
# 隔离测试：不使用已保存的模型凭据或真实业务数据
$env:DEEPSEEK_API_KEY = ''
$env:PYTHON_KEYRING_BACKEND = 'keyring.backends.null.Keyring'
$env:BOSS_AGENT_DATA = Join-Path $PWD 'work\test-data'
.\.venv\Scripts\python.exe -m pytest -q

# 前端与扩展测试 / 生产构建
Push-Location frontend
node --test tests/*.test.mjs
npm.cmd run build
Pop-Location

# 先预览缓存清理范围，再执行；运行前请停止测试和安装进程
.\scripts\clean-cache.ps1 -WhatIf
.\scripts\clean-cache.ps1
```

清理脚本仅处理 Python / pytest / Vite / TypeScript 缓存及项目内 npm 下载缓存，保留 `data/`、历史 `work/` 产物、虚拟环境、依赖和可启动的前端构建。浏览器及原生 OCR 测试需额外启用，见 [部署指南](docs/DEPLOYMENT.md#verification)。

<a id="docs"></a>
## 继续阅读

| 文档 | 内容 |
| --- | --- |
| [部署指南](docs/DEPLOYMENT.md) | 从零安装、手动部署、开发运行、配置、备份和排错 |
| [使用指南](docs/USAGE.md) | 资料准备、采集、匹配、投递、MOCK 演示和恢复 |
| [扩展说明](extension/README.md) | Edge 安装、配对、后台执行和回执 |
| [真实批量投递](docs/REAL_BATCH_DELIVERY.md) | 队列、暂停/恢复、后台生命周期与验证范围 |
| [代码结构](docs/STRUCTURE.md) | 模块职责、迁移对照和兼容入口 |
| [完整文档导航](docs/README.md) | 功能专题、历史审计与设计资料 |

<details>
<summary><strong>当前限制与后续方向</strong></summary>

- 真实平台页面变化、登录失效或账号限制可能中断执行；需要在浏览器中人工处理。
- 单岗和批量真实发送已实现；真实图片回执与平台限额仍需进一步验收，不能仅凭模拟测试认定稳定可用。
- 自动消息监控目前已关闭，历史记录保留，参见 [当前监控状态](docs/DELIVERY_MONITOR.md)。
- 尚未提供安装包、托盘常驻、多账号并行或多份简历轮转调度。
- 实习时长、多城市轮询、全局黑名单、数据导出等仍属于后续规划。

</details>

---

文档组织参考 [Browser Use](https://github.com/browser-use/browser-use) 的项目介绍与快速入门，以及 [Local Deep Researcher](https://github.com/langchain-ai/local-deep-researcher) 的本地配置说明；功能描述以本仓库实际代码为准。
