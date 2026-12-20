# ClearFlow

[![License: MITNC-1.0](https://img.shields.io/badge/License-MIT%20%2B%20NO%20CLAUDE%20(MITNC--1.0)-blue.svg)](./LICENSE)

轻量级、本地优先的个人日常记账 Web 应用（Local-First Personal Bookkeeping Web App）。支持 **随手记 (Suishouji)** 历史 `.xlsx` 账本完整导入与多格式导出、**多模态大模型账单截图识别与待确认入账**、**分类纠偏记忆学习**，以及 **本人账户内部转账与还款对冲**。

> **核心定位 / Design Philosophy**
> - **Local-First & Zero-Friction**：单命令本地启动，所有账本数据保存在用户主目录下的本地 SQLite 数据库（默认 `~/.clearflow/clearflow.db`，即 `$HOME/.clearflow/clearflow.db`，与代码仓库隔离以防误提交个人数据），不依赖云端后端。
> - **Pure Integer Arithmetic**：所有金额在解析与入库阶段统一转换为整数分（`amountCents`），杜绝浮点误差。
> - **Human-in-the-Loop AI Import**：大模型识别的账单流水统一先进入「待确认清单」，不会直接污染正式账本与收支统计；用户修改分类后自动沉淀纠偏规则。

---

## 环境要求 / Requirements

- **Node.js**: `>= 24.0.0`（已在 `v24.17.0` 验证，原生使用 `node:sqlite`、`node:test` 与原生 TypeScript 类型剥离）
- **npm**:随 Node.js 附带（Windows PowerShell 下请使用 `npm.cmd`）
- **浏览器 E2E 测试（可选）**: Microsoft Edge（通过 `playwright-core` 无头运行）

---

## 快速开始 / Quick Start

### 1. 安装依赖 / Install Dependencies

```powershell
npm.cmd install
```

### 2. 类型检查与前端构建 / Typecheck & Build

```powershell
# 静态类型检查 (Node 24 erasableSyntaxOnly + React TSX)
npm.cmd run typecheck

# 构建 React SPA 至 dist/web/
npm.cmd run build
```

### 3. 启动应用 / Start Application

```powershell
npm.cmd start
```

默认访问地址：**`http://127.0.0.1:3000`**

应用同时托管编译后的前端静态资源（`dist/web/`）与 REST API（`/api/*`）。首次启动会自动初始化本地 SQLite 数据库，并预置随手记标准收支分类体系（13 个一级支出分类 / 51 个二级支出分类，3 个一级收入分类 / 11 个二级收入分类）。

### 环境变量 / Environment Variables

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | HTTP 服务监听地址（局域网/移动端调试可设为 `0.0.0.0`） |
| `PORT` | `3000` | HTTP 服务监听端口（测试环境可传 `0` 分配临时端口） |
| `CLEARFLOW_DATA_DIR` | `~/.clearflow` | 默认本地数据目录（存放数据库与快照备份，支持 `~` 展开） |
| `CLEARFLOW_DB_PATH` | `~/.clearflow/clearflow.db` | 本地 SQLite 数据库文件路径（优先级高于 `CLEARFLOW_DATA_DIR`） |
| `CLEARFLOW_BACKUP_DIR` | `<db目录>/backups` | 本地快照备份 `.db` 存放目录（默认 `~/.clearflow/backups`） |
| `CLEARFLOW_MCP_TOKEN` | *(可选)* | 为 HTTP MCP 端点 `/mcp` 启用 Bearer Token 鉴权 |
| `SUISHOUJI_SAMPLE_PATH` | *(可选)* | 指定本地随手记 `.xlsx` 样本文件路径，供实盘导入校验使用 |

---

## 测试与验证 / Testing

```powershell
# 运行单元测试、基础设施集成测试与 HTTP API 测试
npm.cmd test

# 运行无头浏览器 E2E 测试 (桌面端 1280x800 & 移动端 390x844)
npm.cmd run test:e2e
```

---

## 核心功能概览 / Features

1. **账本流水 (`Ledger`)**
   - 展示真实总收入、真实总支出、净结余与内部转账对冲额（内部转账与余额/负债调整不计入真实收支统计）。
   - 支持按日期区间、交易类型、账户、一/二级分类、币种与关键词筛选，并支持全量或筛选后导出 **Excel (`.xlsx`)** 与 **UTF-8 BOM `.csv`**。
   - 支持快速记账（支出、收入、内部转账与信用卡/贷款还款）。
2. **智能识图与导入 (`Import & Pending`)**
   - **大模型账单识图**：支持上传 PNG / JPEG / WebP 账单截图，由兼容 OpenAI Chat Completions 协议的多模态视觉模型提取流水并匹配已有分类或建议新分类（`建议新增分类` 标识）。
   - **待确认清单隔离**：未确认条目不会进入正式账本与收支统计，支持单条编辑、记住纠偏规则、单条确认或整批确认入账。
   - **随手记历史账本导入**：原生兼容随手记 5 Sheet 导出格式（`支出`、`收入`、`转账`、`余额变更`、`负债变更`）及 ClearFlow 自导出 `流水明细` 格式，支持多币种与哈希去重。
3. **分类、账户与 AI 设置 (`Settings`)**
   - **账户管理**：区分资产账户与负债账户（信用卡/贷款），实时按币种计算余额。
   - **分类体系**：维护随手记标准分类与用户/AI 建议新增的二级分类树。
   - **分类纠偏记忆**：展示与管理由用户人工纠偏自动沉淀的匹配规则。
   - **大模型 API 配置**：自定义 `API Base URL`、`API Key`（前端脱敏展示）、模型名称与超时时间。

---

## 项目结构 / Project Structure

```text
ClearFlow/
├── package.json                 # 脚本与依赖配置 (type: module)
├── tsconfig.json                # Node 24 原生 TS 与 React TSX 共用类型检查配置
├── vite.config.ts               # Vite 构建配置 (输出至 dist/web/)
├── index.html                   # SPA 入口 HTML
├── docs/
│   ├── MARKET_RESEARCH.md       # 主流记账软件调研与随手记字段映射说明
│   ├── DATA_MODEL.md            # SQLite 表结构、余额公式与核心财务不变量
│   └── EXTENSION_CONTRACTS.md   # R5 财务分析与 MCP Agent 预留扩展契约
├── src/
│   ├── core/                    # 纯 TypeScript 领域模型、服务、备份、分块与扩展契约
│   ├── infra/                   # SQLite 仓储、Excel/CSV、OpenAI/OpenRouter 与 Google Drive 适配器
│   ├── mcp/                     # MCP 服务端（ClearFlowMcpAdapter、JSON-RPC 2.0、Stdio 入口）
│   ├── server/                  # node:http REST API + Streamable HTTP /mcp 端点与静态资源托管
│   └── web/                     # React + TypeScript 响应式前端应用
└── tests/                       # 核心、基础设施、API、MCP 与无头浏览器 E2E 测试
```

---

## MCP 服务端接入指南 / MCP Server Integration

ClearFlow 内置标准 **Model Context Protocol (MCP)** 服务端，支持其他 AI Agent（如 Antigravity、Cursor 或个人助手 Agent）直接查询、导入和修改账本数据（与 Web 界面共享同一份 SQLite WAL 数据库）。

### 方式一：Stdio 模式（推荐，适用于桌面端 / IDE / 本地 Agent）

```powershell
# 手动测试启动 Stdio MCP Server
npm.cmd run mcp
```

在 MCP 客户端配置中加入：

```json
{
  "mcpServers": {
    "clearflow": {
      "command": "node",
      "args": ["<path-to-ClearFlow>/src/mcp/main.ts"]
    }
  }
}
```

> 默认自动读写 `~/.clearflow/clearflow.db`（与 `npm.cmd start` 保持一致）；如需指定自定义数据库路径，可在 `env` 中追加 `"CLEARFLOW_DB_PATH"` 或 `"CLEARFLOW_DATA_DIR"`。

### 方式二：Streamable HTTP 模式（随 `npm.cmd start` 一同提供）

- 端点地址：`POST http://127.0.0.1:3000/mcp`（`GET /mcp` 返回服务元数据）
- 如需鉴权，启动前设置环境变量 `CLEARFLOW_MCP_TOKEN=<你的密钥>`，客户端请求头携带 `Authorization: Bearer <你的密钥>`。

### 可用能力概览
- **只读 Resources（5 项）**：`clearflow://ledger/summary`、`clearflow://accounts`、`clearflow://categories`、`clearflow://transactions`、`clearflow://pending-imports`（支持 URL 查询参数筛选）。
- **只读查询 Tools（6 项）**：`get_ledger_summary`、`list_accounts`、`list_categories`、`list_transactions`、`list_pending_imports`、`list_backups`。
- **受控写入与导入 Tools（13 项，均需 `userConfirmed: true`，新建/导入类均需持久化 `idempotencyKey` 防重）**：
  - 流水：`create_transaction`、`update_transaction`、`delete_transaction`
  - 账户与分类：`create_account`、`update_account`、`create_category`、`update_category`
  - 批量/AI 导入与审核：`import_transactions_batch`（支持直接入账或入待确认队列）、`import_document_with_ai`、`update_pending_import`、`confirm_pending_import`、`reject_pending_import`
  - 快照备份：`create_backup_snapshot`

---

## License

本项目采用 **[MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/the-shop/mitnc)** 开源许可协议（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`）：面向除 Anthropic, PBC 及其关联实体/产品以外的所有个人与组织提供类 MIT 宽松授权。完整条款请见仓库根目录 [LICENSE](./LICENSE)。
