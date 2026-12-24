# AI 讲课（@local/dsh-ai-teach）

在对话输入框输入 `/teach 主题`，让 AI 老师先出题评估、再备课并在右侧栏黑板讲课的 DSH 插件。

更新说明见 [CHANGELOG.md](./CHANGELOG.md)。

## 安装

### 一句话安装（推荐）

在 DSH 的对话里发这句：

> 帮我把 https://github.com/github-xiaoli/dsh-ai-teach 安装并正确配置

AI 会用 `plugin_manager` 装好并启用，并做必要配置（确认 `ai-teach` 已启用、`edge-tts`、Chrome/Edge 等）。
（等价调用：`plugin_manager { "action": "install_bundle", "target": "https://github.com/github-xiaoli/dsh-ai-teach" }`）

### 手动安装

1. 打开 **设置 → 插件 → 添加插件**；
2. 输入仓库地址：`https://github.com/github-xiaoli/dsh-ai-teach`；
3. 点 **安装**，等插件列表里 `ai-teach` 变为已启用（没生效就关一次再开，或重开 DSH）。

> ⚠ 「npm 包名」`@local/dsh-ai-teach` 不行（private 本地包，没发到 npm）；仓库地址需要本机有 `git`。

**装好之后的前置条件**：Python + `edge-tts`（语音，缺了会自动装）；Chrome 或 Edge（截图自检 + PDF）；语音提问可选模型约 240MB（设置 → AI 讲课）。
详细步骤见 [`docs/安装教程.md`](./docs/安装教程.md)，许可证见 [`LICENSE.md`](./LICENSE.md)（中文版为准，[`LICENSE.en.md`](./LICENSE.en.md) 英文译文）。

## 使用

1. 在输入框输入 `/teach 高一化学 物质的量` 发送（只输入 `/teach` 时老师会先追问你想学什么、怎么学）。**可以随 `/teach` 附带图片或其他附件**（题目截图、错题照片、讲义等）：老师会先调用 `teach_view_attachments` 查看附件内容，再看题讲课；题目带图时会把原图画到板书上（尽量和原图一致）。
2. **课前评估**：老师会调用 `teach_assess` 在黑板上出 2–4 道题（单选 / 多选 / 填空），在黑板下方答题区作答并提交；也可以点「跳过评估，直接开讲」跳过。
3. **系统课程**：老师先给出教学方案（`teach_plan`），确认后开始备课；**单题讲解**会跳过方案直接备课。
4. **备课**：老师用 `teach_prepare` 生成 3–7 页板书（结构化文本 / LaTeX 公式 / SVG 图表 / 网络图片 / 视频 / `steps` 步骤清单）+ 每页讲课台词，并在点「开始上课」前对含公式/图表的页面调用 `teach_check_page` 逐页截图自检。**内容涉及图形（几何、函数图像、受力/电路/实验装置、分子结构等）时老师必须用 SVG 画出来**；题目带图时按原图重绘，而且**图要始终显示**：讲题的每一页都保留这张图（逐步加辅助线/标注），并把 `figure:{svg}` 也放进 lesson 作为兜底——某页放不下图时系统会把原图钉在黑板右上角。**必须在图上标数据**：等长（tick 短划线）、等角（弧线）、直角/垂直、平行（箭头）、中点、全等/相似（对应标记）以及题给的数值、求出的数值都要画在图上。**讲题时每一页用 `steps` 步骤块列出全部步骤：`current` = 本页讲的步骤，当前步写完整（detail 展开），其他步骤略写一句。** **每节课要设计 1–2 处 `checkin`「讲到一半停下来问是否听懂」**（现在改成 live：用 `teach_step` 的 `hold:true` 停下来问）。每个 block 还可加可选字段 `at`（0–1）：表示它在这页台词念到多少比例（按字数）时出现；不写就按块的字数权重自动分配。**互动环节**：用 `quiz` block（single / multi / fill）做「随堂小测」——播放到那里自动暂停并弹出题目，答完（或跳过）自动继续；提交后老师用 1–2 句话点评；提示词要求每节课 2–4 个、**不定时**分散在不同页。
   - **新课（mode 2）还要出「学习任务单」**：备课时老师用 `teach_tasksheet` 生成 A4 竖版「学习任务单」PDF（每个任务用「**任务1**」「**任务2**」… 字样；任务来源：课本有任务就按课本，没有 / 无课本就 AI 自己设计），并用 `teach_check_tasksheet_page` 截图自检（尤其 svg / geo 是否错位）。课堂里点「📋 任务单」可下载 PDF，并**打字 / 语音 / 拍照**提交每个任务（提交会同步给 AI 点评）；黑板也有对应任务页「完成任务1：…」。
5. **上课**：课堂在**右侧栏**中显示（自动打开 AI 课堂标签；收起后可用输入框上方的「📚 AI 课堂 · 打开黑板」或右侧栏标签重新打开）：宋体板书，随语音逐块「书写」出现，底部显示同步字幕；可暂停、重听、翻页（**切页会记住每页讲到哪里，重新打开继续**）；右下角导出 PDF；可随时「🙋 打断·提问」（打字或点 🎙 语音）或「结束课堂」。
   - **讲到 checkin 那页**：语音讲完会自动停下，显示老师的问题和「听懂了，继续」「没太懂，再讲一遍」；选「没太懂」老师会用 2–4 句话换个说法重讲，再点「听懂了，继续」。
   - **语音没声音**：底部会出现「⚠ 语音不可用 · 点此重试」按钮（重新合成并继续）；「↻ 重听本页」也会重新请求语音。
   - **上网找图/视频**：系统课程/概念讲解时老师可用 `web_search`/`web_fetch` 找素材，再 `teach_save_media` 存进课堂素材库，把 `media:<id>` 写进 `image` / `video` block（课堂里可直接播放视频；导出的 PDF 里视频显示为占位文字）。
6. **课后作业**：点「结束课堂」后老师会先问**作业量**（少量 3 题 / 适中 5 题 / 较多 8 题 / 不需要作业，也可自定义题数），然后生成两份 A4 竖版 PDF：
   - **题目 PDF**（右侧栏「⬇ 下载题目 PDF」）：题卷式排版，页眉有考试名/课程/课时/姓名日期，含题号与作答留白；公式用 KaTeX、图形用 SVG，AI 会用 `teach_check_homework_page` 逐页截图自检（红条=溢出一页）。
   - **答案与解析 PDF**：每题答案 + 解析步骤 + 考点/易错点；**学生提交作业后才解锁**。
   学生做完后可在右侧栏**上传作业照片（可多张）**或**在线填写答案**提交 → AI 逐题批改（✓ 正确 / △ 部分正确 / ✗ 错误 / — 未作答 + 简评，不打分）+ 总评；批改后即可下载答案与解析 PDF。
7. 考试倒计时、学习目标、双方称呼在 **设置 → AI 讲课** 中配置；设置页还会显示当前讲话音色列表（edge-tts）。语音识别模型也在这里准备。

## 现场讲课（live）与 `/teach mode`

- `/teach mode 1 主题` = 讲题；`/teach mode 2 主题` = 新课；不带 mode 时照旧（先评估，AI 自己判断）。
- **所有课都改成现场讲课（全局生效）**：备课只做课件（页面），不再提前写好整篇讲稿播放。点「▶ 开始上课」后老师用 `teach_step` 一段一段地说：每段 `say` 150–400 字，客户端按 ~30 字一小段**实时 edge-tts 合成播放**，并控制黑板显示哪一页 / 前几个 block（`pageIndex` / `shown`）；`hold:true` 会停下来等学生点「继续」。
- 每段说完客户端自动通知老师「【学生听完了这一段】已上课 X 分钟」→ 老师据此决定继续 / 翻页 / 提问 / 游戏 / 收尾（会看学生反应调整）。学生可随时「🙋 打断·提问」或「结束课堂」。**老师讲完会自己调 `teach_end_class` 下课**（学生端立刻停止，进入总结/作业流程，不用学生点）——消息里到了**最后一页**会加粗提醒「立刻 teach_end_class 下课」，上课超过 50 分钟时 `teach_step` 会被直接拒绝并提示去下课。**「⏸ 暂停 / ▶ 继续」按钮**：按下立刻停声（当前小段停在原地，再点继续接着播）。
- **不再冲掉老师提问框**：`/live-next` 在老师挂了 `ask_user_question` 时返回 `waiting`（客户端 2.5s 后重试，不发消息），已下课/不在 live 阶段直接忽略；学生点「结束课堂」后客户端也立刻停声并停止再发 live-next。
- **上课期间的工具锁**：从第一次 `teach_step`（开始讲课）到 `teach_done`（作业布置完）之间，只允许教学流程工具（`teach_step` / `teach_end_class` / `teach_progress` / `ask_user_question` / `teach_homework` / `teach_check_homework_page` / `teach_view_submission` / `teach_homework_grade` / `teach_done` / `teach_export_pack` / `teach_status`）；**运行命令、上网搜索、读写文件等其他工具一律被工具守卫拒绝**（备课阶段不受限）。学生点底部 **「🔒 只允许教学工具」** 开关可临时放行（变「🔓 已允许其他工具」，`POST /x-ai-teach/class-tools`）。
- **新课（mode 2）硬性要求**：第 1 页 `role:"intro"` 课前导入、最后一页 `role:"summary"` 本课总结（缺了 `teach_prepare` 直接报错）；≥3 个互动点（quiz / game / hold 提问合计），至少 1 个要动手；目标时长 **35–45 分钟**（按 4.2 字/秒估台词量 ≈ 9,000–11,000 字，每段消息里会报已上课分钟数）。课件 6–12 页。
- **互动游戏 `game` 块**：`{"type":"game","title":"…","html":"<!doctype html>…"}` —— AI 自己写完整 HTML/CSS/JS（连线配对、立体模型、理化实验模拟……），在沙盒 iframe 里离线运行；页面里调用 `reportGameScore({correct,total,seconds})` 上报分数，老师会收到「【学生完成了互动游戏】得分 4/5 · 用时 35s」并点评。
- **随堂小测 `quiz` 块**：被 `shown` 显示出来即弹出，自动判对错，答案与参考答案转给老师点评。
- 讲课不再需要 `script` 字段（旧课件里的 script 也不再播放）。
- **导出备课 / 再讲**：备课页（黑板预览）右下角 **「⬇ 导出备课」**（或老师调用 `teach_export_pack`）→ 桌面生成两份文件：
  - `<课程>-lesson<n>-课件包-<时间>.json`（`format: dsh-ai-teach/lesson-pack`：全部 pages/blocks、quiz/game 的 HTML、图、参数、现场讲稿记录 `says`）；
  - `<课程>-lesson<n>-讲稿-<时间>.md`（每页板书要点 + 现场说过的话）。
  - 工作区也留一份 `teach/courses/<cid>/lessons/<n>.pack.json`。**下次再讲**：`/teach`（同主题）→ 评估后老师 `teach_load_pack` 载入课件包 → `teach_prepare` 直接提交同一份 pages 再开讲（讲稿可作 `teach_step` 参考）。
  - 导出时把用到的 `media`（音频/图片/视频）一并拷到桌面 `<课程>-lesson<n>-资源-<时间>/`，课件包里记 `resources` 清单；`teach_load_pack` 载入时自动把资源恢复回素材库。
- **音频块 + `teach_tts` 工具**：`teach_tts({segments:[{text, read?, voice?, rate?}], name?})`（也支持 `xml:"<seg voice=\"…\">显示文本</seg>"`）→ 多段、**每段可选音色**，合并成一个 mp3（课文朗读 / 分角色对话），返回 `media:<id>`；页面里用 `{"type":"audio","src":"media:<id>","caption":"课文朗读"}`，课堂里被 `shown` 显示出来后，**学生自己点 ▶ 播放**（可 ⏸ 暂停 / 拖进度条 / 点「结束」），播完自动继续（该步 `hold:true` 则停下等「继续」）。`read` 是喂给 TTS 的读音文本（多音字用同音字，如「掌大」；也可写拼音 `shàng hǎi`——声调符号会被忽略），`text` 是显示原文。
- **学科教学法（写进提示词，必须遵守）**：全局——编自己的（虚构）生活见闻把知识接进日常（带例子）+ 回扣学过的旧课；语文古诗文——先播朗读音频、提醒记拼音 → 出题 → 作者背景/文学常识/体裁 → 按意思分层（手法关键词、重点注释、该层大意（诗≤7字/文一句）、需背诵可停下等背、每层提理解题、古文加翻译）→ 中心主旨 → 随堂练习（可弹性）；数学——按课本知识点、按学生水平调深浅；英语——按课本设任务 + 课前合成课文朗读音频开场播一遍；理化——按课本讲但禁止照读，实验必须做成可操作 game、仪器逼真；其他学科参照课本；**没收到课本先问有没有电子版**；讲课口语不报页码、不用「下面，我们…」这类套话；作业排版省纸但够写。
- **学科硬性要求**：语文 / 英语 —— 必须有「听 TTS 音频」任务，并要**布置学生朗读**（语文古诗文必须布置朗读）；数学 —— **给出定义后必须让学生完成课本例题**；物理 / 化学 —— **按课文里的问题布置任务**，课本涉及实验必须用 **`game` 小游戏**完成。新课先选学科（`teach_prepare` 的 `subject`）。
- **系统提示词按学科按需拼（省 token）**：`ai-teach:rules`（静态：核心流程 + 画图 / geo / 电路图 / TTS / 学科教学法 / 联网… 按学科只发需要的段：物理化学带电路图、数学带 geo、语文英语带 TTS，学科未定/其他→全带；带关键词兜底）+ `ai-teach:state`（动态状态段，每步才重发）。
- **跨平台 + 自动装 edge-tts**：**优先用 DSH 自带的 Python**（`%DSH_HOME%\dsh-runtimes\*\dependencies\python\python.exe`，以及安装目录 `resources\runtime\*\dependencies\python`），再退到系统 `python` / `python3` / `py -3`（macOS/Linux 为 `python3` / `python`）；可用 `AI_TEACH_PYTHON` 指定。缺 `edge_tts` 时自动 `pip install --target <DSH_HOME>/ai-teach/pydeps edge-tts`（装到插件自己的目录，不动系统环境，无需管理员）；Chrome/Edge 候选项含 Windows / macOS / Linux 路径（也支持 `AI_TEACH_CHROME`）。

## 动态几何（`geo` 块）与课堂笔记页

- **`geo` 块（AI 只写 JSON，插件引擎画）**：`{"type":"geo","view":{…},"axes":{"x":[-1,6],"y":[-1,5],"grid":true,"step":1},"slider":{"min":0,"max":1},"points":{…},"derived":[…],"draw":{…},"marks":{…},"labels":{…}}`
  - **点**：`points` 自由点 `"A":[x,y]`（表达式也行）；`derived` 派生点：`onSeg` `onCircle` `mid` `foot` `interLL` `interLC` `interCC` `rot` `scale` `reflect` `expr`（可依赖参数 `t`）。
  - **图元** `draw`：`seg` `line` `ray` `poly` `circle` `arc` `traces`（动点轨迹，自动对 t 采样）`plot`（函数曲线）。
  - **标注自动摆放** `marks`：`equalSides`（等长 tick）`equalAngles`（等角弧）`right`（直角小方块）`parallel`（平行箭头）`mid`（中点）`congruent` / `similar`（自动配对应 tick/弧 + 写 `△ABC ≌ △DEF`）`values`（自动算边长/角度）。
  - **坐标系**：`axes`（x/y 范围、刻度、网格）。
  - **黑板内交互（不是弹窗）**：live 时 `geo` 块就在板书里——底部**进度条**拖动 `t`、或直接**拖点**（自由点带 `data-geo-pt`），图形与标注实时重算；**AI 也能操作**：`teach_step({..., "t":0.5})` 把动点推到指定位置。
  - 静态路径（板书预览 / `teach_check_page` 截图 / PDF）用同一份 spec 生成**静态 SVG**（取 `slider.value` 初始值）。
  - 引擎文件：`assets/geo-runtime.js`（host 与浏览器共用；浏览器通过 `/x-ai-teach/assets/geo-runtime.js` 动态 `import()`）。
- **课堂笔记页（新课推荐）**：`teach_prepare` 里放一页 `role:"notes"`（标题「课堂笔记」，blocks 只写一行提示）。上课讲到要点：`teach_step({pageIndex: 笔记页})` 切过去 → `teach_note({text})` 追加一条 → 再 `teach_step` 切回原页。笔记在板书页底部实时出现；**下课后（ended 阶段）出现「⬇ 导出笔记」按钮** → 单页 A4 PDF 存桌面（走 `POST /x-ai-teach/export-notes` + `/notes-print`，含 KaTeX 公式）。
- **评估题可插图片 + 公式**：`teach_assess` 的每题可写 `image:"media:<id>"`（先 `teach_save_media` 存图）；题干/选项支持 `$...$` LaTeX（投影里预渲染成 `stemHtml` / `optionsHtml`，客户端用 KaTeX 显示）。
- **全文行内数学公式**：`text` / `list` / `table` / `note` / `quiz` / `steps` 都支持 `$...$`（行内）与 `$$...$$`（独立）→ KaTeX。
- **`steps` 新口径**：`current` **及之前**每一步的 `detail` 都展开（1…current 完整过程连起来能读），`current` 之后的步骤才略写；校验对前面缺 detail 的步骤给 warning。
- **批量截图检查**：`teach_check_page({pageIndices:[0,1,2]})` 一次查多页（一张工具结果里返回多张截图），比逐页调用省时省 token；同时修掉了「缺少 script」的假报错（`requireScript:false`）。

## 讲题（mode 1）：无边黑板

- `/teach mode 1 <题目>` 现在是**一块不分页的长黑板**：`teach_prepare` 带 `"board":"flow"`、`pages` 只有 1 页、全部内容放在 `pages[0].blocks`。
- **不评估、不提问**（不调 `teach_assess`），**不写生活见闻**，**不上网**（提示词软限制）；备完 → 学生点「▶ 开始上课」。
- 黑板上：**题干全文**（含图片里文字的转写）+ **题图**（贴原图 `image`，也可再用 `svg`/`geo` 重画）→ **思路 / 切入点**（写在黑板上）→ **过程** → **答案**。
- **自动折列**：内容超过一列高度（≈1400px）就折到**右边**新一列（列间有浅色分割线）；AI 想自己控制换列可插 `{"type":"break"}`。
- 课堂里那块黑板可**拖动 / 滚轮缩放**，右下角「⛶ 全景」「＋」「－」；**每次内容更新自动按已显示内容居中并尽量放大**。
- 仍是 `teach_step({say, shown, hold?})`：**没有 pageIndex**，`shown` = 显示到第几个 block；`hold:true` 停下来等学生、学生「🙋 打断·提问」照旧。
- 截图自检 = **整块长图**（先量出黑板宽×全高再截，宽度很大时自动缩到 3000px 内）；PDF 导出 = 一列一页 A4 横向。
- 新课（mode 2）不受影响：仍然分页 + 评估 + 生活见闻。

## 设置（设置 → AI 讲课）

- 考试名称 / 考试时间（黑板右上角显示 `考试名 · 时间 · 还有 N 天` 倒计时）
- 学习目标
- AI 怎么称呼你 / 你怎么称呼 AI
- 讲课音色（edge-tts：晓晓、云希、晓伊、云健、云扬、晓北、晓妮、晓佳、晓臻、Aria）与语速（旁边有 🔊 试听，测试文本「你好，我是你的AI老师」）
- 语音提问：下载并准备本机 SenseVoice 模型（首次约 240MB，可重试/取消）

## 数据位置

- 设置：`<DSH_HOME>/ai-teach/settings.json`
- 课堂素材（图片 / 视频）：`<DSH_HOME>/ai-teach/media/`（`index.json` + 内容寻址文件；课堂里通过 `/x-ai-teach/media/<id>` 读取）
- edge-tts 缓存：`<DSH_HOME>/ai-teach/tts-cache/`
- 课程与进度（工作区）：`teach/courses/<courseId>/`（`course.json`、`lessons/<n>.json`、`progress.json`、`previews/*.png`）
- 作业（工作区）：`teach/courses/<courseId>/homework/<lessonIndex>.json`（题目页 + 答案页 + 提交 + 批改）、`homework/previews/*.png`
- 讲课位置（浏览器 localStorage）：`ai-teach:pos:<courseId>:<lessonIndex>`（页码 + 每页讲到第几秒）
- PDF 导出：**桌面**（`%USERPROFILE%\Desktop`；可用环境变量 `AI_TEACH_EXPORT_DIR` 改）——板书 PDF、作业题目 PDF、作业答案与解析 PDF
- 再次 `/teach` 同一课程时，老师可用 `teach_status` 读取已保存的进度继续讲课。

## 依赖与限制

- **edge-tts**：需要本机 Python 与 `edge_tts` 包（`pip install edge-tts`）并能访问微软 edge-tts 服务；合成失败时课堂会用静默计时器继续板书与翻页。
- **截图自检 / PDF 导出**：需要本机安装 Chrome 或 Edge（自动查找，可用环境变量 `AI_TEACH_CHROME` 指定浏览器路径）。
- **内置语音识别**：本插件插入 `@deepseek-ai/dsh-experimental-speech-to-text` 与 `…-sensevoice`（SenseVoiceSmall）两行，模型下载源在 `cordis.patch.yml` 中配置为 `https://hf-mirror.com`（国内网络更稳；可改 `modelOrigins`）。首次在「设置 → AI 讲课」点击「下载并准备语音识别模型」后开始下载（约 240MB，视网速需要数分钟）；下载完成后语音提问可用，未就绪时仍可用打字提问。若另外启用了官方「语音输入」bundle，可能会出现 provider 重复，请二选一。
- 板书由插件渲染：模型只输出结构化 block（`heading/text/list/formula/svg/note/table`），公式用内置 KaTeX 渲染，SVG 图表经白名单清洗（禁止脚本、外部资源）。普通文字块不支持 LaTeX，上下标用 Unicode（H₂O、10²³）。
- 本插件为实验性教学工具；AI 生成的板书内容可能出错，请以老师/教材为准。

## 版权与许可证

本项目采用自定义许可证 **dsh-ai-teach 自定义许可证 v1.0**（中文版 [LICENSE.md](./LICENSE.md)；英文参考译文 [LICENSE.en.md](./LICENSE.en.md)；**以中文版为准**）：

- 自定义许可（非开源许可证）：**仅限个人学习与公立学校使用**；
- **禁止补课机构、培训机构、收费教学服务使用**——一旦违规，授权**自动撤销**；
- 衍生作品同样受限（不得被补课机构、培训机构或收费教学服务使用）。
