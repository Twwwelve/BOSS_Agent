# 部署指南

[项目首页](../README.md) · [使用指南](USAGE.md) · [文档导航](README.md)

当前部署方式是 **Windows 本地单实例**：FastAPI 在 `127.0.0.1:8765` 提供 API 和前端页面，普通 Edge 加载扩展并使用用户自己的登录会话。没有额外的数据库服务，也没有安装包或后台常驻服务。

## 1. 环境准备

| 工具 | 要求 | 用途 |
| --- | --- | --- |
| Windows | 10 / 11，64 位 | 启动脚本、凭据存储与桌面通知 |
| Python | 3.12+，建议 3.12 | 后端、OCR、LangGraph |
| Node.js | 22+，包含 npm | 安装依赖和构建前端 |
| Microsoft Edge | 普通桌面浏览器 | 加载扩展、登录并操作 BOSS |
| Git | 获取和更新源码时使用 | ZIP 下载用户无需安装 |

在项目根目录的 PowerShell 中检查命令是否可用：

```powershell
python --version
node --version
npm.cmd --version
```

`setup.ps1` 使用 PATH 中的 `python` 创建虚拟环境。若版本不合适，可先用 `py -3.12 -m venv .venv` 创建环境，再运行安装脚本。已有虚拟环境会被复用。

## 2. 一键安装与日常启动

确保拿到完整源码，当前目录中应包含 `setup.ps1`、`start.cmd`、`backend/`、`frontend/` 和 `extension/`。

```powershell
.\setup.ps1
.\start.cmd
```

安装脚本依次执行：

1. 创建 `.venv/` 和 `work/tmp/`。
2. 从 `requirements.lock.txt` 安装锁定版本的 Python 依赖。
3. 在 `frontend/` 执行 `npm ci`，下载缓存放在 `work/npm-cache/`。
4. 执行 TypeScript 检查和 Vite 构建，生成 `frontend/dist/`。

安装需要联网下载依赖，不读取 DeepSeek Key，也不调用模型。默认不安装 Playwright 浏览器；日常使用普通 Edge。

启动后在 Edge 访问 **[http://127.0.0.1:8765](http://127.0.0.1:8765)**，保持终端窗口运行。`Ctrl+C` 停止后端，批量投递也会中断。`open-login.cmd` 只是兼容启动入口，不会替你登录 BOSS，不要和 `start.cmd` 重复运行。

如果 PowerShell 提示脚本被禁止运行，可以仅对这一次进程执行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1
```

## 3. 手动安装

需要排查安装步骤时，可以逐步执行以下命令。每一步成功后再继续：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.lock.txt

Push-Location frontend
npm.cmd ci --cache ../work/npm-cache
npm.cmd run build
Pop-Location

.\.venv\Scripts\python.exe -m uvicorn backend.api.main:app --host 127.0.0.1 --port 8765
```

这些命令无需激活虚拟环境。Python 的直接依赖清单是 `requirements.txt`，日常复现安装以 `requirements.lock.txt` 为准；前端使用 `package-lock.json` 锁定依赖。

## 4. Edge 扩展安装

1. 在 Edge 地址栏输入 `edge://extensions`。
2. 开启“开发人员模式” → “加载解压缩的扩展”。
3. 选择完整的 `extension/` 目录，不能只选择其中的 `background/` 或 `popup/`。
4. 打开本地工作台，在“BOSS 岗位”中生成配对码。
5. 在扩展弹窗中输入配对码并连接，按提示授权 BOSS 页面访问。
6. 在同一个 Edge 中自行登录 BOSS，完成扫码、验证码或协议确认。

配对码 10 分钟有效、仅可使用一次。代码更新后，在扩展管理页点击“重新加载”，然后刷新工作台；原配对通常可继续使用。详见 [扩展说明](../extension/README.md)。

## 5. 模型与运行配置

### DeepSeek

在工作台“设置”中保存自己的 Key，凭据存入 Windows 凭据存储，不写入业务数据库。当前 UI 和后端固定使用 `deepseek-flash`，接口固定为官方地址，不支持在设置页切换任意模型或代理地址。

也可由外部运行环境提供 `DEEPSEEK_API_KEY`；环境变量优先于系统凭据。**项目不自动加载 `.env`**，无需为部署创建包含真实 Key 的文件。

本地 OCR 负责识别图像；配置 Key 后，简历结构化提取可能继续调用 DeepSeek。匹配与文案生成会使用必要的资料和 JD。若只想体验流程，使用虚构演示资料和确定性样例模式即可。

### 环境变量

| 变量 | 默认 / 作用 |
| --- | --- |
| `BOSS_AGENT_DATA` | 默认项目根 `data/`；指定其他目录时使用绝对路径 |
| `DEEPSEEK_API_KEY` | 可选，优先于 Windows 凭据；不要写入源码或提交记录 |
| `BOSS_AGENT_NOTIFICATIONS` | `1` 启用 Windows 通知；`start.cmd` 默认设置为 `1` |
| `PYTHON_KEYRING_BACKEND` | 测试可设为 `keyring.backends.null.Keyring`，禁用系统凭据读取 |

例如将业务数据放到独立位置：

```powershell
$env:BOSS_AGENT_DATA = 'D:\BOSS_Agent_Data'
.\start.cmd
```

这是切换数据目录，不会自动搬迁旧数据。只支持单后端实例运行，不要用多个 workers 同时操作同一份任务数据。

## 6. 开发模式

分别打开两个 PowerShell 终端，都从项目根目录开始。

终端 A — 后端：

```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.api.main:app --host 127.0.0.1 --port 8765
```

终端 B — 前端：

```powershell
Set-Location frontend
npm.cmd run dev -- --port 5173 --strictPort
```

开发页面为 [http://127.0.0.1:5173](http://127.0.0.1:5173)，`/api` 请求由 Vite 转发到后端。使用 `--strictPort` 避免端口被占时自动换号：工作台来源校验仅允许限定端口。生产模式只使用 `8765`，无需同时运行 Vite。

为了避免代码重载中断正在执行的任务，示例没有启用 `--reload`。真实投递时也不要重启后端。

<a id="verification"></a>
## 7. 验证安装

在新开的测试终端执行以下命令，使用独立数据和空凭据后端。执行完关闭该终端，避免测试环境变量影响日常启动。

```powershell
$env:DEEPSEEK_API_KEY = ''
$env:PYTHON_KEYRING_BACKEND = 'keyring.backends.null.Keyring'
$env:BOSS_AGENT_DATA = Join-Path $PWD 'work\test-data'
$env:BOSS_AGENT_OPEN_LOGIN = ''
$env:BOSS_AGENT_NOTIFICATIONS = '0'
New-Item -ItemType Directory -Force -Path work/tmp | Out-Null
$env:TEMP = Join-Path $PWD 'work\tmp'
$env:TMP = $env:TEMP
.\.venv\Scripts\python.exe -m pytest -q

Push-Location frontend
node --test tests/*.test.mjs
npm.cmd run build
Pop-Location
```

默认测试会跳过原生 OCR 和部分隔离浏览器测试。需要额外验证时，在上述测试环境中执行：

```powershell
.\.venv\Scripts\python.exe -m playwright install chromium
$env:BOSS_AGENT_BROWSER_FIXTURE_TEST = '1'
.\.venv\Scripts\python.exe -m pytest -q --native-ocr
```

上述浏览器测试使用隔离的模拟页面，不是实际向招聘者发送消息。测试通过也不代表真实 BOSS 页面永久兼容。

## 8. 更新与备份

更新前先停止正在执行的投递任务，再停止本地服务，备份当前数据目录。默认内容为：

```text
data/
├── business.sqlite       # 岗位、资料、队列、授权和动作回执
├── checkpoints.sqlite    # MOCK 图检查点
└── assets/               # 上传文件与规范化简历图片
```

备份整个数据目录；若存在 SQLite 的 `-wal` / `-shm` 文件，也一起保留。Windows 凭据不在其中，换电脑后需要重新配置 Key。浏览器扩展的配对状态也不是数据库备份的一部分。

更新源码后运行 `setup.ps1` 重装依赖并构建，然后重新加载 Edge 扩展、启动工作台。服务重启会暂停/停止未完成任务，不会自行重新调用模型或重发消息；进入工作台核对状态后处理。

## 9. 缓存清理

先停止测试、安装和开发构建，再执行：

```powershell
.\scripts\clean-cache.ps1 -WhatIf
.\scripts\clean-cache.ps1
```

| 清理 | 保留 |
| --- | --- |
| 源码目录的 `__pycache__`、pytest / Ruff / mypy 缓存 | `data/` 中全部业务数据和简历 |
| `work/npm-cache/` 的依赖下载缓存 | `work/` 内历史备份、日志、截图、实验记录 |
| Vite 缓存、TypeScript 构建信息 | `.venv/`、`node_modules/` 和 `frontend/dist/` |

脚本验证路径位于当前项目内，并拒绝符号链接 / 目录联接。依赖下载缓存清理后，下次安装可能需要重新联网下载。

## 10. 常见问题

| 现象 | 处理 |
| --- | --- |
| `python` / `npm.cmd` 找不到 | 确认已安装并加入 PATH，重新打开终端；检查版本后重试 |
| 提示 `Frontend not built` | 运行 `setup.ps1`，或到 `frontend/` 重新执行 `npm.cmd run build` |
| `8765` 被占用 | 检查是否重复启动；优先停止旧实例。扩展 CSP 固定使用 `8765`，不要只改单个端口 |
| 扩展连接不上 | 确认服务仍在运行，使用 `127.0.0.1` 而非局域网 IP，重新生成配对码 |
| 已配对但无法读取 | 配对不等于 BOSS 登录；在同一 Edge 登录，并授权页面访问 |
| Key 保存失败 | 检查 Windows 凭据存储是否可用；不要把 Key 写进配置文件来绕过问题 |
| 模型认证 / 限流 / 不可用 | 在服务提供方核对 Key、额度与模型可用性；当前模型名称由项目代码固定 |
| 简历文本不完整 | 核对原图和识别结果，补充文本、学历与技能后重新确认资料 |
| 工作台“监控”不更新 | 当前自动监控已关闭，刷新只读取本地记录，见 [状态说明](DELIVERY_MONITOR.md) |
| 想部署到云服务器或 Docker | 当前依赖本机登录浏览器、Windows 凭据和本地来源校验，仓库未提供这一部署方式 |
