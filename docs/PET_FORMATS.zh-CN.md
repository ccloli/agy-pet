# 宠物发现逻辑与资源格式规范

> [English](./PET_FORMATS.md) | **简体中文**

Agy Pet 采用**格式优先、零第三方素材捆绑**的设计：本仓库不包含任何第三方桌宠角色包，而是通过多来源自动发现、本地导入以及在线社区画廊一键安装来管理桌宠。

本文档详细说明：

1. [宠物发现目录、优先级与只读边界](#1-宠物发现目录优先级与只读边界)
2. [Codex Pets 资源规范（`codex-v1` / `codex-v2`）](#2-codex-pets-资源规范codex-v1--codex-v2)
3. [`dsh-pet` 视频素材包规范（`dsh-webm`）](#3-dsh-pet-视频素材包规范dsh-webm)
4. [本地导入方式与安全限制](#4-本地导入方式与安全限制)
5. [在线社区画廊数据源](#5-在线社区画廊数据源)

---

## 1. 宠物发现目录、优先级与只读边界

本地守护进程在加载宠物列表（`discoverAllPets`）时，会按固定优先级依次扫描以下四个来源。每个宠物会获得带命名空间的唯一 ID `<source>:<slug>`（`dsh-pet` 类型会附加 `dsh-` 前缀），若后续扫描到重复 ID 会自动去重跳过。

| 优先级 | 来源标识    | 扫描目录                                                                        | 配置开关                          | 读写 / 删除权限                    |
| :----: | :---------- | :------------------------------------------------------------------------------ | :-------------------------------- | :--------------------------------- |
|   1    | `builtin`   | `<pluginRoot>/assets/default-pet` 与 `<pluginRoot>/assets/pets/*`（可选）       | 存在时自动扫描                    | **只读**                           |
|   2    | `managed`   | `${PLUGIN_DATA}/pets/*`（默认 `~/.agy-pet/pets/*`，可通过 `AGY_PET_HOME` 覆盖） | 始终开启                          | **可读写**（导入、画廊安装、删除） |
|   3    | `codex-dir` | `$CODEX_HOME/pets/*`（默认 `~/.codex/pets/*`）                                  | `discoverCodexDir`（默认 `true`） | **严格只读**                       |
|   4    | `dsh-dir`   | `$DSH_HOME/dsh-pet`（默认 `~/.dsh/dsh-pet`）+ `customDshPaths` 中的自定义目录   | `discoverDshDir`（默认 `true`）   | **严格只读**                       |

### 安全边界

- **绝不修改或删除外部目录**：UI 和 API 中的删除操作仅允许针对 `source === 'managed'` 的宠物，并且会通过 `path.resolve` 前缀校验严格限制在 `${PLUGIN_DATA}/pets/` 内部。
- **无需预先安装 Codex 或 DSH**：即使本机未安装 Codex CLI 或 DSH，也可以直接把素材导入到 `${PLUGIN_DATA}/pets/`，或通过内置画廊一键下载使用。
- **静态资源路径隔离**：渲染层请求 `/assets/pet/:id/*` 时，所有相对路径都会约束在该宠物的 `rootDir`（或 `dsh-pet` 的 `animationDirs`）之内，自动拦截路径穿越（`..`）与空字节注入。

---

## 2. Codex Pets 资源规范（`codex-v1` / `codex-v2`）

原生兼容社区 [Codex Pets](https://github.com/legeling/awesome-codex-pet) 精灵图标准。渲染层使用透明 `<canvas>` 绘制，并基于像素 Alpha 通道实现鼠标穿透（透明区域不挡底层窗口点击）。

### 2.1 目录结构

```text
my-codex-pet/
├── pet.json            # 可选元数据清单（支持标准 JSON 与 JSONC 注释）
└── spritesheet.webp    # 必需：spritesheet.webp 或 spritesheet.png（或由 spritesheetPath 指定）
```

> 若目录中省略了 `pet.json`，Agy Pet 会直接使用目录名作为 `slug` 和显示名称，依次尝试 `spritesheet.webp` / `spritesheet.png`，并根据图片高度自动推断 `v1` 或 `v2`。

### 2.2 `pet.json` 字段说明

所有字段均为可选，支持 JSONC 注释与尾随逗号：

```jsonc
{
  // 唯一标识（会自动规范化为 [a-z0-9._-]）；默认取目录名
  "id": "my-pet",
  // 管理窗口中展示的名称（未填写时依次回退到 name、目录名）
  "displayName": "我的桌宠",
  // 可选简介
  "description": "陪你写代码的摸鱼搭子",
  // 1 = 8×9 网格（标准版），2 = 8×11 网格（增加 16 方向盯鼠标）
  // 未填写时自动按高度推断：Math.round(height / 208) >= 11 ? 2 : 1
  "spriteVersionNumber": 2,
  // 精灵图相对路径（默认按 spritesheet.webp -> spritesheet.png 查找）
  "spritesheetPath": "spritesheet.webp",
}
```

### 2.3 精灵图网格与行号映射

- **支持格式**：PNG 与 WebP（直接从二进制文件头解析宽高，完整支持 VP8 / VP8L / VP8X WebP 块）。
- **网格规格**：
  - **v1（`codex-v1`）**：`8 列 × 9 行`（标准尺寸 `1536 × 1872`，单格 `192 × 208`）。
  - **v2（`codex-v2`）**：`8 列 × 11 行`（标准尺寸 `1536 × 2288`，单格 `192 × 208`）。
  - 非标准分辨率同样兼容，运行时按 `cellWidth = floor(imageWidth / 8)`、`cellHeight = floor(imageHeight / rows)` 自动切分。
- **空白帧自动跳过**：播放时会自动忽略整格完全透明的空白帧，因此某一行可以少于 8 帧。

|     行号（Row）      | 动画语义                            | Agy Pet 触发时机                                                                                                                                                             |
| :------------------: | :---------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|         `0`          | 待机（Idle）                        | 当前无活跃 Agent 会话（`idle`）                                                                                                                                              |
|         `1`          | 向右跑（Run Right）                 | 向右拖拽桌宠移动时                                                                                                                                                           |
|         `2`          | 向左跑（Run Left）                  | 向左拖拽桌宠移动时                                                                                                                                                           |
|         `3`          | 挥手打招呼（Wave）                  | 单击桌宠或触发 `SessionStart` 问候时                                                                                                                                         |
|         `4`          | 任务完成（Done）                    | Agent 完成一轮回复（`done`）                                                                                                                                                 |
|         `5`          | 报错提醒（Error）                   | 会话执行出错（`error`）                                                                                                                                                      |
|         `6`          | 等待输入（Waiting）                 | Agent 等待用户回复或审批（`waiting`）                                                                                                                                        |
|         `7`          | 思考 / 工作中（Thinking / Working） | Agent 正在思考或执行工具（`thinking`、`working`）                                                                                                                            |
|         `8`          | 查阅代码（Review）                  | Agent 正在读文件或搜索代码（`review`）                                                                                                                                       |
| `9`–`10` _（仅 v2）_ | 16 方向盯鼠标（Cursor Look）        | 开启 `cursorLook` 且处于 `idle` 时，眼神跟随鼠标（或 Computer Use 点击坐标）；从 `-π/2`（正上方 12 点钟方向）顺时针均分 16 个扇区：第 `9` 行 `0..7` 列接第 `10` 行 `0..7` 列 |

---

## 3. `dsh-pet` 视频素材包规范（`dsh-webm`）

对 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 生态透明视频素材包提供**资产级直读兼容**。Agy Pet **只消费动画配置与视频素材**，不会引入第三方聊天机器人、语音、待办或物理引擎。

播放层采用双 `<video>` 缓冲区 + GPU 预解码（`requestVideoFrameCallback`）+ 快出/对数缓入切换机制（杜绝重影与切帧闪烁），同样支持像素级 Alpha 透明点击穿透。

### 3.1 支持的目录形态

无论外部目录自动发现还是本地文件夹 / ZIP 导入，均自动识别以下三种布局：

#### 形态 A — 标准资源包结构

```text
my-dsh-pack/
└── assets/                  # 也支持嵌套一层 dsh-pet/assets/
    ├── config.jsonc
    ├── logo.png             # 可选头像（logo.png | avatar.webp | avatar.png | main-character.png）
    ├── webm/                # 透明通道 VP9+Alpha .webm（Windows / Linux 优先）
    │   ├── idle.webm
    │   └── ...
    └── mov/                 # 透明通道 HEVC+Alpha / ProRes 4444 .mov（macOS 优先）
        └── ...
```

#### 形态 B — `$DSH_HOME/dsh-pet` 用户根目录结构

```text
~/.dsh/dsh-pet/
├── main-config.jsonc
├── main-animation/
│   ├── webm/                # 或 mov/，或直接平铺 *.webm / *.mov
│   └── ...
└── pet/
    ├── neko-config.jsonc    # 任意 <名称>-config.json 或 <名称>-config.jsonc
    ├── neko-avatar.png      # 可选 <名称>-avatar.{png,webp,jpg,jpeg,svg}
    └── neko-animation/
        ├── webm/
        └── ...
```

#### 形态 C — 扁平单包结构

```text
my-flat-dsh-pet/
├── config.jsonc             # 或 <名称>-config.json / <名称>-config.jsonc
├── avatar.png               # 可选 logo/avatar/*-avatar.{png,webp,jpg,jpeg,svg}
├── webm/                    # 依次检索 mov/、animation/、*-animation/、*-animation/webm/ 及根目录
│   ├── standby.webm
│   └── ...
```

### 3.2 Agy Pet 消费的 `config.jsonc` 字段

动画名称为**不含扩展名的文件名主干**（例如 `"thinking_01"` 会自动匹配 `thinking_01.webm` 或 `thinking_01.mov`）。完整 `dsh-pet` 配置中的其他无关字段会被安全忽略。

```jsonc
{
  // 可选宠物名称（优先取 pets[0].name，否则回退到目录名/文件前缀）
  "pets": [{ "id": "main", "name": "我的视频桌宠" }],
  "animations": {
    // 待机循环动画（字符串或字符串数组）；若磁盘上找不到匹配文件，自动回退到首个可用视频
    "idle": ["idle_01", "idle_02"],
    // 单击桌宠时触发的一次性动作
    "clicks": ["wave", "happy"],
    // 拖拽桌宠时播放的动作
    "drag": ["dangle"],
    // 可选的待机加权随机动作分类（受设置项 dshRandomAnimations 控制）
    "categories": [
      {
        "id": "摸鱼",
        "weight": 10,
        "actions": ["yawn", "stretch"],
        "noMirror": true,
      },
    ],
    "events": {
      // 固定 6 槽位索引数组，对应 Antigravity 的 6 种非待机状态（每槽支持字符串或字符串数组）
      "workStatus": [
        ["thinking_01"], // [0] thinking（思考中）
        ["typing_01", "code_02"], // [1] working（执行工具）
        ["reading_01"], // [2] review（查阅文件）
        ["waiting_01"], // [3] waiting（等待回复/审批）
        ["celebrate_01"], // [4] done（完成，播完一次回待机）
        ["panic_01"], // [5] error（出错，播完一次回待机）
      ],
    },
  },
  "animationWeights": {
    // 待机轮播与 categories 随机动作之间的基础权重（默认 20）
    "idle": 20,
  },
}
```

### 3.3 `workStatus` 槽位映射与跨平台编解码优先策略

| `workStatus` 索引 | Agy Pet 状态 | 播放策略                                |
| :---------------: | :----------- | :-------------------------------------- |
|       `[0]`       | `thinking`   | 思考期间循环 / 轮播                     |
|       `[1]`       | `working`    | 执行工具期间循环 / 轮播                 |
|       `[2]`       | `review`     | 读文件 / 搜索期间循环 / 轮播            |
|       `[3]`       | `waiting`    | 等待用户操作期间循环 / 轮播             |
|       `[4]`       | `done`       | 任务完成时单次播放，随后平滑回到 `idle` |
|       `[5]`       | `error`      | 出错时单次播放，随后平滑回到 `idle`     |

- 任意未配置或找不到对应视频文件的槽位，都会自动回退到 `animations.idle`。
- **平台格式优先级**：**Windows / Linux** 优先请求 `.webm`（找不到时回退 `.mov`）；**macOS** 优先请求 `.mov`（找不到时回退 `.webm`）。

---

## 4. 本地导入方式与安全限制

可以通过 **Pet Manager** 拖拽 / 原生文件选择器，或调用 MCP 工具 `import_pet` 导入本地宠物。导入内容会被复制到 `${PLUGIN_DATA}/pets/<unique-slug>/` 并标记为 `managed`（支持在管理页随时删除）。

| 输入类型                  | 处理逻辑                                                                                                                       |
| :------------------------ | :----------------------------------------------------------------------------------------------------------------------------- |
| **文件夹**                | 先校验内部是否包含合法的 Codex Pets 或 `dsh-pet`（形态 A/B/C）结构，通过后整体复制到 `${PLUGIN_DATA}/pets/<slug>/`。           |
| **`.zip` 压缩包**         | 解压至 `${PLUGIN_DATA}/pets/<slug>/`（若所有文件共享同一个顶层目录会自动剥离一层），再执行结构校验；校验失败会自动回滚清理。   |
| **单张 `.webp` / `.png`** | 读取二进制宽高，自动推断 Codex `v1` 或 `v2`，自动生成 `pet.json` 并保存 `spritesheet.<ext>` 至 `${PLUGIN_DATA}/pets/<slug>/`。 |

### ZIP 解压安全护栏

- **最大文件数**：单个压缩包不超过 `1,000` 个文件条目。
- **最大解压体积**：解压后总大小不超过 `150 MiB`。
- **防 Zip-Slip 越界写入**：自动拦截以 `/` 开头、含 `..` 路径穿越段、含 Windows 盘符前缀（如 `C:`）或最终路径落出目标目录的条目，并立即中止与清理临时目录。

---

## 5. 在线社区画廊数据源

Pet Manager 的**社区画廊**标签页（以及 `search_gallery_pets` / `install_gallery_pet` MCP 工具）支持浏览并一键安装社区 Codex Pets 到 `${PLUGIN_DATA}/pets/`：

| 数据源 ID             | 名称                               | 接口来源                                                                                                                                      |
| :-------------------- | :--------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| `codexpet` _（默认）_ | `codexpet.top (awesome-codex-pet)` | 索引：`https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json`（自动回退 GitHub raw）；统计：`https://codexpet.top/stats.json` |
| `codex-pets`          | `codex-pets.net`                   | API：`https://codex-pets.net/api/pets`                                                                                                        |

- **默认排序**：按**最新（`newest`）**排序，亦支持按**热门（`popular`）**与**名称（`name`）**排序。
- **自定义索引地址**：可在 `${PLUGIN_DATA}/config.json` 中通过 `galleryIndexUrl` 覆盖。
- **代理兼容**：内置零依赖代理支持，自动读取 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`（支持 HTTP、HTTPS、SOCKS5/5h），并在未配置环境变量时回退读取系统代理（Windows WinINet / macOS `scutil`）。
- **离线 / 隐私开关**：在**设置 → 高级**中关闭「启用在线社区画廊」（`galleryEnabled: false`）即可彻底禁用画廊联网请求。
