# PHP集成开发环境

基于 Electron 的 Windows 本地 PHP 开发环境，把 Nginx / MySQL / PHP / Redis 打包进一个便携 EXE，首次运行通过向导选择数据目录，之后打开软件自动拉起全部服务。

## 功能特性

- **单文件分发**：`dist/PHP集成开发环境.exe`，内置运行时约 494 MB，首次解压一次，后续复用缓存秒开。
- **首启向导**：选择数据目录，自动生成 `nginx.conf`、`redis.conf`、`my.ini` 与 PHP ini。
- **服务管理**：总览页卡片开关控制 PHP-CGI / Nginx / MySQL / Redis 启停（含"启动中 / 停止中"状态）；打开软件自动启动所有服务，关闭软件前自动停止所有服务。自动启动期间显示全屏遮罩，逐个展示各服务的"等待中 / 启动中 / 已启动 / 已在运行 / 启动失败"状态并禁止操作，全部就绪后才隐藏；关闭软件时同样显示停服进度遮罩，等全部服务停止后才退出。Redis 启动前会探测端口：若默认 6379 被占用或被 Windows 保留（Hyper-V/WSL2 会保留一段动态端口，导致 `bind: Permission denied`），会自动切换到可用端口（如 16379）并同步更新 `redis.conf` 与客户端连接配置，界面会提示实际端口。在卡片上点击启动 / 停止时，卡片会先显示「启动中… / 停止中…」并禁止重复点击，主进程探测确认服务真实运行 / 退出后才刷新状态并提示「已启动 / 已停止」。
- **网站管理**：新增 / 编辑站点并自动生成 Nginx vhost，支持 PHP 通用、静态站、SPA、Laravel、ThinkPHP、WordPress、反向代理；「hosts 文件管理」可直接查看和编辑系统 hosts（无权限时保存会请求管理员授权），新建站点勾选「写入 hosts」会自动把域名指向 `127.0.0.1`；操作列可一键「在浏览器中打开」站点，点击根目录可在资源管理器中打开；初始化数据目录后自动创建 `localhost:80` 的 PHP 探针站点。新增 / 编辑 / 保存配置 / 启用停用 / 删除站点后会自动重载 Nginx 使配置立即生效（Nginx 未运行时跳过，下次启动生效；配置有误时站点照常保存并提示重载失败）。
- **MySQL 管理**：数据库与数据表树状浏览、可视化建表、SQL 执行；树节点支持右键菜单——数据库可导入数据、导出数据、一键备份（写入工作目录 `mysql/backups`）及删除，数据表可查看数据、重命名、复制表结构、复制表结构和数据、清空表及删除表；查询结果支持分页（默认 20 条/页，可切换 20/50/100/200）、点击字段表头重新执行 SQL 在数据库端排序（升/降切换）、结果行编辑与删除，编辑/删除后保持当前排序与页码刷新。
- **PHP 管理**：内置 8.3 / 8.4 / 8.5 三版本切换（切换后自动重启 PHP-CGI）、PHP 官方下载入口、选择 Zip 压缩包一键导入新版本、CLI 终端、常用扩展一键启停、php.ini 编辑。
- **Redis 管理**：键扫描、查看、统计、增删改。
- **界面**：无边框窗口、明暗主题、圆形细滚动条。右上角「后台运行」按钮可把窗口隐藏到系统托盘（服务继续运行），单击托盘图标或菜单「显示主界面」即可恢复，菜单「退出」会先停止所有服务再退出。
- **单实例**：同一用户同时只允许运行一个实例。再次双击 EXE（或在开发模式再次 `npm start`）不会重复启动 runtime / 服务，而是把已有实例的主窗口恢复显示并切到前台；若已有实例还在启动阶段，会等主窗口就绪后再显示。

## 环境要求

| 项目 | 版本 |
| --- | --- |
| 操作系统 | Windows x64（运行时为 Windows 二进制） |
| Node.js | 22.x（实测 22.23.4） |
| npm | 10.x |
| Electron | 45.6.1（`devDependencies`） |
| electron-builder | 26.18.0（`devDependencies`） |

## 快速开始

### 1. 克隆与安装依赖

```bash
git clone https://github.com/zhaishuaigan/php-dev-env.git
cd php-dev-env
npm install
```

国内网络可为 Electron 与 builder 指定镜像：

```bash
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
npm install
```

### 2. 准备内置运行时（关键）

仓库**不包含** `runtime/`（约 494 MB，已加入 `.gitignore`），需要从官方渠道自行下载并按下表放置。目录缺失时软件能启动，但服务会因"未找到内置 xxx"而无法运行。

必需文件清单：

| 路径 | 说明 |
| --- | --- |
| `runtime/nginx/nginx.exe` | Nginx 主程序 |
| `runtime/nginx/conf/mime.types` | Nginx MIME 配置，生成配置时会引用 |
| `runtime/mysql/bin/mysqld.exe` | MySQL 服务端 |
| `runtime/mysql/bin/mysql.exe` | MySQL 客户端 |
| `runtime/mysql/bin/mysqldump.exe` | 导出工具 |
| `runtime/mysql/bin/mysqladmin.exe` | 关闭服务用 |
| `runtime/mysql/bin/MSVCP140.dll`、`VCRUNTIME140.dll`、`VCRUNTIME140_1.dll` | MySQL 依赖的 VC++ 2015-2022 运行库（x64），须与 mysqld.exe 同目录 |
| `runtime/php/8.3/php.exe` | PHP 8.3 CLI |
| `runtime/php/8.3/php-cgi.exe` | PHP 8.3 FastCGI，站点解析 PHP 用 |
| `runtime/php/8.3/php.ini-development` | 生成用户 ini 的模板，生成的 `php.ini` 也放在本目录 |
| `runtime/php/8.3/ext/php_redis.dll` | Redis 扩展（8.3 NTS VS16 x64） |
| `runtime/php/8.3/MSVCP140.dll`、`VCRUNTIME140.dll`、`VCRUNTIME140_1.dll` | PHP 8.3 依赖的 VC++ 运行库，须与 php.exe 同目录 |
| `runtime/php/8.4/php.exe` | PHP 8.4 CLI |
| `runtime/php/8.4/php-cgi.exe` | PHP 8.4 FastCGI，站点解析 PHP 用 |
| `runtime/php/8.4/php.ini-development` | 生成用户 ini 的模板，生成的 `php.ini` 也放在本目录 |
| `runtime/php/8.4/ext/php_redis.dll` | Redis 扩展（8.4 NTS VS17 x64） |
| `runtime/php/8.4/MSVCP140.dll`、`VCRUNTIME140.dll`、`VCRUNTIME140_1.dll` | PHP 8.4 依赖的 VC++ 运行库，须与 php.exe 同目录 |
| `runtime/php/8.5/php.exe` | PHP 8.5 CLI |
| `runtime/php/8.5/php-cgi.exe` | PHP 8.5 FastCGI，站点解析 PHP 用 |
| `runtime/php/8.5/php.ini-development` | 生成用户 ini 的模板，生成的 `php.ini` 也放在本目录 |
| `runtime/php/8.5/ext/php_redis.dll` | Redis 扩展（8.5 NTS VS17 x64） |
| `runtime/php/8.5/MSVCP140.dll`、`VCRUNTIME140.dll`、`VCRUNTIME140_1.dll` | PHP 8.5 依赖的 VC++ 运行库，须与 php.exe 同目录 |
| `runtime/vc-runtime/MSVCP140.dll`、`VCRUNTIME140.dll`、`VCRUNTIME140_1.dll` | VC++ 运行库母版；手动添加/导入的 PHP 版本由程序自动从此处补齐 |
| `runtime/redis/redis-server.exe` | Redis 服务端 |
| `runtime/redis/redis-cli.exe` | Redis 客户端，同时用于服务探测与关闭 |
| `runtime/redis/msys-*.dll` | Redis Windows 版依赖，须与 exe 同目录 |

> **关于 VC++ 运行库**：mysqld.exe 与 php.exe / php-cgi.exe 均依赖 VC++ 2015-2022 Redistributable（x64）。若目标机器未安装该运行库，缺少 dll 时启动会直接以退出码 `3221225781`（`0xC0000135`，STATUS_DLL_NOT_FOUND）失败。本项目已把这三个 dll 内置到各可执行文件同目录，因此**无需在目标机器额外安装运行库**。若自行更换 MySQL/PHP 版本，请把对应 dll 一并放到新 exe 同目录；手动添加或 Zip 导入的 PHP 版本，程序会在添加/启动时自动从 `runtime/vc-runtime/` 补齐缺失的 dll。这三个 dll 位于开发机 `C:\Windows\System32\`（x64）。

下载渠道（本项目对应版本）：

| 组件 | 版本 | 获取地址 |
| --- | --- | --- |
| Nginx | 1.30.8 | https://nginx.org/en/download.html → nginx/Windows 标签 |
| MySQL | 8.4.13 | https://dev.mysql.com/downloads/mysql/ → MySQL Community Server，ZIP Archive |
| PHP | 8.3.37 / 8.4.28 / 8.5.13 | https://windows.php.net/download/ → **NTS x64** 压缩包，保留 `php.ini-development` |
| PHP Redis 扩展 | 6.3.0 | https://windows.php.net/downloads/pecl/releases/redis/6.3.0/ → 8.3 取 `8.3-nts-vs16-x64`、8.4/8.5 取 `8.x-nts-vs17-x64`，解压其中 `php_redis.dll` 到对应版本的 `ext/` |
| Redis | 8.12.1 | https://github.com/redis-windows/redis-windows/releases/tag/8.12.1 → 含 MSYS DLL 的压缩包 |

放置后的目录结构：

```text
runtime/
├── nginx/          # nginx.exe、conf/mime.types 等
├── mysql/          # bin/ 下为 mysql、mysqld、mysqldump、mysqladmin
├── php/
│   ├── 8.3/        # php.exe、php-cgi.exe、php.ini-development、生成的 php.ini、ext/（含 php_redis.dll）
│   ├── 8.4/        # 同上，ext/ 内放入匹配 8.4 的 php_redis.dll
│   └── 8.5/        # 同上，ext/ 内放入匹配 8.5 的 php_redis.dll
└── redis/          # redis-server.exe、redis-cli.exe、msys-*.dll
```

> 更换版本时需同步修改 `main/config.js` 的 `runtimeInfo()`：Nginx/MySQL/Redis 的 `version` 字符串、PHP 的 `id`/`name`。PHP 目录名由 `id` 去掉 `php-` 前缀推导（如 `php-8.4` → `runtime/php/8.4`），生成的用户 `php.ini` 直接放在该版本目录。

### 3. 校验并启动

```bash
npm run check     # 语法检查
npm start         # 启动应用
npm run dev       # 启动并打开 DevTools
```

首次运行会显示初始化向导，选择数据目录（默认 `<程序目录>/data`）后会先进入**启动页面**，在启动页面里完成全部初始化后才进入主界面。确认目录后，程序会把随 EXE 分发的内置环境（Nginx / MySQL / PHP / Redis，约 500 MB）**完整解压到所选目录的 `runtime/` 子目录**，此后所有服务都从这里的可执行文件启动，工作目录即一套完整、可整体拷贝迁移的开发环境。解压进度、默认站点创建和四个服务的启动状态都在启动页面实时显示，全部就绪后才显示主界面（不再在主界面上叠加"启动中"遮罩）。复制先写暂存目录、成功后原子替换，失败自动回滚，重复选择已安装目录会校验清单签名直接复用。首次解压需几十秒，之后秒进。随后会自动创建 `localhost:80` 的 PHP 探针站点，并启动 PHP-CGI / Nginx / MySQL / Redis 四个服务。浏览器访问 `http://localhost/` 可查看探针，`http://localhost/?info=1` 查看完整 `phpinfo()`。MySQL 首次启动需初始化数据目录，可能耗时几十秒。

**重新设置工作目录**：进入主界面后，点击左下角「工作目录」下方的「重新设置」，选择新的目录确认后同样会先进入启动页面。启动页面里会先停止旧目录的全部服务，再把内置环境解压到新目录的 `runtime/`，然后初始化配置、站点与默认探针，并重新启动服务；全部完成后才回到主界面。旧目录的数据不会被删除，可随时切回。旧目录服务较多或首次解压时可能需要几十秒。

> 内置运行时随 EXE 分发，工作目录里的 `runtime/` 是它的副本。更新 EXE 后若内置环境版本变化，清单签名会失效并在下次启动时自动重新复制，配置中的可执行文件路径与 `php.ini`、`fastcgi_params`、站点 vhost 里的绝对路径也会同步重写。用户导入的额外 PHP 版本放在同一个工作目录的 `runtime/php/` 下，与内置版本并列；替换 `runtime/` 时会先挪出再放回，不会丢失。

## 打包单文件

```bash
npm run build:win
```

产物为 `dist/PHP集成开发环境.exe`（约 175 MB）。

构建脚本说明：

- `prebuild:win` → `build/clean-before-build.js` → `build/patch-portable.js`：**打包前先清理可再生缓存**（见下），再临时替换 electron-builder 的 portable NSIS 模板。
- `build:win`：electron-builder 打包，`extraResources` 会把整个 `runtime/` 打进 EXE；图标取 `build/icon.ico`，首次解压引导图取 `build/splash.bmp`，动画帧取 `build/splash-frames/`（启动动画见下）。
- `postbuild:win` → `build/patch-portable.js restore`：恢复 node_modules 中的原始模板。

默认 portable 模板每次启动都会删除缓存并重新解压 494 MB 运行时。本项目改用 `build/portable-cache.nsi` 实现真正的缓存复用：

- 缓存目录：`%LOCALAPPDATA%\PHPIDE-1.1.0\<版本哈希>`（不在 `%TEMP%`，避免被系统清理）。**按版本分子目录**：源码改动导致哈希变化时，新版本解压到新目录，不覆盖旧实例正在占用的文件，避免自解压时报「应用无法关闭」；启动时自动清理不再使用的旧版本目录（被占用的留到下次）。
- 缓存标记：版本子目录下的 `app-ready.flag`；目录名本身就是源码 + 运行时内容哈希，任何改动都会使旧缓存失效并触发新版本解压。
- 需要强制重新解压时，删除 `%LOCALAPPDATA%\PHPIDE-1.1.0` 目录即可。

**打包前缓存清理**：每次 `npm run build:win` 会先执行 `build/clean-before-build.js`，避免反复调试时缓存叠加占满磁盘：

- 删除 `dist/win-unpacked`、`dist/win-unpacked.tmp` 及历史 `*-old-*` 目录（每次打包必然重建，约 850 MB）。
- 删除便携版运行缓存中的旧版本目录，只按修改时间保留最新一个（下次启动无需重新解压）。
- 删除本项目调试脚本在 `%TEMP%` 下留下的 `php86-ini-test*`、`phpini-repair-*`、`phpide-*` 等临时目录。
- **不会删除**：工作目录数据（`dist/data`）、用户导入的 PHP 版本（当前在工作目录 `runtime/php/`，旧版遗留的 `%TEMP%\php-ide-versions`、`%APPDATA%\PHP集成开发环境\php-versions` 也不会清理）、Electron / npm 下载缓存（删掉后需重新下载，网络不稳会导致打包失败）。
- 目录被占用时只警告、不中断构建。也可单独执行 `npm run clean:cache` 手动清理，或加 `--dry-run` 预览清理范围。

启动画面分两层，各自负责 Electron 启动前后的一段：

1. **NSIS 解压动画**（Electron 尚未运行时）：首次解压缓存前，用 `BgImage` 插件循环切换 16 张 BMP 帧（进度条高亮左右移动），播放约 2 轮后停在首帧继续解压；缓存命中时跳过动画，不影响二次启动速度。帧文件由 `build/make-splash.py` 生成到 `build/splash-frames/`，`build/splash.bmp` 是 electron-builder 要求的静态入口/回退，`build/splash.gif` 仅作动画预览（人眼查看效果用，NSIS 运行时不播放它）。重绘图标后运行 `python build/make-splash.py` 即可同步刷新全部资源。
   > 历史说明：早期尝试用 AnimGif 插件直接播放 GIF，但该 2010 年的插件与 electron-builder 自带的 Unicode NSIS 3.0.4.1 不兼容，实测无法播放（只显示静态 BMP）。因此改为 BgImage 原生支持的逐帧 BMP 切换方案，已验证动画正常。`build/splash.gif` 保留供预览，插件 DLL 目录已不再使用。
2. **Electron 启动窗口**（应用起来后）：主进程在 `app.whenReady()` 先创建无边框启动窗口（`renderer/splash.html`），把内置环境复制进度、逐服务启动状态实时推给它，显示旋转指示器、平滑进度条和四服务状态列表；全部就绪后关闭窗口并显示主界面。首次选择工作目录、重新设置工作目录也都复用这个启动窗口：确认目录后先显示启动页，在页内完成解压、配置与四个服务的启动，完成后才进入主界面。启动 / 初始化阶段完成的自动启动结果通过 `app:getBootstrap` 或 `app:setup` / `app:switchRootDir` 的返回值交给渲染进程直接渲染，避免重复显示启动遮罩。

首次启动走完整流程；后续启动因缓存复用会很快，启动窗口至少停留约 700ms 避免闪烁。

## 项目结构

```text
.
├── main.js                  # 主进程入口、窗口管理、全部 IPC 处理器
├── preload.js               # contextBridge 暴露 stackdesk.call / onWindowMaximized
├── main/
│   ├── config.js            # 默认配置、配置读写、数据目录初始化、内置运行时探测
│   └── services.js          # 服务启停/探测、站点、MySQL、PHP、Redis 全部后端逻辑
├── renderer/
│   ├── index.html           # 界面结构（首启向导 + 五个视图）
│   ├── app.js               # 渲染层状态、事件绑定、loadView 数据加载
│   ├── styles.css           # 明暗主题与滚动条样式
│   ├── splash.html          # Electron 启动窗口（动画 + 进度条 + 服务状态）
│   ├── splash-renderer.js   # 启动窗口渲染逻辑（接收 splash:progress）
│   └── splash-preload.js    # 启动窗口 contextBridge（暴露 onProgress）
├── build/
│   ├── icon.ico / icon.png  # 应用图标
│   ├── splash.bmp           # NSIS 静态引导图（electron-builder 要求，兼作回退）
│   ├── splash.gif           # 动画预览图（NSIS 运行时不播放）
│   ├── splash-frames/       # f00~f15.bmp：NSIS 逐帧切换播放的动画帧
│   ├── make-splash.py       # 生成 BMP / GIF / 动画帧（依赖 Pillow）
│   ├── portable-cache.nsi   # 自定义便携版缓存模板（复用缓存 + 逐帧引导动画）
│   ├── patch-portable.js    # 构建前替换 / 构建后恢复模板
│   └── install-git-hooks.sh # 安装自动推送钩子
├── runtime/                 # 内置运行时（不入库，需自行准备）
├── package.json
└── README.md
```

## 架构与扩展指引

### 进程与通信

渲染层不接触 Node API，统一通过 `window.stackdesk.call(channel, payload)` 调用主进程 IPC；返回值为 `{ ok, data }` 或 `{ ok: false, error }`。新增功能的标准流程：

1. 在 `main.js` 增加 `ipcMain.handle('xxx:action', async (event, payload) => ...)`。
2. 在 `renderer/app.js` 用 `await call('xxx:action', payload)` 调用并处理错误。
3. 需要新配置项时，在 `main/config.js` 的 `defaultConfig()` 中补默认值；`mergeDefaults()` 会把它合并进旧配置，无需改版本号。

主要 IPC 分组：`app:*`（窗口、向导、配置、路径）、`service:*`（服务）、`site:*` / `nginx:*`、`mysql:*`、`php:*`（含 `php:downloadUrl`、`php:selectArchive`、`php:importArchive` 与 `php:importProgress` 进度事件）、`redis:*`。

### 服务启动流程

`main/services.js` 的 `autoStartAll(rootDir)` 在进程内只执行一次：

1. 读取 `autoStartServices` 配置（默认 `true`）。
2. 依次探测 `php → nginx → mysql → redis`（PHP 指 FastCGI 9000），已运行的跳过。
3. `startService()` 以隐藏窗口方式后台启动，写入 `logs/<name>.pid`。
4. 启动后 500 ms 校验进程存活，防止端口占用时误报成功。

主进程在 `app.whenReady()` 且已有配置时立即触发；渲染层在 `enterApp()` 末尾也会调用并提示结果，两条路径共用同一个 Promise，不会重复启动。

自动启动期间 `getAutoStartStatus()` 暴露每个服务的 `pending / starting / already / started / failed` 状态，渲染层通过 `service:autoStartStatus` 轮询，总览卡片会显示"启动中"并临时禁用开关；手动启停同样显示"启动中 / 停止中"。

### 退出时先停服务再关窗口

所有关闭入口（界面右上角关闭按钮、`before-quit`、系统关闭）都汇聚到 `closeApplication()`：**先逐个停止服务，等全部停止后才关闭窗口退出**，不会再出现"窗口先消失、服务还在后台跑"的情况。关闭期间界面显示停服进度遮罩，逐项列出 `Redis → MySQL → Nginx → PHP-CGI` 的"停止中 / 已停止 / 未运行 / 停止失败"状态，停完显示"正在退出…"后窗口才关闭。

`stopAllServices(rootDir, onProgress)` 按与启动相反的顺序停止，每个服务停止后再次探测确认进程退出（避免残留占用端口），并通过 `onProgress` 把进度推给界面；尚未完成自动启动时会先等待其结束再停止。每个停止命令本身带独立超时，因此不会无限卡住，但不再设"超时强制关窗"——窗口一定等所有服务处理完毕才退出。

### 默认探针站点

**探针页面模板**：`main/templates/php-probe.php`（独立的 PHP 文件，可直接用编辑器修改样式、信息项、扩展列表、`?info=1` 的 phpinfo 区块等）。`main/services.js` 的 `phpProbePage()` 只负责读取该文件，打包时随 asar 一起分发。改完模板后需要重新构建 EXE；对**已初始化**的工作目录不会自动覆盖现有 `index.php`（幂等保护），想让改动生效可直接改 `<数据目录>/www/localhost/index.php`，或删除 `<数据目录>/config/default-site.json` 后重启程序重新生成（会重建默认站点）。

`ensureDefaultSite(rootDir)` 在数据目录初始化完成后调用，也会在已有配置启动时补做一次（幂等）：

- 首次创建 `<数据目录>/www/localhost/index.php`（内容即上述模板），并注册 `localhost:80` 的 PHP 通用站点，vhost 走 `127.0.0.1:9000`。
- 标记文件 `<数据目录>/config/default-site.json` 记录已初始化；用户后续删除站点不会在下次启动又自动重建。
- 若数据目录里已有 `localhost:80` 站点，则不覆盖用户配置，只写入标记文件。

### PHP 版本切换与自动重启

`php:setVersion` 在写入 `activeVersionId` 和 CLI 启动器后，会调用 `restartPhpServiceIfRunning(rootDir)`：

- PHP-CGI 正在运行时先 `stopService('php')` 再 `startService('php')`，等待 400 ms 后再次探测 PID，确认新进程存活；由于 `startService()` 按最新的 `activeVersionId` 选择 `php-cgi.exe`，站点会立刻改用新版本。
- PHP-CGI 未运行时保持用户当前状态，不主动拉起；界面提示"未运行，无需重启"。
- 删除当前激活版本会自动切换到列表中的第一个版本，同样会重启。重启失败会返回 `restartError` 并在界面以错误 toast 提示，但版本切换本身不会回滚。
- 扩展启停复用同一个重启助手，避免两处逻辑不一致。

### PHP 扩展管理

PHP 管理页的"常用扩展"通过 `php:listExtensions` / `php:setExtension` 操作当前激活版本的 `php.ini`：

- 启用写入 `extension=xxx`，禁用改为 `;extension=xxx`；OPcache 使用 `zend_extension=opcache`。重复配置只会保留第一条生效。
- 只要当前版本的 `ext/` 目录中存在对应 DLL，开关就可点击（内置与导入版本一致）；Redis 扩展已内置（6.3.0，8.3/8.4/8.5 各一份）并在初始化时默认启用，若未放置 DLL 则显示"内置未提供"。
- 修改后如果 PHP-CGI 正在运行，会自动重启使配置立即生效；同时刷新下方 php.ini 编辑器内容。

### PHP 官方下载与压缩包导入

PHP 管理页顶部提供「官方下载」按钮（提示文字中的链接同样可点），通过 `app:openUrl` 在默认浏览器打开 `https://windows.php.net/download/`。建议选择 **Windows NTS x64 Zip** 包，解压结构与官方一致即可。

点击「导入压缩包」并在文件对话框选中 `.zip` 后，会立即弹出**导入进度窗口**：显示压缩包文件名、总进度百分比，以及「校验压缩包 → 解压文件 → 识别 PHP 版本 → 安装并生成配置 → 完成」五个阶段的实时状态。后端通过 `php:importProgress` 推送 `{ phase, message, percent }` 结构化进度，导入期间遮罩禁止误操作；成功后短暂停留后自动关闭，失败时窗口内显示具体原因并可手动关闭。

`php:importArchive` 随后会：

1. 校验 ZIP 文件头，优先用系统 PowerShell `Expand-Archive` 解压，失败时回退到 `tar.exe`；
2. 在解压结果中查找同时含 `php.exe` 与 `php-cgi.exe` 的最浅目录，执行 `php -v` 解析真实版本号；
3. 将目录移动到用户所选工作目录的 `runtime/php/php-<版本>-<随机码>/`，与内置 8.3 / 8.4 / 8.5 并列；运行时整体更新时会自动保留这些导入版本；
4. 用压缩包自带的 `php.ini-development` 生成独立 ini（写入该版本目录的 `php.ini`），修正 `extension_dir`、`date.timezone`、`session.save_path`、`upload_tmp_dir`，并按 `ext/` 中实际存在的 DLL 启用常用扩展（mysqli、pdo_mysql、mbstring、curl、openssl、intl、gd）；旧版导入留下的 ini 会在启动或切换版本时自动修复；
5. 以 `source: "imported"` 注册到 `<数据目录>/config/app.json` 的 `php.versions`，界面版本列表立即刷新；**不会自动切换当前激活版本**，避免打断正在运行的站点。

同名/同压缩包重复导入会给出明确提示，需先删除旧版本。旧版放在 `%APPDATA%/PHP集成开发环境/php-versions/` 或 `%TEMP%/php-ide-versions/` 的导入版本会在启动时自动迁移到工作目录 `runtime/php/`，并同步修正配置与 `extension_dir`。导入版本与内置版本一样支持「测试 / 切换 / 删除」，CLI 启动器和 PHP-CGI 会自动指向新路径；CLI 启动器会带 `-c <iniPath>`，所以 `php -m` 与探针看到的是同一套扩展。若官方包未附带 Redis DLL，扩展面板中 Redis 会显示"内置未提供"，需要手动放入与 PHP 版本/编译器匹配的 `php_redis.dll`（例如 8.6 VS18 需要专门编译的 8.6-nts-vs18 版本）。

### 增加一种内置服务

需要同步改动 `main/services.js` 中以下几处：`AUTO_START_ORDER` 与 `AUTO_START_LABELS`、`startService()`、`stopService()`、`probeService()`、`serviceStatuses()`；再在 `main/config.js` 的 `runtimeInfo()` 中登记可执行文件路径。PID 文件统一放在数据目录的 `logs/<name>.pid`。

## 配置参考

数据目录由向导写入 `%APPDATA%/PHP集成开发环境/setup.json`，业务配置在 `<数据目录>/config/app.json`：

```json
{
  "version": 2,
  "theme": "dark",
  "autoStartServices": true,
  "nginx": { "executable": "...", "vhostDir": "..." },
  "mysql": { "host": "127.0.0.1", "port": 3306, "user": "root", "password": "" },
  "php": { "activeVersionId": "php-8.5", "versions": [] },
  "redis": { "host": "127.0.0.1", "port": 6379, "password": "", "database": 0 }
}
```

常用可调项：

| 字段 | 作用 |
| --- | --- |
| `autoStartServices` | 设为 `false` 可关闭"打开软件自动启动服务" |
| `theme` | `dark` / `light` |
| `mysql.port` / `redis.port` | 客户端连接端口，改端口时也需改对应 conf |
| `php.activeVersionId` | 当前 PHP 版本 |

数据目录会自动生成以下子目录：`config/`、`sites/`、`www/`、`nginx/vhost`、`nginx/logs`、`nginx/temp/*`、`mysql/data`、`mysql/exports`、`mysql/imports`、`php/bin`、`php/temp`、`redis/data`、`logs/`。

## Git 约定

远端为 `https://github.com/zhaishuaigan/php-dev-env.git`（`main` 分支）。每次修改源码后提交即可，`.git/hooks/post-commit` 会自动推送；新克隆的机器执行一次：

```bash
sh build/install-git-hooks.sh
```

## 常见问题

**启动服务报"未找到内置 xxx"**：`runtime/` 目录不完整或路径不符合上表，对照必需文件清单检查。

**MySQL 首次启动很慢**：只有数据目录尚未初始化时才会执行 `mysqld --initialize-insecure` 并在卡片上提示"首次启动…可能需要几十秒"；后续启停不再出现该提示。日志在 `<数据目录>/logs/mysql-error.log`。

**端口被占用**：默认使用 80（站点 vhost）、3306、6379，另 PHP-CGI FastCGI 固定走 127.0.0.1:9000。自动启动会检测进程是否存活，启动后立即退出会在总览提示失败；探针页面 502 通常是 PHP-CGI 未运行。

**改了代码但 EXE 没变化**：需要重新执行 `npm run build:win`。便携版缓存按内容哈希失效，重新构建后首次启动会重新解压一次。

**导入的 PHP 存在哪里**：`<工作目录>/runtime/php/php-<版本>-<随机码>/`，与内置 8.3 / 8.4 / 8.5 同级；配置文件在 `<工作目录>/config/app.json` 的 `php.versions`（`source: "imported"`）。删除版本只会移除配置，不会删除该目录，可手动清理。

**想恢复首启向导**：删除 `%APPDATA%/PHP集成开发环境/setup.json`（不会删除数据目录）。如果只是换一个工作目录，无需删除该文件，用左下角「重新设置」即可。

## 许可证

包配置中声明为 MIT。
