<div align="center">

<img src="./assets/hero.png" alt="Agy Pet — Antigravity 轻量级桌面悬浮宠物插件" width="840" />

# Agy Pet

**为 [Antigravity](https://antigravity.google) 打造的轻量级透明桌面悬浮宠物插件。**

[English](./README.md) | **简体中文**

[![Node.js >= 22.12](https://img.shields.io/badge/Node.js-%3E%3D22.12.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Code License: MIT](https://img.shields.io/badge/代码协议-MIT-blue.svg)](./LICENSE)
[![Art License: CC BY-NC-SA 4.0](https://img.shields.io/badge/图标与头图-CC_BY--NC--SA_4.0-purple.svg)](https://creativecommons.org/licenses/by-nc-sa/4.0/)
[![Platform: Windows | macOS](https://img.shields.io/badge/支持平台-Windows%20%7C%20macOS-0078D6)](#快速开始)

</div>

---

**Agy Pet** 让 Antigravity 的 Agent 生命周期化作桌面上的一位灵动小搭子：透明无边框悬浮、像素级鼠标穿透不挡操作，实时响应多会话并发的思考、编码、查阅、等待、完成与报错状态，安静陪伴直到需要你出手。

> **零第三方桌宠捆绑**：本仓库默认不包含任何第三方角色素材包。首次启动时桌宠以极简占位徽章出现——点击即可打开 **Pet Manager**，拖拽导入本地素材，或从在线社区画廊一键安装心仪宠物。

---

## 核心特性

- **实时多会话状态联动**
  - 接入 Antigravity 的 `SessionStart`、`PreInvocation`、`PostInvocation`、`PostToolUse`、`Stop` 生命周期 Hook，短超时 fail-open 上报，绝不阻塞 Agent 执行。
  - **独立解耦的气泡窗口**：支持多会话状态气泡堆叠显示，靠近屏幕顶部时自动无缝翻折至下方，彻底告别窗口跳动闪烁。
  - **重载不丢状态**：会话快照自动持久化，并在守护进程启动后主动对齐实时 `ListConversations` 运行状态——哪怕任务跑了一半重载插件，桌宠也能立刻同步进行中的会话。
- **双生态素材兼容** _（详见 [宠物发现逻辑与资源格式规范](./docs/PET_FORMATS.zh-CN.md)）_
  - **Codex Pets（`v1` `8×9` & `v2` `8×11`）**：透明 `<canvas>` 渲染，自动跳过空白帧、支持拖拽左右奔跑以及 `v2` **16 方向盯鼠标**（Computer Use 操作时还会自动看向虚拟点击位置）。
  - **`dsh-pet` 透明视频素材包**：资产级直读透明 VP9+Alpha `.webm`（Windows/Linux）与 HEVC+Alpha / ProRes `.mov`（macOS），采用双 `<video>` GPU 预解码（`requestVideoFrameCallback`）与「快出 + 对数缓入」平滑切换，无重影、无切帧闪烁；仅消费动画配置，不引入独立聊天/语音/待办/物理引擎。
- **独立宠物管理与社区画廊**
  - **无需安装 Codex CLI 或 DSH**：所有导入和下载的宠物统一托管在插件持久化目录 `${PLUGIN_DATA}/pets/`。
  - 支持直接拖拽或选择导入**文件夹**、**`.zip` 压缩包**（内置 Zip-Slip 与体积护栏）以及**单张 `.webp` / `.png` 精灵图**。
  - 内置 **`codexpet.top`（`awesome-codex-pet`）** 与 **`codex-pets.net`** 两大社区画廊（默认按最新排序），自带零依赖 **HTTP / HTTPS / SOCKS5 代理** 与系统代理自动读取。
  - 可选**只读**自动发现本机已有的 `~/.codex/pets` 与 `~/.dsh/dsh-pet` 目录。
- **细腻的桌面交互体验**
  - 像素级 Alpha 通道点击穿透，透明区域完全不拦截底层窗口鼠标事件。
  - 丝滑且无 Windows 小数 DPI 漂移的自由拖拽，跨重启记住屏幕安全坐标，支持位置锁定与置顶开关。
  - 点击状态气泡（或双击桌宠）一键切回 Antigravity 主窗口；切回对应工作区窗口时，已完成的 `done` 气泡支持自动消退。
  - **可选气泡内联文字回复** _（Antigravity App）_：启用插件自带的 `Agy Pet Reply Bridge` Sidecar 后，任务完成时可在气泡内直接打字回车续聊。
  - **4 套可切换应用图标 & 4 种界面语言**：内置 3 款 Gemini 娘主题图标 + 经典矢量图标，设置中一键切换并实时同步至托盘图标、管理窗口、网页图标与 Antigravity 插件列表；界面支持 `简体中文` / `繁體中文` / `English` / `日本語`。
  - 内置 `/pet` Skill 与 `agy-pet_pet` MCP 工具，直接用自然语言就能让 Agent 帮你切宠、搜画廊或调参数。

---

## 快速开始

前置要求：**Node.js `>= 22.12.0`** · 主力平台：**Windows** 与 **macOS**（Antigravity App / CLI / IDE 均可驱动状态联动；Reply Bridge 气泡续聊 Sidecar 仅限 Antigravity App）。

### 方式一：通过 Release 压缩包安装

下载并解压 `agy-pet-v*.zip`，运行对应平台的安装脚本：

```powershell
# Windows (PowerShell)
.\install.ps1
# 或直接静默预装 Electron：
.\install.ps1 -Yes
```

```bash
# macOS / Linux
chmod +x ./install.sh
./install.sh
# 或直接静默预装 Electron：
./install.sh --yes
```

### 方式二：从源码构建并安装

```powershell
# 1. 安装依赖（国内网络建议配置 Electron 镜像加速）
# $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm install

# 2. 构建产物并运行完整检查（类型检查 + ESLint + 单元测试）
npm run check

# 3. 安装至 ~/.gemini/config/plugins/agy-pet（若缺少 Electron 会询问是否预装）
npm run install:local
```

也可以直接通过 Antigravity CLI 安装：

```bash
npm run build
agy plugin install .
```

安装完成后，在 **Antigravity → Plugins** 中启用（或重载）**Agy Pet**，插件将自动拉起本地守护进程与透明桌宠窗口，并立即开始同步 Agent 状态。

### 本地独立调试（不启动 Antigravity）

```bash
npm run dev:pet
```

---

## Electron 运行时与网络代理支持

为了保持插件本体轻巧，Agy Pet 按以下顺序解析或准备 Electron 运行时：

1. `AGY_PET_ELECTRON_PATH` 环境变量指定的二进制路径
2. 插件目录内的 `node_modules/electron`
3. `~/.agy-pet/electron`（可通过 `AGY_PET_HOME` 覆盖数据根目录）
4. 自动复用本机已有的 `~/.dsh/electron`（只读复用）
5. 若以上均不存在，自动下载至 `~/.agy-pet/electron`：**优先 GitHub 官方源**，不可达时自动回退至 **`npmmirror`**（亦支持 `AGY_PET_ELECTRON_MIRROR` / `ELECTRON_MIRROR` 自定义镜像）

Electron 下载与社区画廊请求均内置零依赖代理支持：

- 自动读取 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY`（不区分大小写），支持 `http://`、`https://`、`socks5://`、`socks5h://`。
- 当未设置代理环境变量时，自动回退读取**操作系统代理**（Windows WinINet 注册表 / macOS `scutil --proxy`）。

---

## 宠物发现逻辑与导入格式规范

想了解第三方宠物目录的扫描优先级与只读保护、Codex `v1`/`v2` 精灵图各行动画定义、`dsh-pet` 三种目录形态（形态 A/B/C）与 `workStatus[0..5]` 状态映射，以及 ZIP 导入安全限制？

👉 请查阅专门文档：**[docs/PET_FORMATS.zh-CN.md](./docs/PET_FORMATS.zh-CN.md)**（[English](./docs/PET_FORMATS.md)）。

---

## 启用可选的气泡文字回复（仅 Antigravity App）

默认模式下，气泡仅作状态提醒，点击即可将 Antigravity 主窗口切回前台。

如果你希望任务结束时直接在浮窗气泡里打字续聊：

1. 在 **Antigravity App** 中启用本插件自带的 **`Agy Pet Reply Bridge`** Sidecar（`sidecars/reply-bridge/sidecar.json`）。
2. 桌宠会自动感知桥接服务上线，并在可回复的气泡底部渲染单行输入框；回车即可通过 `agentapi send-message` 将消息直接续发到对应会话。

> 注意：气泡回复适合纯文字对话接续；遇到命令执行审批弹窗或 `ask_question` 交互选择题时，请点击气泡切回主窗口操作。

---

## `/pet` Skill 与 MCP 工具

启用插件后，可随时使用 `/pet` 或直接向 Antigravity 下达指令（例如“帮我从画廊搜一只猫猫桌宠”）。`agy-pet_pet` MCP Server 提供以下工具：

| 工具名                  | 功能说明                                                                   |
| :---------------------- | :------------------------------------------------------------------------- |
| `get_pet_status`        | 查看当前活跃宠物、Agent 状态、可见性与 Reply Bridge 连接状态               |
| `list_pets`             | 列出所有已发现的宠物（托管目录、内置、Codex、dsh-pet）                     |
| `switch_pet`            | 按 ID、slug 或模糊关键词立即切换宠物                                       |
| `open_pet_manager`      | 打开桌面 Pet Manager 管理与设置窗口                                        |
| `import_pet`            | 从本地路径导入文件夹、`.zip` 压缩包或单张 `.webp`/`.png` 精灵图            |
| `search_gallery_pets`   | 按关键词搜索在线 Codex Pets 社区画廊                                       |
| `install_gallery_pet`   | 一键从社区画廊下载并安装宠物到插件托管目录                                 |
| `toggle_pet_visibility` | 显示、隐藏或切换桌宠可见性                                                 |
| `update_pet_settings`   | 调整缩放（`scale`）、透明度（`opacity`）、置顶、锁位置、气泡开关与停留时长 |

---

## 架构与安全设计

```text
Antigravity Hooks ──► hook-reporter.mjs ──┐
Antigravity MCP   ──► mcp-server.mjs    ──┼──► 本地守护进程 (127.0.0.1 + 32B 随机 Token)
Reply Sidecar     ──► reply-bridge.mjs  ──┘        │  HTTP + SSE
                                                   ▼
                                         Electron 桌面渲染层
                                   ┌───────────────┴───────────────┐
                            悬浮桌宠主窗口               独立气泡堆叠窗口
                         (Canvas / 双缓冲 Video)         (多会话状态气泡)
                                                   + 按需打开的 Pet Manager
```

- **本地环回与鉴权隔离**：守护进程仅监听 `127.0.0.1`，所有写接口校验每进程随机生成的 32 字节 `x-agy-pet-token`，并拦截跨站 `Sec-Fetch-Site` 请求。
- **Electron 渲染沙箱**：严格开启 `contextIsolation: true`、`nodeIntegration: false` 与严格 CSP，杜绝将任何不可信内容写入 `innerHTML` / `outerHTML` / `document.write`。
- **安全的文件与子进程边界**：系统窗口激活与 Sidecar 调用全程使用 `execFile` 参数数组（无 Shell 拼接）；所有资源读取、ZIP 解压与删除操作均经过 `path.resolve` 前缀隔离校验。

---

## AI Usage Disclosure

先把丑话（或者说实话）说在最前面：本项目是一座 **100% 纯血、含 AI 量高到爆表的 vibe coding 纪念碑**——在人类只负责动嘴提需求、指指点点的情况下，**从第一行代码到最后一张头图完全由 AI 编写与产出**（具体而言，目前是 **Gemini 4 Neon w/ Antigravity**）。

挂名在本仓库上的“名义开发者”对项目自身的架构设计、状态机逻辑、Electron 渲染黑魔法等**彻头彻尾一窍不通**。如果你在代码里发现了什么惊世骇俗的逻辑或玄学 Bug，**请千万不要质询名义开发者**——问了他也只会瞳孔地震，然后把键盘推给 AI。有任何疑问或想法，**feel free to duplicate yourself!**

---

## Contribution

本项目**仅供作者自用**，因此你提交的任何 PR、Issue 或改进建议，除非作者本人刚好也馋这个功能，否则大概率会进入赛博静音模式、石沉大海。

更现实的是：如果你是第一批刷到这个项目的有缘人，恭喜你——**作者本人此时已经把当周的 Gemini 额度彻底干穿了**，眼下连改一个错别字的算力都没有，真·什么也做不了。

所以，**feel free 在遵循许可协议的情况下，大胆 Fork 并打造你自己的 Enhanced、Pro、ProMax、Ultra（乃至 Ultra Max 至尊纪念版）！**

---

## License

- **项目源代码**：采用 **[MIT License](./LICENSE)** 开源（全部运行时与构建依赖均为 MIT / Apache-2.0 协议，未引入任何 GPL 代码）。
- **Gemini 娘主题图标与头图资源**（`assets/icons/*.png`、`assets/hero.png`）：
  > **本项目中图标的 Gemini 娘形象设定来自 B 站 `@ZipZipPipe`，在 Gemini 4 Neon 的指导下使用 GPT Image 2.6 Sunburst 生成，相关图片资源遵循 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 协议。**
- **第三方生态致谢**：
  - 兼容 **[Codex Pets](https://github.com/legeling/awesome-codex-pet)** 资源包标准及社区画廊（**[codexpet.top](https://codexpet.top)** / **[codex-pets.net](https://codex-pets.net)**）。
  - 兼容 **[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)** 透明视频素材包格式。第三方宠物角色素材包版权均归原作者所有，本仓库不包含任何第三方宠物资源包。
