# 听课本 · 项目说明（给接手开发的 Claude / AI 看）

> 你（AI）正在接手「听课本」这个项目继续开发。动手前请把这份文件读完，第 5、6 节（开工 / 收工、交回改动）必须照做，否则主人很难把你的改动合并回去。

## 1. 这是什么

听课本是一个**纯前端 PWA**（没有构建步骤、没有 npm、没有框架），给留学生上课用：

- 导入 Moodle 课件（PDF / PPTX / DOCX），用 Claude 生成中英对照笔记（没填 Claude key、或这个月的额度用完时用 DeepSeek）
- 上课实时转写 + 中文翻译（Gemini Live）
- iPad 手写画板、重点 / 测验 / 生词本 / 思维导图、问 AI
- Cloudflare R2 云同步（Mac ⇄ iPad）
- 部署方式：GitHub Pages，直接把根目录的文件放上去就能跑

用户界面和代码注释都是**简体中文**，请保持。面向的用户不是程序员，提示文字要说人话。

当前版本：**2.11.0（构建号 01022104）**，见 `index.html` 里的 `<meta name="tkb-build">`。

## 2. 文件地图

| 文件 | 作用 |
|---|---|
| `index.html` | 入口；开屏动画；按顺序加载下面所有脚本（带 `?v=构建号`） |
| `playback.js` | 课堂回放、倍速、音频资源释放和逐句跟随 |
| `home.js` | 课程首页、日程、学习进度、本机资料搜索 |
| `campus.svg` | 首页校园插画 |
| `app.js` | 界面与流程主体（最大的文件，约 300KB）。定义 `$ $$ esc md toast modal State Settings` 等全局工具 |
| `study.js` | 学习工具：课件顺序笔记 + 手写画板、重点/测验、词汇表、思维导图、问 AI、录音总结、课件翻译 |
| `ai.js` | AI 调用：默认 Claude，额度用完自动换 DeepSeek；Gemini 管翻译和扫描件识别。**文字类功能用哪家只看 `AI.textAI()`，发请求只走 `AI.write()`**（轮到 DeepSeek 时原样走老接口；Claude 一个字没写就说没额度，同一次请求在这里改由 DeepSeek 写），别的文件不要自己判断 |
| `prompts-claude.js` | 给 Claude 用的全部提示词：每条任务用哪一档模型（四档：main Opus 写东西、plain Sonnet 照着搬、fast Haiku 上课等不起的、deep 深入回答）、想多深、写多长、缓存断点、JSON 格式定义。只拼请求体，不联网。DeepSeek 的提示词还在原处，不受它影响 |
| `claude.js` | Claude 接口：浏览器直连、流式读取、报错说人话、记账、每月上限（默认 100 美元，几号重新算可以设）、「没额度」的记号和并发占位。报错和日志里不许带出 key |
| `interpreter.js` | 可选本机普通话播报，仅在麦克风录音期间手动开启 |
| `live.js` | 课堂实时转写 + 翻译（麦克风 → 16kHz PCM → Gemini Live，9 分钟自动换连接）。顶部的 `LIVE_FLAGS` 是 2.11.0 起各项提速 / 保险的开关表，哪条出问题把 1 改成 0 就退回老做法。`onChunk` 里「计数 → 存块」永远排最前 |
| `timeline.js` | 时间轴小工具：认出文字里的录音时间（12:30）并换成可点的按钮、按时间找句子 / 章节 |
| `brief.js` | 课后速览：下课后把转写整理成总结、分段、重点、老师交代的事、术语（存在录音记录的 `brief` 字段） |
| `todos.js` | 老师交代的事 → 待办和截止日期总表：勾选、确认日期、改文字（存在录音记录的 `todoEdits` 字段，不改速览原文），首页「即将截止」混排、课程页「交代的事」标签、存成日历文件（.ics）。不调 AI |
| `retranscribe.js` | 用本机存着的录音补转断网漏掉的段落（切出那一段交给 Gemini 重听） |
| `catchup.js` | 课上没跟上：上课点「没听懂」，在字幕下面的卡片里马上出刚才一两分钟的中文要点（文字 AI，旁路，不碰录音；结果存在 `confused[i].catchup`） |
| `db.js` | IndexedDB 本地数据库（v2：课件原文件放在单独的 blobs 表） |
| `sync.js` | Cloudflare R2 云同步（浏览器直连，整条记录最后修改为准，被顶掉的那份存成「（冲突副本）」；录音里「老师交代的事」的勾选和日期 `todoEdits` 也跟着整条走，不单独合并） |
| `extract.js` | 课件文字提取：PDF / PPTX / DOCX / TXT / MD / ZIP |
| `export.js` | 导出 Word / 学习讲义 / AI 资料包 |
| `transcript-import.js` | 导入听悟等软件的转写文稿（docx / txt / srt / vtt） |
| `schedule.js` | 课表与上课提醒 |
| `device.js` | 识别 iPad / Mac / 手机，给 `<html>` 加 class |
| `styles.css` | 全部样式（含深色模式） |
| `sw.js` | Service Worker 离线缓存 |
| `manifest.webmanifest`、`icon-*.png` | PWA 配置和图标 |
| `download/` | 下载页 + 自建云服务（`worker.js` 是 Cloudflare Worker） |
| `使用说明.md` | 给用户看的使用说明，功能变了要同步更新 |
| `tingkeben-update 3/` | **旧版本存档，不要改、不要引用** |
| `tools/` | 打包 / 同步回来的脚本（给主人用的） |

脚本加载顺序（有依赖关系）：`device → db → sync → extract → ai → prompts-claude → claude → interpreter → live → timeline → brief → todos → retranscribe → catchup → study → schedule → export → transcript-import → home → playback → app`。

## 3. 必须遵守的约定

1. **不引入构建工具 / npm 依赖**。外部库只走 CDN（pdf.js、jszip、marked、dompurify），新增的话要同时加到 `sw.js` 的 `CDN` 列表里。
2. **代码里绝不能出现任何 API key**。默认只保存在浏览器本机。密钥云同步需逐设备明确开启，登录时不能自动搬运。
3. **发新版本要改三处构建号，保持一致**（格式 `MMDDHHmm`，例如 `12091530`）：
   - `index.html` 里所有 `?v=xxxxxxxx`
   - `index.html` 里 `<meta name="tkb-build" content="..." data-version="2.3.x">`（`content` 写这次更新的时间，ISO 格式，如 `2026-12-10T13:10:00.000Z`；`data-version` 写版本号。构建号本身只出现在 `?v=` 和 `sw.js` 里）
   - `sw.js` 里的 `const V = 'xxxxxxxx'`
   新加 JS 文件的话，`index.html` 和 `sw.js` 的 `SHELL` 列表都要加。
4. 用户数据结构（IndexedDB、R2 上的 JSON）**要向后兼容**：旧数据必须还能读。改结构就写迁移。
5. iPad Safari 是一等公民：触控、Apple Pencil、防误触逻辑改动要特别小心。
6. 用户可见的改动，同步更新 `使用说明.md`。

## 4. 本地怎么跑

```bash
python3 -m http.server 8000
```

然后浏览器打开 http://localhost:8000 。录音需要 https 或 localhost。

开发回归测试可运行 `python3 tools/check_app.py`。测试环境需要 Python Playwright 和 Chromium，使用独立临时上下文及本地数据，阻止外部请求。应用本身不需要安装依赖。另有 `python3 tools/check_workflows.py` 测试检索回放及模考，`python3 tools/check_sync.py` 测试模拟云同步（前半是一台设备 + 预先摆好的假云端；后半是两台设备共用一个假云端来回同步，能拨钟，查取消掉的勾不会复活、两台都改过时先改的那份完整留在一份冲突副本里、不反复生成副本），`node tools/check_recording.cjs` 测试录音收尾。用 `node tools/check_dictation.cjs`、`node tools/check_stream.cjs` 和 `node tools/check_vocabulary.cjs` 验证草稿修订、重连、采样和专业词筛选。`node tools/check_translate.cjs`、`node tools/check_interpreter.cjs` 和 `python3 -B tools/check_simultaneous.py` 覆盖同传、限流、播报、续录和课后补翻。均使用模拟数据，不能换算成真实课堂字错率。`node tools/check_desk_recording.cjs` 验证录音关联不会覆盖待保存的手写笔迹。`node tools/check_timeline.cjs`、`node tools/check_brief.cjs`、`node tools/check_retranscribe.cjs`、`node tools/check_chat.cjs`、`node tools/check_session_translate.cjs` 覆盖时间识别、课后速览、录音补转、问 AI 的追问标签 / 材料裁剪，以及回看页课后翻译的分批落库。`python3 -B tools/check_after_class.py` 在无头浏览器里把课后这一套（速览、问这段录音、翻译成中文、补转、老数据）走一遍，AI 接口是本地假的。2.9.0 的四个新功能：`node tools/check_learnfix.cjs`（改一处、学一处：哪些改动会问、规则怎么记、批量套用和撤回）、`node tools/check_recall.cjs`（翻原话：按问题搜逐句转写、出处校验）、`node tools/check_todos.cjs`（老师交代的事：认日期、勾选和日期在重新整理速览后对回去、日历文件）、`node tools/check_catchup.cjs`（课上没跟上：取最近 90 秒、连点不重复请求、超时退回、收起成细条），`python3 -B tools/check_features.py` 在无头浏览器里把这四个功能各走一遍（三种屏宽、深浅色，AI 接口是本地假的；另有一段专查翻原话的出处「能不能点」在页面上是怎么接的）。2.10.0 接入 Claude：`node tools/check_claude.cjs`（请求长什么样、流式事件、各种停止原因和报错、价格记账、上限和并发、现在用哪家）、`node tools/check_claude_prompts.cjs`（每条提示词拼得出来、缓存前缀不变、JSON 格式和读它的函数对得上）、`python3 -B tools/check_claude_features.py`（在无头浏览器里选 Claude 把各功能走一遍，含额度用完自动换 DeepSeek，假接口按官方规则挑请求的错；可以带函数名只跑一段，比如 `check_chat`）。2.11.0：`python3 -B tools/check_chat_ui.py`（问 AI 的样子和手感：滚动不被拽、拼音回车、分析过程、停止和断线、分析范围每一项真的改变发出去的材料、时间核对、离开再回来，340 到 1440 宽、深浅色；可以带函数名只跑一段）、`python3 -B tools/check_ui.py`（回看页三个标签、上课页字幕、工作台两栏、笔记阅读 / 手写）、`python3 -B tools/check_webkit.py`（只能在 Mac 上跑：用系统自带的 Safari 引擎把 19 个页面、问 AI 和一段模拟录音走一遍，约半分钟）、`node tools/check_live_guard.cjs`（录音存失败再存、断网后的时间、不出字换线、收不到声音的提示、记号）、`node tools/check_hedge.cjs`（翻译抢跑、额度表、网回来补翻、只剩一家时）、`node tools/check_class_claude.cjs`（课堂翻译用 Claude Haiku 的开关、花费、出错）。这些测试都用本地假接口和假 key，**绝不能拿真 key、真接口来跑**。`node tools/check_echo.cjs` 验证识别词表回声会被摘掉且不误删正常讲课内容，`node tools/check_pace.cjs` 用虚拟时钟验证翻译组批、限流恢复、重连和模型池冷却的节奏。用 `node tools/bench_audio.cjs` 对比 2.6 和当前版本的合成音频处理 CPU 时间。源码包无 Git 历史时，传入受信任的 2.6 版 live.js 文件路径。

## 5. 每次开工 / 收工（重要，多个 Claude 在同时开发）

这个项目会有**好几个 Claude（不同账号）轮流或同时开发**，彼此不能直接说话，靠仓库里的 `进度.md` 交接。

**开工前：**
1. 拉最新的 `main`（`git fetch origin && git switch main && git pull`），从它开新分支。
2. 读 `进度.md`：看「正在做」里别人认领了什么，那些文件先别碰。
3. 在「正在做」登记自己的任务，单独提交一次、马上推送，让别人看得到。

**收工前（哪怕没做完）：**
1. 更新 `进度.md`：做完的从「正在做」挪到「已完成」（写日期和一句话说明）；没做完的写清楚做到哪、下一步是什么；要主人测试的写进「已知问题 / 需要主人测试的」。
2. 推送分支并开 PR，PR 描述用中文写：改了什么、为什么、主人要在 iPad / Mac 上测什么。

## 6. 交回改动的规矩

主人会把你的改动同步回自己的机器，所以：

- **如果你能用 git / GitHub（Claude Code 就是这种）**：从 `main` 开一个新分支（Claude Code 自动给的 `claude/...` 分支就可以），小步提交，每个提交信息写清楚做了什么。**不要直接推 `main`，不要 force push。** 做完把分支推上去即可（能开 PR 就开 PR）。
- **如果你只能收发文件（网页聊天里上传 zip）**：
  1. 保持原来的目录结构，**只改需要改的文件**，不要重命名或格式化整个文件（会让对比变成全文变化）。
  2. 把**整个项目**重新打成 zip 交回，不要只给片段。
  3. 在根目录新建或更新 `CHANGES_FROM_AI.md`，写：你是谁、基于哪个版本（看 `BASE_COMMIT.txt`）、改了哪些文件、每处改了什么、有什么没做完 / 需要主人测试的。
- 不管哪种方式，都不要删除 `BASE_COMMIT.txt`。
