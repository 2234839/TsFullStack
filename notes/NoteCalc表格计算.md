# NoteCalc 表格计算

来源：[issue #7](https://github.com/2234839/TsFullStack/issues/7)。外部 PR #9/#10 基于过期基线且实现不达标（`new Function` 执行用户输入、HTML 字符串拼接、无依赖排序），已关闭，改为自研。

## Markdown 表格内公式计算 [[notecalc.table-formula]]

- 编辑器中出现标准 Markdown 表格（首行 `| a | b |`，次行 `|---|---|` 分隔行）时，整张表作为一个整体处理，表内各行不再按普通表达式逐行求值
- 单元格以 `=` 开头即视为公式，例如 `=B2*C2`；引用规则与电子表格一致：列字母 A、B、…Z、AA，行号从表头行算起为 1
- 公式求值必须复用 `@tsfullstack/note-calc-engine`（与普通行同一套 tokenizer/parser/evalAST，天然支持函数、单位、中文变量），禁止 `new Function`/`eval`
- 单元格引用通过 tokenizer 识别 IDENTIFIER 后注入求值作用域，禁止正则替换字符串
- 公式间依赖按引用关系求值（引用其他公式单元格时先算被引用者），出现循环引用时所有涉及单元格报错而不是死循环
- 引用不存在、引用了非数值单元格、公式本身语法错误，均在对应单元格显示错误，不影响其他单元格
- 表格无公式时不显示任何结果 chip
- 渲染：表格是 ProseMirror 原生节点（所见即所得），`=` 公式照常在单元格内编辑，计算结果以只读 chip 形式显示在同一单元格右侧（不进文档、不参与 Markdown 序列化）；chip 用 DOM API 写入，禁止拼 HTML

实现见 [tableCalculator.ts](apps/website-frontend/src/pages/noteCalc/tableCalculator.ts)、[useCalculator.ts](apps/website-frontend/src/pages/noteCalc/useCalculator.ts)、[MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)

### 验收

- `| 项目 | 数量 | 单价 | 总价 |` 示例表中 `=B2*C2` 得 50，`合计 =D2+D3` 得 110，引用后行公式（如首行引用末行）也能正确算出
- 含循环引用的表显示错误而非卡死
- 单元格内直接改公式，结果 chip 实时更新；保存/分享后仍是标准 Markdown 表格
- light/dark 下均正常，控制台无报错

## 编辑器迁移为 Milkdown（ProseMirror）[[notecalc.milkdown-editor]]

背景：CodeMirror 是纯文本模型，表格/标题只能靠装饰层“盖”在源码上，光标一进入就露源码，做不到真正的所见即所得。改用 Milkdown（ProseMirror 内核 + remark 序列化），文档是结构树，表格/标题/列表是一等节点。

- 新建 `MilkdownEditor.vue` 替换 `CodeMirrorEditor.vue`，对外接口不变（`v-model` 文本、`config`、`hideToolbar`），`NoteCalc.vue` 与 `NoteCalcEmbed.vue` 调用方不改
- 文档持久化格式仍是纯 Markdown 文本：加载时 markdown → ProseMirror doc，编辑时通过 listener 的 markdownUpdated 回写 v-model，旧笔记、分享链接、云端存储全部兼容
- 现有行级能力保留：标题/注释/赋值/表达式/等式验证/单位换算的类型识别与逐行求值（`calculateLine`），行尾结果 chip 的同组对齐，变量依赖与增量计算（表格内引用不走行级依赖图，含表格时退化为全量）
- 行级结果的渲染：每个段落节点用 NodeView，内容后面挂一个只读的结果 chip（不进文档）；同组对齐算法沿用（相邻行宽度差阈值分组，对齐到组内最长行）
- 表格：`table` 节点用 NodeView 渲染为真实 `<table>`，单元格为 `table_cell`/`table_header` 节点；提供增删行列工具按钮（用 `prosemirror-tables` 的命令）；单元格结果 chip 由 [表格计算](#notecalc.table-formula) 提供
- 语法高亮：标题/粗体等由 commonmark schema 原生渲染，数字/变量/函数高亮用 ProseMirror Decoration 实现（不改动文档）
- 删除 `CodeMirrorEditor.vue`、`EditableLine.vue`、`editor-common.css`；`@codemirror/*` 依赖仅 `share/ShareCodeMirror.vue` 仍在用，保留
- 颜色沿用现有 `@theme` 变量与 light/dark 双主题，禁止硬编码 hex

实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)、[useCalculator.ts](apps/website-frontend/src/pages/noteCalc/useCalculator.ts)

### 验收

- 示例笔记打开后标题、表格、普通表达式行均渲染正确，行尾结果与原 CodeMirror 版一致
- 新建行输入 `a = 10` 后下一行 `a * 2` 立即显示 20；修改 a 后依赖行实时更新
- 表格可增删行列，公式单元格内直接编辑
- 保存 → 刷新 → 内容一致（Markdown 往返无损）

## 插入工具栏与计算语法高亮 [[notecalc.insert-toolbar-syntax]]

迁移到所见即所得编辑器后，用户不再直接写 Markdown 源码，需要工具栏帮助插入块；同时计算表达式需要按词法着色，让变量/数字/单位/函数一眼可辨。

- 工具栏（`hideToolbar` 时不显示）在「自动计算」右侧提供插入按钮：表格（3 列 × 表头 + 2 空行的模板）、二级标题、无序列表；插入到光标所在块之后并自动聚焦到新块内，不打断当前输入
- 语法高亮的词法**直接复用 `@tsfullstack/note-calc-engine` 的 `tokenize`**，不在前端另写一套正则，保证高亮与求值对 token 的切分一致（单位、`to`、函数名等都以引擎为准）
- 着色规则：`//` 注释行整行斜体灰；赋值行拆为「变量名 / `=` / 表达式」；表达式按词元类型着色（数字、变量、运算符、单位、`to` 关键字、函数调用、括号）
- 半截表达式（词法报错）时只给已识别部分着色，不闪红，等用户继续输入
- 颜色沿用 `@theme` 变量与 light/dark 双主题，禁止硬编码 hex
- 行尾 chip 的同组对齐必须保留：测宽 span 必须与正文同字体、同字号、同行高

实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)

### 验收

- 三个插入按钮均可用：点表格按钮后出现真实表格并带行/列工具条；点标题/列表后直接可以打字
- 示例笔记中 `价格 = 99.5`、`距离 = 10 km`、`距离 to m`、`sin(PI/4)` 各 token 着色正确
- 结果 chip 仍按组左对齐（同一标题下的行 chip 左边缘一致）

## Excel 式表格公式交互 [[notecalc.excel-table]]

用户反馈：写表格公式必须自己记「哪列是哪个字母、哪行是第几行」，不友好。目标是做到接近 Excel 的快捷程度。

- 表格显示行列坐标：表头上方显示列字母（A、B、C…），每行左侧显示行号（1、2、3…），编号与 `calculateTable` 的单元格引用一致（表头行为第 1 行）
- 公式拾取：单元格内容以 `=` 开头时，点击同一表格内其他单元格，直接在光标处插入其引用（如 `B2`），不用手打
- 公式联想：单元格内 `=` 后输入时弹出函数联想（函数名来自计算引擎，带中文说明），Tab/Enter 选中、Esc 关闭、按前缀过滤
- 正文行同样提供函数联想（输入字母时弹出），与单元格共用一套联想实现
- 联想浮层用 DOM API 构建，颜色用 `@theme` 变量，light/dark 均正常
- 点选遵循 Excel 习惯：有选区时替换选中内容；光标落在某个引用 token 上（如 `B|3`）时整体替换该引用，
  不得硬插成 `BC33` 这类坏引用；单元格为空时自动补 `=` 前缀；点击命中落在单元格边界位置时也要能解析到单元格
- 引用高亮：光标停在公式单元格时，公式引用到的单元格用彩色描边（对应 Excel 编辑公式时的彩色边框），
  多个引用按出现顺序取不同颜色（blue/green/orange/purple/pink），公式内的引用 token 与被引用单元格同色；
  颜色必须用高饱和的主题变量，primary 系列色度过低在表格边框上看不出来
- 单元格展示态（Excel 式）：光标不在该单元格（或编辑器失焦）时，公式单元格只显示结果值（按正文样式，不带头衔底色），
  公式原文隐藏；光标进入该单元格才显示公式原文 + 右侧「= 值」chip 与引用高亮。错误单元格始终显示错误
- ~~不支持拖选区间（`B2:B5`）~~ → 已由下方「区域引用」块实现
- 引擎报错必须是人话：错误里带出出错 token 与「第 N 个字符处」（如 `无法识别「B3C3」（第 8 个字符处），两个值之间是不是漏了运算符？`），禁止把 parser 内部术语（Unexpected token / Unexpected end of input）直接抛给用户
- 函数名不区分大小写（`SUM` / `sum` 等价，与 Excel 一致）

## 区域引用 [[notecalc.range-ref]]

- 语法（与 Excel 一致）：`B2:B5` 同列多行、`A1:B3` 矩形、`A:A` 整列、`A:C` 多整列，跨表加前缀 `表名.B2:B5`。整列只能和整列配对（`A1:B` 非法）
- 引擎：tokenizer 对 `B2:B5` 吐单个 `RANGE` token，parser 视作变量，作用域注入 `number[]`；聚合函数 `sum/avg/min/max/count/product` 接受数组，其余标量函数遇到数组报错
- 语义：区域里的文本格与空格跳过（`COUNT(B2:B5)` 对 10/20/30/文本 得 3）；整列区域以被引用表的实际行数为界
- 交互：拾取态下 **Shift+点击** 另一单元格把光标旁的引用扩成区域（`B2` → `B2:D5`，跨表则 `表名.B2:D5`）；引用高亮覆盖区域内每个单元格，同一区域同色
- 公式联想为聚合函数提供中文说明

实现见 [tokenizer.ts](packages/note-calc-engine/src/parser/tokenizer.ts)、[functions.ts](packages/note-calc-engine/src/parser/functions.ts)、[tableCalculator.ts](apps/website-frontend/src/pages/noteCalc/tableCalculator.ts)、[MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)

- 表格命名：表格紧邻上一行若是合法标识符（中英文/数字/下划线，非数字开头）即为表名，否则自动命名 `表N`（N 为文档中表格序号）；表名显示在表格上方唯一一行的标签上，title 提示引用写法；点标签即可改名（回车/失焦写回，Esc 还原，清空退回自动名），名字存为表格节点 `name` 属性并随 Markdown 序列化为表格上一行文本。行列增删不放工具栏：在单元格/列头右键弹菜单，表格最右侧、最下方各有一个 `+` 入口追加列/行。实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)、[tableName.ts](apps/website-frontend/src/pages/noteCalc/tableName.ts)
- 跨表引用：任意公式里写 `表名.B2`，如 `=销售表.D4`；循环引用、引用不存在的表/单元格都要给出明确错误文案而不是死循环或静默
- 正文引用表格：正文行写 `@表名.B2`（必须带表名，`@B2` 视为普通文字），如 `合计 = @销售表.D4 * 2`；普通变量赋值（`a1 = 5`）行为不变
- 解析必须走引擎 tokenizer/AST：`对象.名字` 合并为单个 IDENTIFIER token（`@` 为引用前缀），正文引用通过 Proxy scope 拦截带表名的标识符求值；禁止正则字符串替换/占位符展开
- 拾取跨表与正文：单元格公式内点击其他表格的单元格写 `表名.B2`（同表仍写 `B2`）；正文里光标紧跟 `@`（可带半截表名）时点击单元格把 `@` 替换为 `@表名.B2`；正文无 `@` 时点击单元格只移动光标，不得劫持导航
- 拾取态状态机（对应 Excel「正在输入公式」，无弹窗）：**进入** = 在单元格内键入字符且内容以 `=` 开头；**退出** = Esc、点击表格外的正文、公式被删得不再以 `=` 开头；拾取态内点击任意单元格 = 插入引用并保持拾取态（光标留在公式格）。仅光标停在公式格上不进入拾取态
- 拾取态指引（用户必须一眼看出当前状态、如何切换）：被编辑格 primary 描边 + 左上角 `fx` 角标；表格内光标变十字；表格左上显示「点击单元格插入引用 · Esc 退出」提示条；悬停格上沿显示其完整地址 `表名.C2`；公式已引用的单元格保持彩色描边。提示一律写在 TableView 自有浮层，禁止改 `td` 属性（会触发编辑器重绘循环）
- 公式格的点击语义（Excel 式）：展示态下**单击 = 整格选中**（`CellSelection`，不把光标放进被隐藏的公式原文），**已选中时再点一次 = 进入编辑**且光标落在公式末尾。禁止单击直接让 PM 自行落点——原文被 CSS 隐藏但仍在文档里，光标会穿透到原文末尾，看起来像跳到了结果后面
- 公式格结果必须有可辨识样式：展示态用 `nc-chip--formula`（主色加粗 + 左侧 `fx` 角标），与普通文本格区分；编辑态显示公式原文 + `= 值` 绿色 chip；错误态红色 chip 始终可见

实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)、[formulaSuggest.ts](apps/website-frontend/src/pages/noteCalc/formulaSuggest.ts)、[tableCalculator.ts](apps/website-frontend/src/pages/noteCalc/tableCalculator.ts)、[useCalculator.ts](apps/website-frontend/src/pages/noteCalc/useCalculator.ts)、[tokenizer.ts](packages/note-calc-engine/src/parser/tokenizer.ts)

### 验收

- 任意表格能看到列字母与行号；在单元格输入 `=` 后点击 B2 单元格，光标处出现 `B2`
- 输入 `=sq` 弹出 `sqrt` 联想，Tab 补全；表格外的行输入 `sq` 也能联想
- 浮层不闪烁、不遮挡输入，控制台无报错
- `=SUM(D2:D4)`、`=AVG(B2:B4)`、`=SUM(B:B)`、`=COUNT(B2:B5)` 结果与 Excel 一致；拾取态 Shift+点击把 `B2` 扩成区域

## 懒求值与可视区渲染 [[notecalc.lazy-eval]]

用户诉求：单元格**真正显示的时候才计算**，不做无谓计算；更新时只重算受影响的部分；既不可见、也未被可见单元格（传递地）引用的单元格不计算。要支持超大表格。

- 表格求值不用 Vue 响应式，用**跨轮记忆化 + 脏集传播**：`TableEvalContext` 持 `pass` 与跨轮保留的 `cache: Map<表名!B2, 结论>`；原文改动一律走 `syncCell` 记入待失效集并增量维护该格在依赖索引里的边，`newPass` 把待失效格沿下游索引闭包成本轮脏集；求值时缓存里有且不在脏集内的格直接复用，只有脏格真正重算。曾用每格一个 computed 搭依赖图，但 Vue 3.5 的 computed 在「求值中且被通知」时会重入重跑、`endBatch` 会急切刷新脏 computed，显式的环检测栈与 Vue 求值帧错位，环链路时而算错——单元格依赖图不适合交给响应式
- 改一格只重算它和它的传递下游：4 行公式链的表改 A2，重算 4 格（A2、C2、C4、C5）、复用 18 次；改表头文字只重算 1 格；全文重算（正文编辑触发）单元格全部复用
- 环检测只靠显式栈 `visiting`：重入即环，从重入格到栈顶就是环；环链路规范化为字典序最小键开头再闭合，同一个环无论从哪格读起文本一致。依赖了环上格但自己不在环上的格是普通错误，文案直接用结构化环生成（不复用对端文案）
- `calculateTable` 返回的二维结果按格惰性（行/格 getter），消费方只取自己需要的格；`B2` 被 10 个公式引用也只算一次，`SUM(B:B)` 只遍历该列实际行数
- 渲染层按可视区取结果：`buildDecorations` 不再对整篇文档做 markdown 序列化 + 每块前缀重序列化（O(块数²)）；表格块直接从 doc 的 table 节点读单元格文本，chip 装饰只给落在视口内的表格行生成
- 行虚拟化不做：ProseMirror 单 contenteditable 内 TableView 无法卸载行，强行拆分会破坏选区与撤销；超大表格的 DOM 上限交给浏览器，计算与装饰开销由本块前几条保证

实现见 [tableCalculator.ts](apps/website-frontend/src/pages/noteCalc/tableCalculator.ts)（`syncCell`/`newPass`/`evaluateCell`/`normalizeCycle`）、[useCalculator.ts](apps/website-frontend/src/pages/noteCalc/useCalculator.ts)、[decorations.ts](apps/website-frontend/src/pages/noteCalc/decorations.ts)

## 求值剖析 [[notecalc.eval-profile]]

一次改动到底触发了什么、重算了多少，要能看见，而不是靠猜。

- 触发原因进剖析：每个入口 `newPass` 时带上原因（全文计算 / 单格编辑 / 表格变形），编辑器下方常驻一行：`单格编辑 · 重算 4 · 复用 18 · 变化 3 · 行复用 3/3 · 0.10 ms`；重算 = 未命中缓存真正求值的格数，复用 = 命中缓存的次数，变化 = 展示文本相对上次变了的结果数，行复用 = 全文计算里直接复用上轮结果的行数
- 每次真实求值记一帧调用树（`EvalFrame`：格键、开始时间、含上游的耗时、自身耗时、子帧）：公式格求值时触发的上游格求值是它的子帧
- 展开即火焰图：横轴时间、宽度为含上游耗时、深度为调用层级，同表同色，非公式格灰色，悬停显示格键与耗时；可导出 speedscope JSON 到 speedscope.dev / DevTools 里看
- 剖析对象随求值原地累加，装饰层读完结果后编辑器递增计数器让面板重读，不额外跑一遍计算

实现见 [tableCalculator.ts](apps/website-frontend/src/pages/noteCalc/tableCalculator.ts)（`PassProfile`/`EvalFrame`/`profileOf`）、[ProfilePanel.vue](apps/website-frontend/src/pages/noteCalc/ProfilePanel.vue)、[MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)（`profileTick`）

## 单格直达的增量计算 [[notecalc.incremental-calc]]

改一格不该全文重算、全篇重建装饰。

- 事务里所有替换步骤都落在同一格、同一张表且行列数不变 → `updateTableCell` 只改该格原文并开新一轮，跳过全文解析；否则回退全量
- 表格形状变化（最后一个块是表格且行列数变了）→ `refreshTableShape` 只对账这张表
- 装饰按顶层块缓存（`BlockCache`）：块节点同一对象、选区与焦点未变、引用的结果未变就不重建；`locateBlocks` 一次全文序列化定出各块起点，之后按块切片，不再每块前缀重序列化

实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)（`applyDocChangeIncremental`、`BlockCache`、`locateBlocks`）、[useCalculator.ts](apps/website-frontend/src/pages/noteCalc/useCalculator.ts)（`updateTableCell`、`refreshTableShape`、`lastResults`）

## 循环引用链路可视化 [[notecalc.cycle-trace]]

循环引用不能只给一句报错，要让用户看到环在哪几格。

- 环上每个公式格的 chip 是循环态（`nc-chip--cycle`，`data-cycle` 为链路），文案 `循环引用 C2 → C4 → C2`；依赖了环但不在环上的格是普通错误 `引用的 C2 存在循环引用 …`
- hover 循环 chip：同表环上各格加 `nc-cycle-ring` 节点装饰，当前格另加 `-source`；点击锁定并在 chip 下方提示链路（`CellHint` 浮层），再点 / Esc / 选区离开该表解锁（编辑器无焦点时 Esc 走 document 捕获监听）
- 只在焦点变化、结果重建、文档映射时更新装饰，不参与逐事务重建

实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)（`cyclePlugin`）、[cycleHint.ts](apps/website-frontend/src/pages/noteCalc/cycleHint.ts)、[decorations.ts](apps/website-frontend/src/pages/noteCalc/decorations.ts)（`cellRangesOf`/`applyCellRanges`）

## 追踪引用 [[notecalc.ref-trace]]

光标在格子里时，要知道它引用了谁、又被谁引用；删除被引用的东西要提醒。

- 依赖索引按轮缓存（`buildDependencyIndex`：上游 / 下游两张 Map，区域引用展开成逐格），`useCalculator` 暴露 `dependencyIndex` 与 `upstreamOf`
- 光标进入公式格：上游格加 `nc-ref-upstream`（含跨表），公式格自身加 `-source`；按当前格实时文本算，改公式即时更新
- 光标进入任意格且有下游：格右上角提示「被 C3、C5 引用」（超 5 个显示「等 N 处」）
- 清空有下游的格：toast「已清空 B2，它被 … 引用」带「撤销」（PM history）；删除行/列里有格被范围外公式引用：非阻塞 `ConfirmBox` 二次确认，取消不删
- 带插值的文案必须同时进 `src/i18n/zh-CN.json` 与 `en.json`，vue-i18n 缺 message 时不会插值
- 整格选中态下加列 / 加行也会清空新格：这类事务是每列 / 每行一个 step 的多步事务，`notifyClearedCell` 里第 i 步的位置要先用前序步骤的逆映射回到 `tr.before` 找格，再用第 i 步及之后的映射送到 `tr.doc`，直接拿 step.from 解析会越界抛 RangeError

实现见 [tableCalculator.ts](apps/website-frontend/src/pages/noteCalc/tableCalculator.ts)（`buildDependencyIndex`）、[MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)（`refTracePlugin`、`notifyClearedCell`、`TableView.runDelete`）、[cycleHint.ts](apps/website-frontend/src/pages/noteCalc/cycleHint.ts)（`CellHint`/`ConfirmBox`）

## 按格精度后缀与结果变化着色 [[notecalc.precision-flash]]

- 公式末尾以空白分隔的 `.Nf`（N ≤ 10）指定该格展示精度：`=1/3 .2f` → `0.33`，表格格与正文行（含赋值行）都支持；带单位 / 出错 / N 越界按原逻辑，后缀只影响展示不改变量存的值
- 结果数值相对上次展示值变化时 chip 着色淡出：变大 `nc-chip--up`、变小 `nc-chip--down`，1.2s CSS 动画无定时器；首次出现、同值、出错不着色；按全局键记录上次值，整篇替换文档时清空

实现见 [tableCalculator.ts](apps/website-frontend/src/pages/noteCalc/tableCalculator.ts)（`splitPrecisionSuffix`/`formatWithPrecision`）、[decorations.ts](apps/website-frontend/src/pages/noteCalc/decorations.ts)（`flashOf`/`resetShownValues`）

## 表格外壳编辑 [[notecalc.table-editing]]

表格是 isolating 块节点，没有专门路径时用户会被锁在格子里、表格前后无处落光标、整表无法搬动或复制。

- 表名是 `<input>`（不是 contenteditable）：input 焦点不是 DOM Range，编辑器不会把它拉回正文选区，输入/全选/粘贴/输入法全是原生行为。聚焦全选、Enter 写回并把光标送到表后正文、Esc 还原、失焦写回；空值退回自动命名，非标识符保留原名。表格已不在文档里（剪切/撤销）时 input 的 blur 仍会触发，此时只还原不移动
- 加列条在表格右侧、加行条在表格下方；加行条要与表格+加列条等宽，用 flex 列向壳 + `align-self: stretch` 承载
- 跳出表格：格内 Alt+↑/↓ 跳到表前/后的正文，没有可落段落就建一个；点击表格视图自给的非单元格区域（表名下方、右侧空白）同样把光标送到最近一侧
- 整表操作：右键菜单「选中整表」→ NodeSelection，之后 Ctrl+C/X/V 走 ProseMirror 原生节点复制/剪切/粘贴；整表选中时 Ctrl/Cmd+↑/↓ 与相邻顶层块交换位置（单个 replace 步骤，撤销一步还原），Enter 进入首格
- 已知项：从外部 HTML 粘贴进来的表格经 remark 解析可能丢表头/数据行（与整表复制无关，整表复制走 PM 自己的序列化）

实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)（`TableView`、`tableOpsPlugin`、`moveTable`、`placeCursorBesideTable`）、[tableName.ts](apps/website-frontend/src/pages/noteCalc/tableName.ts)

## 公式格选格 / 编辑态切换 [[notecalc.cell-select-edit]]

- 展示态公式格（只显示结果 chip）：单击 = 直接进入编辑态，光标落在公式末尾；按下后拖到别的格 = 整格选区（CellSelection），可继续 Shift+点击扩选；整格选中状态下 Esc 退出并把光标落到锚点格公式末尾
- 编辑态下点行尾结果 chip 或其右侧空白，光标同样落到公式末尾
- 整格选中不是编辑态：装饰器按展示态渲染（`selectionCellKey` / `buildDecorations` 对 CellSelection 返回空）
- 展示态公式格的 mousedown 必须在捕获层 `preventDefault`：否则浏览器把原生选区塌缩进格内，PM 的 DOMObserver 读回一个 TextSelection，按住期间格就进入编辑态（chip 变 result、格变宽），松开才被拉回——表现为闪一下
- 同时 `stopPropagation` 截断 PM 与 prosemirror-tables 的 mousedown：PM 不落光标；prosemirror-tables 的拖选把 chip 内部位置当锚点（`CellSelection` 锚点不在格边界），不能依赖，拖动扩选由捕获层自己注册的 mousemove 实现（`posAtCoords` → `resolveCell`）
- 编辑态在 mouseup 时才切换（没拖动才切），按住期间格始终是展示态，不会先闪一下；曾按「单击选格、再点编辑」实现过，用户感知为首次点击进不了编辑，已改
- Shift+点击展示态公式格以现有 CellSelection 的锚点为起点扩选（prosemirror-tables 的同名行为已被截断，需自己实现）
- 鼠标在编辑器窗口外松开收不到 mouseup，监听以解绑函数登记，下次按下前先解绑
- 引用拾取态下点展示态公式格必须能插入引用：捕获层放行，`onEditorMouseDown` 不得因目标格是展示态而早退
- 切换编辑格时整表不得横向跳动：表格 `table-layout: auto`，列宽由内容决定，编辑态公式格（公式 + 结果并排）比展示态宽，旧格缩回、新格撑开会同时发生。切换编辑格的事务在 DOM 更新前记下各列宽度并直接写到 `<colgroup><col>` 上（`TableView.captureColumnFloor`，col 元素随列数在 `renderHead` 生成、列数变化时下限重置）：编辑器有焦点期间列只增不减，失焦回到展示态布局时解除（`releaseColumnFloor`）
- 列宽只能落在 TableView 自有的 colgroup 上，**禁止给 td / th 写 style 属性**：单元格在编辑器 contentDOM 里，属性变动会被 DOMObserver 捕获触发重绘，重绘丢样式再补回就是死循环（页面卡死）

实现见 [MilkdownEditor.vue](apps/website-frontend/src/pages/noteCalc/MilkdownEditor.vue)（`resultPlugin.view` 的 `onCaptureMouseDown`、`placeCaretAtCellEnd`、`selectionCellKey`、`resolveCell`、`onEditorMouseDown`、`captureColumnWidths` / `applyColumnFloor` / `releaseColumnFloor`）
