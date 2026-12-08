# Agy Pet

一个轻量级 **Antigravity** 桌面悬浮宠物插件：专注实时提醒 Agent 的运行状态，作为桌面上的一个小点缀。

- **双生态素材兼容**：
  - 原生支持 **Codex Pets** 资源包标准（v1 `8×9` 与 v2 `8×11` 含 16 方向盯鼠标）。
  - 支持资产级直读 **`dsh-pet`** 透明 `.webm`（macOS 优先 `.mov`）素材包（仅消费动画映射，不引入独立聊天/语音/待办/物理引擎）。
- **独立宠物管理（不依赖安装 Codex 或 DSH）**：
  - 所有导入或下载的宠物统一托管在插件持久化目录 `${PLUGIN_DATA}/pets/`。
  - 支持本地拖拽 / 文件选择器导入（文件夹、`.zip`、单张 `.webp`/`.png` 精灵图）以及**社区 Codex 宠物画廊一键搜索安装**。
  - 同时可选只读自动发现本机已有的 `~/.codex/pets` 与 `~/.dsh/dsh-pet`。
- **轻量交互**：
  - 紧凑透明置顶小窗，支持手动拖拽并记住位置，双击宠物或点击状态气泡一键切回 Antigravity 主窗口。
  - 内置 `/pet` Skill 与系统托盘/右键菜单。
  - **可选气泡文字回复**：在 Antigravity App 中启用插件附带的 `Agy Pet Reply Bridge` Sidecar 后，任务结束时的状态气泡会自动显示单行文字输入框，回车直接续发消息到对应会话。
- **平台支持**：主力面向 **Windows**，同时支持 **macOS**；Antigravity App / CLI / IDE 均可触发状态联动（Sidecar 回复桥接仅限 Antigravity App）。

> 本仓库默认不捆绑第三方角色素材，首次启动时桌宠以极简占位形态出现，点击即可打开管理窗口导入本地素材或从社区画廊一键安装。

---

## 快速开始（构建与安装）

前置要求：**Node.js >= 22.12.0**

```bash
# 1. 安装依赖（国内网络建议配置 Electron 镜像加速）
# Windows PowerShell:
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
npm install

# 2. 构建产物（生成 dist/）
npm run build

# 3. 运行测试与校验
npm run check
```

### 安装为 Antigravity 插件

将本仓库（包含构建后的 `dist/`）链接或复制到 Antigravity 全局插件目录，或使用 CLI 安装：

```bash
# 方式一：通过 Antigravity CLI 安装
agy plugin install .

# 方式二：手动复制到全局插件目录
# ~/.gemini/config/plugins/agy-pet/
```

启用插件后，`mcp_config.json` 会自动拉起本地守护进程与桌面悬浮小窗，`hooks.json` 会自动开始同步 Agent 运行状态。

> 如果本机没有打包 Electron，安装脚本（`install.sh` / `install.ps1` / `npm run install:local`）会自动检测并询问是否提前下载安装 Electron；若跳过，首次启动时也会按以下优先级查找或自动下载：
> `AGY_PET_ELECTRON_PATH` → 插件目录 `node_modules/electron` → `~/.agy-pet/electron` → 复用已有的 `~/.dsh/electron` → 自动下载至 `~/.agy-pet/electron`（优先 GitHub 官方源，不可用时自动回退至 npmmirror，也支持 `AGY_PET_ELECTRON_MIRROR` / `ELECTRON_MIRROR`）。

### 本地独立调试（不启动 Antigravity）

```bash
npm run dev:pet
```

---

## 启用可选的气泡文字回复（仅 Antigravity App）

默认状态下，宠物气泡仅作提醒，点击切回 Antigravity 主窗口。

如果希望在任务完成时直接在气泡里打字续聊，只需在 Antigravity App 的设置/配置中启用本插件自带的 Sidecar `agy-pet/reply-bridge`（`Agy Pet Reply Bridge`）。启用后桌宠会自动检测到桥接服务上线，并在可回复状态下显示单行输入框。

> 注意：该能力用于文字对话接续；遇到原生命令权限审批弹窗或 `ask_question` 多选题时，请点击气泡切回主窗口操作。

---

## 许可与致谢

- 本项目代码采用 **MIT License**（见 [LICENSE](./LICENSE)）。
- 内置的 Gemini 娘主题应用图标（`assets/icons/*.png`）：**Gemini 娘形象设定来自 B 站 @ZipZipPipe ，相关图片资源遵循 CC BY-NC-SA 4.0 协议**。
- 兼容 [Codex Pets](https://github.com/legeling/awesome-codex-pet) 资源包格式，以及 [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 的透明视频素材包结构（第三方宠物角色素材包版权归原作者所有，本仓库不包含第三方宠物资源包）。
