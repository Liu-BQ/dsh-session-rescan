# dsh-session-rescan

**English**: a host-only plugin for DeepSeek Harness (dsh). Sessions written by *other* dsh processes
(headless runs, another terminal) show up in the running web/desktop UI within seconds — under the
workspace of their directory — and open live while the other process is still writing, instead of
waiting for a restart and freezing on a "stopped" view. Zero dependencies, no build step. Install with
`dsh plugin --profile <web|desktop> add github:Liu-BQ/dsh-session-rescan`, then restart that profile.
[安装](#安装) has the details; the rest of this document is in Chinese.

让**其他 dsh 进程**（headless 运行、另一个终端）写出的会话，在正在运行的
dsh web / 桌面端里**几秒内出现并跟着走**：带标题、排在所属工作区分组下、运行期间显示“进行中”，
在它还在跑的时候点开，对话内容随外部进程逐步长出来，不用重启，也不会显示“已停止”。

## 背景

headless 是独立进程，直接把会话写进共享的会话存储。正在运行的 UI 宿主只认自己进程的
`session/created` 事件，投影缓存（标题等）也只在启动时载入一次，宿主从不把外部会话记到工作区
名下。所以外部会话要重启才看得见，看见时是“未命名”，还躺在“未分组”里。

在它还在跑的时候点开更糟。官方的冷读会把没写完的最后一轮在内存里补成“被中断”（界面显示
任务已停止），后台激活又拿不到跨进程写锁（`session/writer-held`），之后也没有任何增量帧，
于是对话永远停在那个快照上。

本插件不改动 dsh 运行时，只做补报与代读：

1. 轮询官方的 `ctx.sessionPersistence.list()`（官方列表接口，内部即 mtime 增量扫盘）；
2. 与活跃会话注册表 `ctx.sessions` 对比，跳过本进程自己挂载的会话，跳过没有 cwd 的会话
   （官方列表也不列它们）；
3. 新会话 → 只读打开会话日志（`sessionQuery.observeSession`，只取真正落盘的事件），用官方投影
   单元算出标题和列表元数据，再发官方远程事件 `api-session/added`。客户端 `handleSessionAdded`
   原生处理；
4. 归组 → 官方 `WorkspaceRegistry.resolveByPath(cwd)` + `attachSession(id)`，工作区订阅流会把新分组
   推给客户端。**启动前就存在的未分组会话也会在首轮扫描时归组**；子代理子会话不归组（它挂在父
   会话行下面，官方也从不记它）；
5. **看写锁**（Windows）。官方的跨进程写锁是一个内核命名信号量，持有者的进程活着它就在。插件
   只“看”这个对象在不在（打开再关闭一个句柄，不占计数，不影响任何人抢锁），以此判断另一个进程
   是否还在写这条会话：
   - 在写 → 行首显示进行中（`api-session/status`），并且这条会话的对话由插件代读；
   - 进程退出（正常跑完或被杀）→ 一次扫描内就不再代读，交回官方流程。
   看不到锁的环境（非 Windows、别的持久化后端）退回按时间判断：日志停在半轮且最近在变就当作在写；
6. 代读的方式是给官方 `SessionController` 的几个内部方法包一层（自身属性，卸载时移除；条件不满足
   时原方法原样执行）：
   - `follow`：开场快照只含已落盘的事件（不补中断、不触发后台激活），之后每次日志变化把新事件
     推给客户端，直到写锁释放或本宿主接管这条会话；
   - `control`：官方帧之外，再推这条会话的投影变化（用量、标题等）；
   - `projections`：这条会话的投影基线；
   - `cancel`：外部进程的运行这里停不了，直接返回未受理（而不是报“会话不存在”）。
   跑完后插件的流收尾，客户端自动重开官方的 `follow`，官方流程照常接管这条会话；
7. 会话文件变化（headless 进行中，或 `--session` 续跑追加内容）→ `api-session/activity` 行置顶；
   标题等摘要按节流重读后再补报一次（模型生成的正式标题晚几秒才写入）；
8. 会话文件消失 → `api-session/removed`，并把它从工作区名下释放（`detachSession`）。

## 安装

在 dsh 0.3.0-rc.1 和 0.3.0-rc.2（Windows，JSONL 持久化后端）上验证。直接从 GitHub 装进要用的 profile：

```
dsh plugin --profile web add github:Liu-BQ/dsh-session-rescan
dsh plugin --profile desktop add github:Liu-BQ/dsh-session-rescan
```

装完重启对应 profile 的 dsh。零依赖、免构建（`lib/index.js` 为纯 ESM；写锁探测借用 dsh 自带的
Koffi）。

要改源码时，克隆本仓库，把克隆目录链接进 profile：

```
git clone https://github.com/Liu-BQ/dsh-session-rescan.git
dsh plugin --profile web add link:<克隆目录>
```

`link:` 安装是一个指向克隆目录的目录联接，改源码后重启 dsh 即生效。反过来，克隆目录一旦移动或
改名，已安装的 profile 就找不到插件（插件页显示“包不可用”）：把 profile `package.json` 里的
`link:` 改到新位置，再执行一次 `dsh plugin --profile <p> install`。

**重启桌面端不要在壳还活着的时候杀宿主**，否则壳会弹出“DeepSeek Harness 无法使用”（退出码
4294967295 就是 `Stop-Process` 的终止码）。关窗口只是把应用收到后台，要从托盘菜单退出再重新打开。

## 配置

在 profile 的 `cordis.patch.yml` 加：

```yaml
- id: session-rescan
  config:
    intervalSeconds: 3          # 轮询周期，最小 1
    followPollMs: 1000         # 已点开的对话多久看一次有没有新事件，最小 250
    refreshSeconds: 30         # 会话持续变化时，两次重读摘要的最短间隔，最小 2；新会话的前 4 次读取间隔 2 秒
    runningRefreshSeconds: 5   # 显示进行中时的重读间隔，最小 1（客户端拉列表会冲掉进行中状态，需定期重申）
    runningIdleMs: 180000      # 仅在看不到写锁时用到：半轮日志多久不变就不再显示进行中
    followIdleMs: 600000       # 仅在看不到写锁时用到：多久不变就不再代读
    log: false                 # true 时每轮扫描结果也打到控制台
    debugFile: C:/Users/you/dsh-session-rescan.log   # 生命周期和有变化的扫描追加到此文件，目录不存在会自动创建
```

桌面端没有控制台可看，`debugFile` 是观察它的唯一途径。日志里的 `scan:` 行只在有变化时写
（`log: true` 时每轮都写）。与代读有关的行：

- `externally written Sessions are served live: ... wrapped (write lock looked at)`：包装已装上，
  写锁可看。括号里是 `timed` 表示锁看不到，退回了按时间判断。
- `write lock of <id>: held by another process` / `free`：锁被拿走 / 释放。
- `follow <id>: serving the stored log from seq N`：有人在运行期间点开了这条对话，由插件代读。
- `follow <id>: closed at seq N`：代读结束（跑完交回官方，或进程退出）。

## 显示名称与说明

插件管理里的卡片按界面语言显示 `locale/zh.json` / `locale/en.json` 的 `meta.title` 和
`meta.description`。宿主用包解析器读 `<包名>/locale/<语言>.json`，所以 `package.json` 的 `exports`
必须导出 `./locale/*.json`（删掉它卡片就退回显示包名和 `description`）；缺某种语言时同样回退。
宿主对读过的元数据有缓存：改了这两个文件后要重启宿主，或在插件管理页做一次安装/启停操作
（都会清缓存），卡片才会更新。

## 已知边界

- 更新粒度是“事件落盘”：外部进程每完成一步（一条消息、一次工具调用）界面更新一次，不是逐字流式。
- 外部运行期间，在这条对话里发消息会得到官方的 `session/writer-held` 错误——会话确实正被另一个
  进程写。等它跑完再发即可。
- 外部进程**被杀**时界面会切回官方的“任务已停止 · DSH 进程在本轮完成前退出”，这是真实状态，
  而且现在是一次扫描内就切，不会挂十分钟“进行中”。
- 子代理产生的子会话不单独跟随（它挂在父会话行下面，官方也从不把它们记到工作区）。
- 一个在终端里开着、空闲的交互式 dsh 会话也持有写锁，所以它会被当作“在写”而代读（显示为未运行），
  这正好能在 UI 里实时看到终端里的对话。
- 写锁探测依赖 0.3.0-rc.1 / rc.2 的锁命名规则。若将来版本改了，插件会发现“锁空闲但日志在变”，自动对该
  会话停用探测、改按时间判断，并在日志里写一行。

## 排查

- 行出现了但显示“未命名”：日志里找 `cold read failed for <id>`；多半是日志写到一半时读的，
  下次重读会补上。
- 点开运行中的对话仍显示已停止：日志里找 `follow <id>: serving the stored log`。没有这一行说明
  插件没接管——看前面有没有 `wrapped` 那行，以及 `write lock of <id>` 是什么状态。
- 日志里 `workspace attach failed for <id>, retrying: EPERM ... rename ... workspace.json`：安全软件
  临时占用了刚写的文件。写入是原子的，记录不会被写坏，插件按 2、4、8…秒退避重试，上限 60 秒。
- 宿主崩溃弹窗里 `dsh desktop host exited with 4294967295`：宿主是被外部强杀的，不是插件异常。
  冒号后面是宿主 stderr 的最后几行；宿主的 stdout 被壳接到自己身上，GUI 下看不到，所以要看
  `debugFile`。

## 验证办法

不需要改任何代码，用两个终端：

1. 起 web 宿主：`dsh web --no-open --port 0`，用浏览器打开它打印的地址（带 `?token=`），停在会话列表；
2. 在另一个终端里，进入侧栏中某个工作区的目录，跑一次 headless 任务：
   `dsh --profile headless "分几步完成的一个任务"`（headless 配置档没有凭据服务，模型密钥要通过环境变量提供）；
3. 几秒内侧栏应出现这条会话：带标题、归在这个工作区分组下、显示进行中；
4. 点开它：对话随 headless 每完成一步增长，而不是停在“已停止”；
5. headless 跑完或被结束时，这一行回到普通状态，对话由官方流程接管。

## 版本

在 dsh 0.3.0-rc.1 和 0.3.0-rc.2（Windows，JSONL 持久化后端）上开发验证。插件只用公开服务与官方事件名
（`sessionPersistence`、`sessions`、`workspaceRegistry`，以及可选的 `sessionQuery`、`sessionData`、
`sessionProjections`、`sessionController`），但 dsh 处于 developer preview，升级后如侧栏不再实时更新，
先看 `debugFile`。

- 0.3.1 插件卡片的标题改为“实时显示外部会话 / Show external sessions live”。
- 0.3.0 外部进程还在写的时候：行显示进行中，对话由插件代读并实时增长，不再显示“已停止”；写锁
  探测判断进程是否存活；会话文件消失时从工作区释放。
- 0.2.0 补报带标题（只读冷读）；存量未分组会话启动时归组；归组失败重试；续跑后摘要重读。
- 0.1.6 `workspaceRegistry` 进 inject 列表（此前归组一律报 `cannot get property "workspaceRegistry"
  without inject`）；新增会话归组。
- 0.1.5 及以前只补报新会话，不归组。
