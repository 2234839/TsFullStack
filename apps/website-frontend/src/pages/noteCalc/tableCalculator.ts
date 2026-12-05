import {
  tokenize,
  Parser,
  evalAST,
  formatEvalResult,
  type EvalResult,
  type Scope,
} from '@tsfullstack/note-calc-engine';

/** 表格中一个单元格的求值结果 */
export interface TableCellResult {
  /** 单元格原始文本 */
  raw: string;
  /** 以 = 开头的公式（去掉 = 之后的部分） */
  formula?: string;
  /** 格式化后的计算结果 */
  value?: string;
  /** 求值错误信息 */
  error?: string;
  /** 本格在循环引用环上时的链路；仅依赖了环上格而出错的格不算环成员，不带此字段 */
  cycle?: CellCycle;
  /** 公式末尾的精度后缀位数（`.2f` 为 2），仅当写了后缀时存在 */
  precision?: number;
  /** 公式结果为有限数值时的原值（未格式化），供展示层比较前后变化；带单位、出错、文本格无 */
  numeric?: number;
}

/** 公式末尾的精度后缀：空白分隔的 `.Nf`，N 为 1~2 位数字 */
const PRECISION_SUFFIX_RE = /\s+\.(\d{1,2})f$/;
/** 精度后缀允许的最大位数，超出视为普通文本交给引擎报错 */
const MAX_PRECISION = 10;

/** 公式与其精度后缀的拆分结果 */
export interface PrecisionSplit {
  /** 去掉后缀的公式正文 */
  formula: string;
  /** 后缀位数，没有有效后缀时无 */
  precision?: number;
}

/**
 * 剥掉公式末尾的精度后缀（必须是空白分隔的 `.Nf`，避免与数字字面量 `1.5` 等混淆）；
 * N 超过 10 位不算后缀，原样留给引擎报错
 */
export function splitPrecisionSuffix(formula: string): PrecisionSplit {
  const match = PRECISION_SUFFIX_RE.exec(formula);
  if (!match) return { formula };
  const precision = Number.parseInt(match[1]!, 10);
  if (precision > MAX_PRECISION) return { formula };
  return { formula: formula.slice(0, match.index), precision };
}

/**
 * 按精度后缀格式化结果：仅当有后缀且结果是有限纯数字时用 toFixed（覆盖全局展示精度），
 * 其余（NaN / Infinity、带单位、数组）沿用引擎的格式化
 */
export function formatWithPrecision(result: EvalResult, precision: number | undefined, showPrecision: number): string {
  if (precision !== undefined && typeof result === 'number' && Number.isFinite(result)) {
    return result.toFixed(precision);
  }
  return formatEvalResult(result, showPrecision);
}

/**
 * 循环引用链路：环上各格按依赖顺序排列的全局键（`表名!B2`），首尾相同表示闭合，
 * 如 `['销售!C3', '销售!C4', '销售!C3']`。链路经过规范化（见 normalizeCycle），
 * 与从环上哪一格开始检测无关，环上各格拿到的是同一条链；跨表的格保留表名前缀
 */
export interface CellCycle {
  cells: string[];
}

/** 整张表格的求值结果 */
export interface TableResult {
  /** 表格名（显式命名或自动 表N），编辑器表名标签与拾取引用用 */
  name: string;
  /** 按行列排列的单元格（已补齐为矩形） */
  rows: TableCellResult[][];
  /** 表内是否存在公式单元格，没有则无需渲染预览 */
  hasFormula: boolean;
}

/** 从文本行中解析出的原始表格 */
export interface TableParse {
  /** 表格结束行索引（不含） */
  endIndex: number;
  /** 原始单元格文本（已补齐为矩形） */
  rows: string[][];
}

/** 文档中的一张表：位置、原始文本与表名 */
export interface TableRef extends TableParse {
  /** 表格首行（表头行）的行索引 */
  startLine: number;
  /** 表名，全文唯一 */
  name: string;
}

/** 全文表格登记表 */
export interface TableRegistry {
  /** 按出现顺序的表 */
  tables: TableRef[];
  /** 表名 → 表 */
  byName: Map<string, TableRef>;
}

/** 未显式命名的表格按出现顺序自动命名的前缀 */
const AUTO_NAME_PREFIX = '表';
/** 合法表名：中文、字母、数字、下划线，且不以数字开头 */
export const TABLE_NAME_RE = /^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]*$/;

/** Markdown 表格分隔行，如 `|---|:---:|---|` */
const SEPARATOR_RE = /^\|\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|$/;

/** 是否为表格行（以 | 开头） */
export function isTableRow(line: string | undefined): boolean {
  return !!line && line.trimStart().startsWith('|');
}

/** 是否为表格分隔行 */
export function isTableSeparator(line: string | undefined): boolean {
  return !!line && SEPARATOR_RE.test(line.trim());
}

/** 从第 start 行开始是否是一张表格（表头 + 分隔行） */
export function isTableStart(lines: string[], start: number): boolean {
  return isTableRow(lines[start]) && isTableSeparator(lines[start + 1]);
}

/** 拆分一行表格为单元格文本 */
function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

/** 列索引转字母（0 -> A，26 -> AA） */
export function columnLabel(col: number): string {
  let label = '';
  let n = col + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

/** 列字母转列索引（A -> 0，AA -> 26），非法返回 -1 */
export function columnNumber(label: string): number {
  if (!/^[A-Z]+$/.test(label)) return -1;
  let col = 0;
  for (const ch of label) col = col * 26 + (ch.charCodeAt(0) - 64);
  return col - 1;
}

/**
 * 解析从 start 行开始的 Markdown 表格
 * @returns 不是表格时返回 null
 */
export function parseTable(lines: string[], start: number): TableParse | null {
  if (!isTableStart(lines, start)) return null;

  let end = start + 2;
  while (end < lines.length && isTableRow(lines[end])) end++;

  const rawRows = [splitRow(lines[start]!), ...lines.slice(start + 2, end).map(splitRow)];
  const cols = Math.max(...rawRows.map((row) => row.length));
  const rows = rawRows.map((row) => {
    const padded = [...row];
    while (padded.length < cols) padded.push('');
    return padded;
  });

  return { endIndex: end, rows };
}

/**
 * 表格的显式表名：表格紧邻上方第一个非空行若是合法表名即作为表名。
 * 纯 Markdown 下无需新语法——一段文字后紧跟表格就是命名
 */
export function tableDisplayName(lines: string[], start: number): string | null {
  let i = start - 1;
  while (i >= 0 && (lines[i] ?? '').trim() === '') i--;
  const text = (lines[i] ?? '').trim();
  if (!text || isTableRow(text) || isTableSeparator(text)) return null;
  return TABLE_NAME_RE.test(text) ? text : null;
}

/**
 * 收集全文所有表格并命名：显式表名优先，否则按顺序自动命名「表N」。
 * 显式表名与已有表重名时退回自动命名，保证全文唯一（自动名也避开已占用的显式名）
 */
export function collectTables(lines: string[]): TableRegistry {
  const tables: TableRef[] = [];
  const byName = new Map<string, TableRef>();
  for (let i = 0; i < lines.length;) {
    const parsed = parseTable(lines, i);
    if (!parsed) {
      i++;
      continue;
    }
    const explicit = tableDisplayName(lines, i);
    let name = explicit && !byName.has(explicit) ? explicit : `${AUTO_NAME_PREFIX}${tables.length + 1}`;
    for (let n = 2; byName.has(name); n++) name = `${AUTO_NAME_PREFIX}${tables.length + n}`;
    const table: TableRef = { ...parsed, startLine: i, name };
    tables.push(table);
    byName.set(name, table);
    i = parsed.endIndex;
  }
  return { tables, byName };
}

/** 单元格引用，解析自 `表名.B2`（跨表）或 `B2`（本表） */
export interface CellReference {
  /** 所属表名，本表引用时为 undefined */
  table?: string;
  /** 列字母（已大写） */
  column: string;
  /** 行号（从 1 起） */
  row: number;
}

/** 区域的端点：有行号是单元格，无行号是整列 */
export interface CellAddress {
  /** 列字母（已大写） */
  column: string;
  /** 行号（从 1 起），整列写法（如 A:A）时为 undefined */
  row?: number;
}

/** 区域引用，解析自 `B2:B5`、`A:A`（整列）、`表名.A1:C3`（跨表） */
export interface RangeReference {
  /** 所属表名，本表引用时为 undefined */
  table?: string;
  /** 冒号前的地址 */
  start: CellAddress;
  /** 冒号后的地址 */
  end: CellAddress;
}

/** 单元格引用或区域引用 */
export type Reference = CellReference | RangeReference;

/** 列字母 + 可选行号的地址 */
const ADDRESS_RE = /^([A-Z]+)([0-9]+)?$/;

/** 解析单个地址：`B2` 单元格，`A` 整列；不是地址返回 null */
function parseAddress(text: string): CellAddress | null {
  const match = ADDRESS_RE.exec(text.toUpperCase());
  if (!match) return null;
  return { column: match[1]!, row: match[2] ? Number.parseInt(match[2], 10) : undefined };
}

/**
 * 解析引擎给出的变量名：`B2` / `表名.B2` / `B2:B5` / `A:A` / `表名.A1:C3`。
 * 按最后一个 `.` 切分表名，表名本身可含 `.` 之外的任意标识符字符；不是引用返回 null
 */
export function parseReference(name: string): Reference | null {
  const dot = name.lastIndexOf('.');
  const table = dot > 0 ? name.slice(0, dot) : undefined;
  const body = dot > 0 ? name.slice(dot + 1) : name;
  const [head, tail, ...extra] = body.split(':');
  const start = head ? parseAddress(head) : null;
  if (!start) return null;
  if (tail === undefined) {
    return start.row === undefined ? null : { table, column: start.column, row: start.row };
  }
  const end = tail ? parseAddress(tail) : null;
  if (!end || extra.length > 0) return null;
  /** 整列只能对整列：`A:B`，`A:B2` 不合法 */
  if ((start.row === undefined) !== (end.row === undefined)) return null;
  return { table, start, end };
}

/** 单元格坐标（0 起） */
export interface CellPos {
  row: number;
  col: number;
}

/** 区域展开为单元格坐标，按行列顺序；行列颠倒（B5:B2）时自动校正；整列为该表全部行 */
export function rangeCells(ref: RangeReference, rowCount: number): CellPos[] {
  const colA = columnNumber(ref.start.column);
  const colB = columnNumber(ref.end.column);
  const [colFrom, colTo] = colA <= colB ? [colA, colB] : [colB, colA];
  const rowFrom = ref.start.row === undefined ? 0 : Math.min(ref.start.row, ref.end.row!) - 1;
  const rowTo = ref.start.row === undefined ? rowCount - 1 : Math.max(ref.start.row, ref.end.row!) - 1;
  const cells: CellPos[] = [];
  for (let row = rowFrom; row <= rowTo; row++) for (let col = colFrom; col <= colTo; col++) cells.push({ row, col });
  return cells;
}

/** 引用的可读文本，如 `B2`、`A:A`、`A1:C3` */
export function referenceText(ref: Reference): string {
  const prefix = ref.table ? `${ref.table}.` : '';
  return 'row' in ref
    ? `${prefix}${ref.column}${ref.row}`
    : `${prefix}${ref.start.column}${ref.start.row ?? ''}:${ref.end.column}${ref.end.row ?? ''}`;
}

/** 引用指向表外时报错 */
function assertInRange(ref: Reference, rows: number, cols: number): void {
  const cells = 'row' in ref ? [{ row: ref.row - 1, col: columnNumber(ref.column) }] : rangeCells(ref, rows);
  const ok = cells.every(({ row, col }) => row >= 0 && row < rows && col >= 0 && col < cols);
  if (!ok) throw new Error(`引用了不存在的单元格 ${referenceText(ref)}`);
}

/**
 * 解析引擎给出的变量名：`表名.B2` / `B2`。
 * 按最后一个 `.` 切分表名，表名本身可含 `.` 之外的任意标识符字符
 */
export function parseCellReference(name: string): CellReference | null {
  const ref = parseReference(name);
  return ref && 'row' in ref ? ref : null;
}

/** 生成引用文本，如 `销售表.B2` 或 `B2` */
export function cellReferenceText(table: string | undefined, column: string, row: number): string {
  return table ? `${table}.${column}${row}` : `${column}${row}`;
}

/** 一个单元格的求值结论：展示用结果 + 可被其他公式引用的数值 */
interface CellEvaluation {
  result: TableCellResult;
  /** 非公式格能被引擎求值时为其数值，公式格为公式结果；文本格为 undefined */
  numeric?: Scope[string];
  /** 求值时的轮次（写入缓存时填）：等于当前轮说明本轮已求过 */
  pass?: number;
}

/**
 * 引用格出错：携带出错格的全局键与其结构化错误向上抛出，供引用方判断自己是否也在环上，
 * 并生成单层的错误文案
 */
class CellUpstreamError extends Error {
  /** 出错格的全局键 */
  readonly cell: string;
  /** 出错格自己的错误 */
  readonly cause: TableCellResult['error'];
  /** 出错格是环成员时的链路，否则无 */
  readonly cycle: CellCycle | undefined;

  /** @param cell 出错格的全局键 @param result 出错格的求值结果 */
  constructor(cell: string, result: TableCellResult) {
    super(result.error);
    this.cell = cell;
    this.cause = result.error;
    this.cycle = result.cycle;
  }
}

/** 求值调用树的一帧：一次未命中缓存的真实求值，children 是它求值期间触发的上游格求值 */
export interface EvalFrame {
  /** 单元格全局键 */
  key: string;
  /** 开始时间（performance.now 绝对值，时间轴位置需减去剖析的 origin）与耗时（ms） */
  start: number;
  duration: number;
  /** 扣除子帧后的自身耗时 */
  self: number;
  /** 是否非公式格（数字、单位原文） */
  literal: boolean;
  children: EvalFrame[];
}

/**
 * 一轮求值的剖析数据，回答「这次改动重算了多少格、复用了多少、结果变了几个、时间花在哪」。
 * 惰性求值下帧是陆续产生的，所以它是随求值实时累加的可变对象（见 profileOf）
 */
export interface PassProfile {
  /** 触发本轮的原因（i18n 键）：全文计算 / 单格编辑 / 表格变形 */
  reason: string;
  pass: number;
  /** 未命中缓存、真正求值的次数（含非公式格） */
  evaluations: number;
  /** 命中缓存直接复用的次数 */
  hits: number;
  /** 真实求值里非公式格（数字、单位原文）的次数 */
  literals: number;
  /** 真实求值里展示文本相对上次变化的格数 */
  changed: number;
  /** 真实求值里有过历史值、可比较的格数 */
  compared: number;
  /** 顶层帧耗时之和（子帧已含在其中），即本轮求值占用的总时间 ms */
  ms: number;
  /** 本轮首个帧的开始时间（performance.now），各帧 start 减去它得到时间轴位置 */
  origin: number;
  /** 调用树：children 为各个顶层求值 */
  root: EvalFrame;
}

/** 新建一轮的剖析对象 */
function newProfile(pass: number, reason: string): PassProfile {
  return {
    reason,
    pass,
    evaluations: 0,
    hits: 0,
    literals: 0,
    changed: 0,
    compared: 0,
    ms: 0,
    origin: 0,
    root: { key: '', start: 0, duration: 0, self: 0, literal: false, children: [] },
  };
}

/** 全文依赖索引（上游 / 下游两张 Map），随单元格原文变化增量维护 */
export interface DependencyIndex {
  /** 本格公式直接引用的格（上游） */
  upstream: Map<string, Set<string>>;
  /** 直接引用本格的公式格（下游） */
  downstream: Map<string, Set<string>>;
}

/** 原文是否公式：以 = 开头（允许前导空白）；索引、求值、展示三处必须用同一判定 */
export const isFormula = (raw: string): boolean => raw.trimStart().startsWith('=');

/** 非公式格只有纯数值形态（数字 / 百分比 / 单位）才交给引擎求值，日期、编号等不会被当成算式 */
const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*(?:%|[A-Za-z\u00b0\u00b2\u00b3]+)?$/;

/**
 * 表格求值上下文：登记表 + 全文单元格原文 + 跨轮求值缓存 + 依赖索引 + 循环检测栈，跨表共享。
 * 单元格间的依赖不用响应式图追踪：原文改动经 syncCell 记入待失效集，newPass 沿依赖索引向下游闭包成脏集；
 * 求值时缓存里有且不在脏集内的格直接复用，只有脏格真正重算。一轮之内每格只求值一次，读到的都是同一轮的一致结论
 */
export interface TableEvalContext {
  registry: TableRegistry;
  showPrecision: number;
  /** 求值轮次：每次输入可能变化时递增 */
  pass: number;
  /** 跨轮求值缓存，键为 `表名!B2`；条目记录求值时的轮次，本轮求过或未脏即有效 */
  cache: Map<string, CellEvaluation>;
  /** 全文所有单元格原文，键为 `表名!B2`；只能经 syncCell 写入 */
  cells: Map<string, string>;
  /** 正在求值的单元格路径（按进入顺序），重入即循环引用，路径上从重入格到栈顶即环 */
  visiting: string[];
  /** 原文变了、尚未开轮的格；newPass 把它们的下游闭包算进 dirty */
  pending: Set<string>;
  /** 本轮必须重算的格（原文变了的格及其传递下游） */
  dirty: Set<string>;
  /** 依赖索引，随原文变化增量维护；表格行列数变化时整体重建 */
  index: DependencyIndex;
  /** 各表上一轮的行列数，行列数变化会让整列 / 整行区域引用的展开结果变化 */
  shapes: Map<string, { rows: number; cols: number }>;
  /** 各格上次求值得到的展示文本（值或错误），用于统计结果变化的格数 */
  shown: Map<string, string>;
  /** 本轮剖析，随求值实时累加 */
  stats: PassProfile;
  /** 正在进行的求值帧（按进入顺序），用于搭调用树 */
  frames: EvalFrame[];
}

/** 当前轮的剖析数据（只读视图） */
export function profileOf(ctx: TableEvalContext): Readonly<PassProfile> {
  return ctx.stats;
}

/** 从全局键取表名（表名不含 `!`，按最后一个 `!` 切） */
function tableOfKey(key: string): string {
  return key.slice(0, key.lastIndexOf('!'));
}

/** 全量重建依赖索引：清空后登记表里每个公式格重新登记；引用集合发生变化的公式记入待失效集，下一轮必须重算 */
function rebuildDependencyIndex(ctx: TableEvalContext): void {
  const { upstream, downstream } = ctx.index;
  const previous = new Map(upstream);
  upstream.clear();
  downstream.clear();
  for (const table of ctx.registry.tables) {
    const { rows } = table;
    rows.forEach((row, r) =>
      row.forEach((raw, c) => {
        if (isFormula(raw)) reindexCell(ctx, cellKey(table.name, columnLabel(c) + (r + 1)), raw);
      }),
    );
    ctx.shapes.set(table.name, { rows: rows.length, cols: rows[0]?.length ?? 0 });
  }
  for (const [key, refs] of upstream) {
    const before = previous.get(key);
    if (before?.size === refs.size && [...refs].every((ref) => before.has(ref))) continue;
    ctx.pending.add(key);
  }
}

/** 单元格引用关系：键为全局键 `表名!B2` */

/**
 * 公式（不含 =）直接引用的格：对 IDENTIFIER / RANGE 词元按 locate 的同一套规则解析（跨表、区域展开），
 * 返回全局键集合。越界引用、不存在的表、词法失败一律跳过不抛
 * @param tableName 公式所在表名，无表名前缀的引用相对它解析
 */
export function formulaUpstream(ctx: TableEvalContext, tableName: string, formula: string): Set<string> {
  const table = ctx.registry.byName.get(tableName);
  const keys = new Set<string>();
  if (!table) return keys;
  let tokens: ReturnType<typeof tokenize>;
  try {
    tokens = tokenize(formula);
  } catch {
    return keys;
  }
  for (const token of tokens) {
    if (token.type !== 'IDENTIFIER' && token.type !== 'RANGE') continue;
    const ref = parseReference(token.value);
    if (!ref) continue;
    const target = ref.table ? ctx.registry.byName.get(ref.table) : table;
    if (!target) continue;
    const rows = target.rows.length;
    const cols = target.rows[0]?.length ?? 0;
    const positions = 'row' in ref ? [{ row: ref.row - 1, col: columnNumber(ref.column) }] : rangeCells(ref, rows);
    for (const { row, col } of positions) {
      if (row < 0 || row >= rows || col < 0 || col >= cols) continue;
      keys.add(cellKey(target.name, columnLabel(col) + (row + 1)));
    }
  }
  return keys;
}

/**
 * 登记一个公式格的直接引用（区域引用展开为逐格键）：先撤掉它旧的上游边再登记新的。
 * 只在原文变化时调用，索引由此跨轮保持有效
 * @param key 公式格的全局键
 * @param raw 公式格原文（含 =）
 */
function reindexCell(ctx: TableEvalContext, key: string, raw: string): void {
  const { upstream, downstream } = ctx.index;
  for (const ref of upstream.get(key) ?? []) downstream.get(ref)?.delete(key);
  if (!isFormula(raw)) {
    upstream.delete(key);
    return;
  }
  const refs = formulaUpstream(ctx, tableOfKey(key), raw.trimStart().slice(1));
  upstream.set(key, refs);
  for (const ref of refs) {
    const set = downstream.get(ref);
    if (set) set.add(key);
    else downstream.set(ref, new Set([key]));
  }
}

/** 全文依赖索引：随原文变化增量维护，读取即返回 */
export function buildDependencyIndex(ctx: TableEvalContext): DependencyIndex {
  return ctx.index;
}

/**
 * 全局键列表的可读文本：本表的格省略表名前缀，跨表保留 `表名!`（与 cycleChain 的省略规则一致）；
 * 超过 limit 个只列前 limit 个并追加「等 N 处」
 * @param keys 全局键 `表名!B2`
 * @param table 当前表名
 * @param limit 最多列出的个数
 * @param tail 超出 limit 时的计数尾部文案（收到未列出的个数）
 */
export function referenceList(
  keys: Iterable<string>,
  table: string,
  limit: number,
  tail: (count: number) => string,
): string {
  const list = [...keys];
  const prefix = `${table}!`;
  const short = (key: string): string => (key.startsWith(prefix) ? key.slice(prefix.length) : key);
  const shown = list.slice(0, limit).map(short).join('、');
  const rest = list.length - limit;
  return rest > 0 ? `${shown} ${tail(rest)}` : shown;
}

/** 循环引用错误：携带结构化链路，供编辑器可视化 */
class CellCycleError extends Error {
  /** 环上各格的全局键，首尾相同 */
  readonly cycle: CellCycle;

  constructor(cycle: CellCycle) {
    super(`循环引用 ${cycleChain(cycle)}`);
    this.cycle = cycle;
  }
}

/**
 * 环链路规范化：环上成员按依赖顺序是固定的循环序列，从不同格开始检测只会得到不同的旋转。
 * 把成员（不含闭合的尾）旋转到字典序最小的键开头再闭合，`[C4, C2, C4]` 与 `[C2, C4, C2]` 规范为同一条
 */
function normalizeCycle(members: string[]): CellCycle {
  const start = members.indexOf([...members].sort()[0]!);
  const cells = members.slice(start).concat(members.slice(0, start));
  cells.push(cells[0]!);
  return { cells };
}

/**
 * 由求值路径与重入的格推出环：取路径上从重入格到栈顶的片段（环上成员，不含闭合），
 * 规范化后闭合
 */
function cycleFromPath(visiting: string[], key: string): CellCycle {
  return normalizeCycle(visiting.slice(Math.max(0, visiting.indexOf(key))));
}

/**
 * 写入一格原文：与旧原文相同则无事发生；不同则记入待失效集并更新该格在依赖索引里的边。
 * 改动单元格原文的入口都走这里，随后必须 newPass
 * @returns 原文是否变化
 */
export function syncCell(ctx: TableEvalContext, key: string, raw: string): boolean {
  if (ctx.cells.get(key) === raw) return false;
  ctx.cells.set(key, raw);
  ctx.pending.add(key);
  reindexCell(ctx, key, raw);
  return true;
}

/**
 * 开启新一轮求值：pass 递增，把待失效格沿依赖索引向下游闭包成本轮脏集，只有脏格会真正重算。
 * 任何改动单元格原文的入口都必须调用
 * @param reason 触发原因（i18n 键），写入剖析
 */
export function newPass(ctx: TableEvalContext, reason: string): void {
  const dirty = new Set<string>();
  const queue = [...ctx.pending];
  ctx.pending.clear();
  while (queue.length) {
    const key = queue.pop()!;
    if (dirty.has(key)) continue;
    dirty.add(key);
    for (const next of ctx.index.downstream.get(key) ?? []) queue.push(next);
  }
  ctx.dirty = dirty;
  ctx.pass++;
  ctx.visiting.length = 0;
  ctx.frames.length = 0;
  ctx.stats = newProfile(ctx.pass, reason);
}

/** 循环链路的可读文本：`销售!C3 → C4 → C3`；传入 table 时省略该表的前缀 */
export function cycleChain(cycle: CellCycle, table?: string): string {
  const prefix = table ? `${table}!` : '';
  return cycle.cells.map((key) => (prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key)).join(' → ');
}

/** 单元格节点在 `ctx.cells` 里的全局唯一键：`表名!B2`（单元格地址为大写列字母 + 从 1 起的行号） */
export function cellKey(table: string, cell: string): string {
  return `${table}!${cell}`;
}

/**
 * 解析变量名对应的表与引用
 * @returns 不是单元格引用返回 null；越界或指向不存在的表则抛错
 */
/** 形如 `A1:B` / `A:B2`（区域一端整列、一端单元格）的明确报错文案；其他写法返回 null */
function mixedRangeMessage(name: string): string | null {
  const [head, tail] = name.slice(name.lastIndexOf('.') + 1).split(':');
  if (!head || !tail) return null;
  const start = parseAddress(head);
  const end = parseAddress(tail);
  return start && end && (start.row === undefined) !== (end.row === undefined)
    ? `「${name}」整列只能和整列配对（如 A:A 或 A1:B3）`
    : null;
}

function locate(ctx: TableEvalContext, table: TableRef, name: string): { table: TableRef; ref: Reference } | null {
  const ref = parseReference(name);
  if (!ref) {
    const mixed = mixedRangeMessage(name);
    if (mixed) throw new Error(mixed);
    return null;
  }
  const target = ref.table ? ctx.registry.byName.get(ref.table) : table;
  if (!target) throw new Error(`引用了不存在的表格 ${ref.table}`);
  const count = { rows: target.rows.length, cols: target.rows[0]?.length ?? 0 };
  assertInRange(ref, count.rows, count.cols);
  return { table: target, ref };
}

/** 取某格的数值，文本格返回 undefined；被引用格出错则带地址抛出；重入（循环引用）由 evaluateCell 抛出 */
function numericAt(ctx: TableEvalContext, table: TableRef, pos: CellPos): Scope[string] | undefined {
  const key = cellKey(table.name, columnLabel(pos.col) + (pos.row + 1));
  const { result, numeric } = evaluateCell(ctx, table.name, key, table.rows[pos.row]?.[pos.col] ?? '');
  if (result.error) throw new CellUpstreamError(key, result);
  return numeric;
}

/**
 * 把引用解析为作用域里的值：单元格引用为单个数值（文本格不可引用），
 * 区域引用为数值数组（与 Excel 一致，文本格与空格跳过）。`numericOf` 由调用方决定怎样拿到某格的数值；
 * `rows` 是被引用表的行数，整列区域（A:A）要靠它确定范围
 */
function referenceValue(
  ref: Reference,
  rows: number,
  numericOf: (pos: CellPos) => Scope[string] | undefined,
): Scope[string] {
  if ('row' in ref) {
    const value = numericOf({ row: ref.row - 1, col: columnNumber(ref.column) });
    if (value === undefined) throw new Error(`引用了非数值单元格 ${referenceText(ref)}`);
    return value;
  }
  return rangeCells(ref, rows)
    .map(numericOf)
    .filter((v): v is number => typeof v === 'number');
}

/**
 * 单元格求值（跨轮记忆化）：本轮已求过、或缓存里有且不在脏集内的格直接复用；否则入栈求值、写缓存、出栈，
 * 并记一帧调用树、统计结果是否变化。入口处的「已在栈中」只会在同一轮内 A→B→A 时命中，
 * 此时路径上从 A 到栈顶即环，直接抛出；环上各格与仅仅引用了环的格都能拿到同一条规范化链路
 */
function evaluateCell(ctx: TableEvalContext, tableName: string, key: string, raw: string): CellEvaluation {
  const cached = ctx.cache.get(key);
  if (cached && cached.pass === ctx.pass) {
    ctx.stats.hits++;
    return cached;
  }
  if (cached && cached.result.raw === raw && !ctx.dirty.has(key)) {
    cached.pass = ctx.pass;
    ctx.stats.hits++;
    return cached;
  }
  /** 原文未经 syncCell 就变了（防御）：以本轮原文为准登记 */
  if (!cached || cached.result.raw !== raw) syncCell(ctx, key, raw);

  const frame: EvalFrame = { key, start: 0, duration: 0, self: 0, literal: false, children: [] };
  const parent = ctx.frames.at(-1);
  const startedAt = performance.now();
  frame.start = startedAt;
  if (parent) {
    parent.children.push(frame);
  } else {
    if (!ctx.stats.root.children.length) ctx.stats.origin = startedAt;
    ctx.stats.root.children.push(frame);
  }
  ctx.frames.push(frame);
  let evaluation: CellEvaluation;
  try {
    evaluation = { ...evaluateCellUncached(ctx, tableName, key, raw), pass: ctx.pass };
  } finally {
    const duration = performance.now() - startedAt;
    frame.duration = duration;
    frame.self = duration - frame.children.reduce((sum, child) => sum + child.duration, 0);
    ctx.frames.pop();
    if (!parent) ctx.stats.ms += duration;
  }
  ctx.stats.evaluations++;
  frame.literal = !evaluation.result.formula;
  if (frame.literal) ctx.stats.literals++;
  const text = evaluation.result.value ?? evaluation.result.error ?? '';
  const previous = ctx.shown.get(key);
  if (previous !== undefined) {
    ctx.stats.compared++;
    if (previous !== text) ctx.stats.changed++;
  }
  ctx.shown.set(key, text);
  ctx.cache.set(key, evaluation);
  return evaluation;
}

/** 单元格求值函数体：解析公式里的单元格/区域引用并注入作用域后交给引擎求值，异常转成失败结论 */
function evaluateCellUncached(ctx: TableEvalContext, tableName: string, key: string, raw: string): CellEvaluation {
  const formula = isFormula(raw) ? raw.trimStart().slice(1).trim() : undefined;
  if (!formula) {
    const result: TableCellResult = { raw };
    if (raw === '') return { result };
    /** 非公式单元格能被引擎求值（数字、单位、百分比）即可被引用，否则视为文本 */
    if (!NUMERIC_LITERAL_RE.test(raw.trim())) return { result };
    try {
      return { result, numeric: evalAST(Parser.parse(tokenize(raw)), {}) };
    } catch {
      return { result };
    }
  }

  if (ctx.visiting.includes(key)) throw new CellCycleError(cycleFromPath(ctx.visiting, key));
  ctx.visiting.push(key);
  try {
    const table = ctx.registry.byName.get(tableName);
    if (!table) throw new Error(`表格 ${tableName} 已不存在`);
    /** 精度后缀不是表达式的一部分，词法分析之前剥掉 */
    const { formula: body, precision } = splitPrecisionSuffix(formula);
    const tokens = tokenize(body);
    /** 引擎把 `表名.B2` / `表名.B2:B5` 作为一个标识符吐出，这里只负责把它解析到具体单元格并注入作用域 */
    const scope: Scope = {};
    for (const token of tokens) {
      if (token.type !== 'IDENTIFIER' && token.type !== 'RANGE') continue;
      const located = locate(ctx, table, token.value);
      if (!located) continue;
      scope[token.value] = referenceValue(located.ref, located.table.rows.length, (pos) =>
        numericAt(ctx, located.table, pos),
      );
    }
    const result: EvalResult = evalAST(Parser.parse(tokens), scope);
    return {
      result: {
        raw,
        formula,
        precision,
        value: formatWithPrecision(result, precision, ctx.showPrecision),
        numeric: typeof result === 'number' ? result : undefined,
      },
      numeric: result,
    };
  } catch (e: unknown) {
    return { result: { raw, formula, ...describeFailure(tableName, key, e) } };
  } finally {
    ctx.visiting.pop();
  }
}

/**
 * 把求值异常转成单元格的失败结论：
 * - 直接检测到重入（CellCycleError）→ 本格是环成员；
 * - 引用格出错（CellUpstreamError）且本格出现在对方的环上 → 本格也是环成员（环在求值路径上被不同格各自检测到一次）；
 * - 其余 → 本格只是引用了出错的格，文案是单层的 `引用的 地址: 原因`，不带环
 * @param tableName 本格所在表名，用于省略环链路里的本表前缀
 * @param key 本格的全局键
 * @param e 求值中抛出的异常
 */
function describeFailure(tableName: string, key: string, e: unknown): Pick<TableCellResult, 'error' | 'cycle'> {
  /** 环链路去掉首尾重复后的格集合 */
  const members = (cycle: CellCycle): Set<string> => new Set(cycle.cells.slice(0, -1));
  /** 被引用格的可读地址：本表省略表名，与 cycleChain 的规则一致 */
  const addressOf = (cell: string): string => cell.replace(`${tableName}!`, '');
  if (e instanceof CellCycleError) {
    return { error: `循环引用 ${cycleChain(e.cycle, tableName)}`, cycle: e.cycle };
  }
  if (e instanceof CellUpstreamError) {
    if (e.cycle && members(e.cycle).has(key)) {
      return { error: `循环引用 ${cycleChain(e.cycle, tableName)}`, cycle: e.cycle };
    }
    if (e.cycle) return { error: `引用的 ${addressOf(e.cell)} 存在循环引用 ${cycleChain(e.cycle, tableName)}` };
    return { error: `引用的 ${addressOf(e.cell)}: ${e.cause}` };
  }
  return { error: (e instanceof Error ? e.message : String(e)).replace(/^Error:\s*/, '') };
}

/** 求值登记表中的一张表，返回其单元格结果（按格惰性，跨表引用同样按格读取） */
export function calculateTable(table: TableRef, ctx: TableEvalContext): TableResult {
  const { rows } = table;
  return {
    name: table.name,
    rows: lazyRows(
      rows.length,
      rows[0]?.length ?? 0,
      (row, col) =>
        evaluateCell(ctx, table.name, cellKey(table.name, columnLabel(col) + (row + 1)), rows[row]![col]!).result,
    ),
    /** 是否含公式格只看原文前缀，不触发计算 */
    hasFormula: rows.some((row) => row.some(isFormula)),
  };
}

/**
 * 惰性二维数组：外层是真实数组（length / 迭代 / 索引都正常），但每一行、每一格都用 getter
 * 在首次读取时才构造/取值。与普通二维数组行为完全一致，只是读取前不求值
 */
function lazyRows(
  rowCount: number,
  colCount: number,
  at: (row: number, col: number) => TableCellResult,
): TableCellResult[][] {
  const table = Array.from({ length: rowCount }, () => [] as TableCellResult[]);
  for (let row = 0; row < rowCount; row++) {
    let built: TableCellResult[] | undefined;
    Object.defineProperty(table, row, {
      enumerable: true,
      configurable: true,
      get: () => {
        built ??= Array.from({ length: colCount }, (_, col) => at(row, col));
        return built;
      },
    });
  }
  return table;
}

/**
 * 创建（或在上一轮上下文上对账）表格求值上下文并开启新一轮：原文变了的格经 syncCell 记入待失效集，
 * 不再存在的格连同缓存、索引边一起删除；展示精度变了缓存全部作废；某表行列数变了依赖索引整体重建
 * @param reason 触发原因（i18n 键），写入剖析
 */
export function createEvalContext(
  registry: TableRegistry,
  showPrecision: number,
  previous?: TableEvalContext,
  reason = '全文计算',
): TableEvalContext {
  const ctx: TableEvalContext = previous ?? {
    registry,
    showPrecision,
    pass: 0,
    cache: new Map(),
    cells: new Map(),
    visiting: [],
    pending: new Set(),
    dirty: new Set(),
    index: { upstream: new Map(), downstream: new Map() },
    shapes: new Map(),
    shown: new Map(),
    stats: newProfile(0, reason),
    frames: [],
  };
  ctx.registry = registry;
  if (ctx.showPrecision !== showPrecision) {
    ctx.showPrecision = showPrecision;
    ctx.cache.clear();
    ctx.shown.clear();
  }
  const alive = new Set<string>();
  for (const table of registry.tables) {
    table.rows.forEach((row, r) =>
      row.forEach((raw, c) => {
        const key = cellKey(table.name, columnLabel(c) + (r + 1));
        alive.add(key);
        syncCell(ctx, key, raw);
      }),
    );
  }
  for (const key of ctx.cells.keys()) {
    if (alive.has(key)) continue;
    forgetCell(ctx, key);
  }
  /** 整列 / 整行区域引用的展开依赖表的行列数：任一表形状变了，索引整体重建 */
  const reshaped = registry.tables.some((table) => {
    const shape = ctx.shapes.get(table.name);
    return shape?.rows !== table.rows.length || shape?.cols !== (table.rows[0]?.length ?? 0);
  });
  if (reshaped) rebuildDependencyIndex(ctx);
  newPass(ctx, reason);
  return ctx;
}

/**
 * 忘掉一个已不存在的格（删行 / 删列 / 删表）：连缓存、索引边一起删，并把直接引用它的公式记入待失效集，
 * 否则这些公式会一直沿用缓存里的旧结果
 */
function forgetCell(ctx: TableEvalContext, key: string): void {
  for (const next of ctx.index.downstream.get(key) ?? []) ctx.pending.add(next);
  ctx.cells.delete(key);
  ctx.cache.delete(key);
  ctx.shown.delete(key);
  reindexCell(ctx, key, '');
}

/**
 * 对账单张表：替换这一张表的单元格原文（同原文不动），删掉已不存在的格，行列数变了依赖索引整体重建，
 * 然后开启新一轮；其他表的格在脏集之外的本轮直接复用缓存
 */
export function reconcileTable(ctx: TableEvalContext, table: TableRef): void {
  const prefix = `${table.name}!`;
  const keep = new Set<string>();
  table.rows.forEach((row, r) =>
    row.forEach((raw, c) => {
      const key = cellKey(table.name, columnLabel(c) + (r + 1));
      keep.add(key);
      syncCell(ctx, key, raw);
    }),
  );
  for (const key of ctx.cells.keys()) {
    if (!key.startsWith(prefix) || keep.has(key)) continue;
    forgetCell(ctx, key);
  }
  const shape = ctx.shapes.get(table.name);
  if (shape?.rows !== table.rows.length || shape?.cols !== (table.rows[0]?.length ?? 0)) rebuildDependencyIndex(ctx);
  newPass(ctx, '表格变形');
}

/**
 * 正文行里的表格引用求值：`@表名.B2` 由引擎 tokenize 为变量名 `表名.B2`，
 * 这里构造一个按需解析表格单元格的作用域代理，交给引擎正常求值，不做任何字符串替换。
 * 正文引用必须带表名（省略表名有歧义：上方可能有多张表），表格单元格内的本表引用不经过这里
 */
export function createInlineRefScope(ctx: TableEvalContext, base: Scope): Scope {
  const { registry } = ctx;
  /** 只拦截带表名的单元格/区域引用，其余名字（普通变量、函数）落回 base */
  const isTableRef = (name: string): boolean => parseReference(name)?.table !== undefined;
  return new Proxy(base, {
    has: (target, name) => typeof name === 'string' && (name in target || isTableRef(name)),
    get: (target, name) => {
      if (typeof name !== 'string') return Reflect.get(target, name);
      if (name in target || !isTableRef(name)) return target[name];
      const ref = parseReference(name)!;
      const table = registry.byName.get(ref.table!);
      if (!table) throw new Error(`引用了不存在的表格 ${ref.table}`);
      assertInRange(ref, table.rows.length, table.rows[0]?.length ?? 0);
      return referenceValue(ref, table.rows.length, (pos) => numericAt(ctx, table, pos));
    },
  });
}
