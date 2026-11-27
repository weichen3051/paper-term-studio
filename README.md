# 论文研读台（Paper Term Studio）

> 论文库导航、PDF 阅读、术语解读三合一的桌面应用。PDF 由应用自身渲染，不受浏览器内置阅读器限制。

一个用 Electron 构建的跨平台桌面应用，把**学习路线规划**、**PDF 连续阅读**、**AI 划词解读**与**批注归档**集中在同一个窗口里。你只需要把自己的论文文件夹交给它，它会用 AI 规划一条由浅入深的学习路线，并在你阅读时随时解释选中的术语与句子。

---

## 功能亮点

- **AI 学习路线**：扫描论文文件夹，按由浅入深分阶段规划路线，给出每阶段目标与选读理由；可按研究方向定制。
- **多工作空间**：一个论文文件夹 = 一个独立工作空间，路线、已读进度、批注互不干扰。
- **自建 PDF 阅读器**：竖向连续滚动、按真实尺寸排版、缩放、页码跳转，支持中文 CMap 与系统字体回退。
- **划词解读**：选中文字自动填入固定问答格式，回车发送；AI 带上当前页原文作为上下文。
- **术语表与批注**：查询结果按论文归档，可搜索、编辑、导出 Markdown / CSV。
- **多模型支持**：DeepSeek、OpenAI、通义千问、Kimi、智谱 GLM、豆包、Claude、Gemini 及自定义兼容接口。
- **本地数据**：密钥、路线、进度、批注全部保存在本机，不上传服务器。

## 界面速览

![界面预览](docs/preview.png)

窗口分为三栏：左侧是学习路线 / 论文库，中间是 PDF 阅读区，右侧是解读 / 术语表 / 批注。完整功能演示见 [预览 PDF](docs/论文研读台-预览.pdf)。

## 快速开始

### 环境要求

- Node.js 18+
- npm
- Windows / macOS / Linux（Electron 支持的主流平台）

### 安装与启动

```bash
# 1. 进入项目目录
cd paper-term-studio

# 2. 安装依赖（首次需要联网）
npm install

# 3. 启动应用
npm start
```

Windows 用户也可在安装依赖后双击 `启动.cmd` 一键启动。

### 首次设置

首次启动会进入三步向导：

1. **选择 AI 服务商并填入密钥** —— 可选填研究方向与个性化要求，让路线更贴合你的领域。
2. **添加论文文件夹** —— 可多选、可粘贴路径；应用会递归扫描其中的 PDF（最多 4 层子目录）。
3. **自动生成学习路线** —— 应用自动检索 PDF 并调用 AI 规划路线。

密钥仅保存在本机 `data/config.json`，请勿将填写后的配置文件上传到公开位置。

## 支持的 AI 服务商

| 服务商 | 协议 | 默认模型 |
| --- | --- | --- |
| DeepSeek | OpenAI 兼容 | deepseek-chat |
| OpenAI | OpenAI 兼容 | gpt-4o-mini |
| 通义千问（阿里云百炼） | OpenAI 兼容 | qwen-plus |
| Kimi（月之暗面） | OpenAI 兼容 | moonshot-v1-8k |
| 智谱 GLM | OpenAI 兼容 | glm-4-flash |
| 豆包（火山方舟） | OpenAI 兼容 | doubao-seed-1-6-flash |
| Claude（Anthropic） | Anthropic Messages | claude-sonnet-4-5 |
| Google Gemini | Gemini generateContent | gemini-2.5-flash |
| 自定义 / 兼容接口 | OpenAI 兼容 | 自行填写 |

设置面板提供「获取模型」与「检测连接」，可先验证密钥、地址与模型是否可用，再保存配置。

## 使用说明

完整功能说明见 [使用说明.md](使用说明.md)，涵盖：

- 工作空间管理与学习路线更新
- PDF 阅读、切换与中文显示
- 划词解读、右键快捷操作与术语表
- 批注的创建、编辑与导出
- 顶部菜单与数据文件位置

## 数据存储

所有数据位于应用目录下的 `data/`：

| 文件 | 内容 |
| --- | --- |
| `config.json` | 服务商、接口地址、模型、API 密钥、向导状态 |
| `workspace.json` | 工作空间列表与当前空间 |
| `spaces/<空间ID>/route.json` | 该空间的 AI 学习路线 |
| `spaces/<空间ID>/progress.json` | 已读标记 |
| `spaces/<空间ID>/annotations.json` | 批注 |
| `library.json` | 论文库与书签目录缓存 |
| `terms.json` | 术语表与追问记录 |

PDF 本身不会复制到应用目录，只记录原文件路径。仓库仅提供 `data/config.example.json` 配置模板，不含任何实际密钥或论文数据。

## 项目结构

```
paper-term-studio/
├── main.js              # 主进程：窗口、数据读写、目录扫描、AI 请求、导出
├── preload.js           # 渲染进程与主进程的安全桥接
├── renderer.js          # 界面交互逻辑
├── index.html           # 界面结构
├── styles.css           # 界面样式
├── data/                # 本机数据（含配置模板）
├── icons/               # 应用图标
├── docs/                # 项目预览 PDF 与界面示意图
├── background.js / content.js / sidepanel.* / manifest.json / offscreen.*  # 早期浏览器扩展方案（保留备用）
├── 使用说明.md           # 完整功能说明
└── 恢复说明.md           # 源码恢复步骤
```

## 已知限制

- 仅处理**文字层 PDF**（绝大多数论文 PDF 支持）；扫描版图片 PDF 无法划词与提取文字。
- PDF 无内嵌书签时，目录为空，不影响其他功能。
- AI 路线规划与划词解读需要联网，按所用服务商规则计费；论文集合未变化时不会重复调用接口。
- AI 调用失败时会退回按文件夹分组显示，不影响阅读。

## 许可证

[MIT](LICENSE)
