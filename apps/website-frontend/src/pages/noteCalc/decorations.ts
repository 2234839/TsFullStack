/**
 * 结果装饰器的纯函数部分：语法高亮、行尾 chip、单元格 chip 都在「块内相对坐标」上生成，
 * 再由编辑器按块偏移平移成文档坐标。不含编辑器状态，便于按块缓存
 */
import type { Node } from '@milkdown/kit/prose/model';
import { Decoration } from '@milkdown/kit/prose/view';
import { tokenize } from '@tsfullstack/note-calc-engine';
import {
  columnLabel,
  cellKey,
  cycleChain,
  splitPrecisionSuffix,
  type CellCycle,
  type TableCellResult,
  type TableResult,
} from './tableCalculator';
import type { CalculationResult } from './types';

/** 引擎词元类型，从 tokenize 的返回值推导，避免依赖包内未导出的类型 */
export type Token = ReturnType<typeof tokenize>[number];

/** 翻译函数：只取字符串键的形式，编辑器把自己的 t 适配进来 */
export type Translate = (key: string) => string;

/**
 * 把序列化结果还原为 NoteCalc 原生逐行文本：
 * 去掉硬换行留下的行尾空白；解开 Markdown 对 * _ 等符号的转义（表格内的 \| 保留）
 */
export function normalize(md: string): string {
  return md.replace(/[ \t]+$/gm, '').replace(/\\([*_`~[\]()<>#+\-.!])/g, '$1');
}

/** 相邻行宽度差阈值（按 7 个数字的渲染宽度计） */
export const GROUP_CHAR_THRESHOLD = 7;
/** chip 与正文的基础间距 */
export const BASE_MARGIN = 16;

/** 统计 [from, to) 内某个字符的个数 */
export function countChar(text: string, from: number, to: number, char: string): number {
  let count = 0;
  for (let i = from; i < to; i++) if (text[i] === char) count++;
  return count;
}

/** 全文各行的首字符偏移（第 i 行从 lineStarts[i] 开始），用于由字符偏移查行号 */
export function lineStartsOf(md: string): number[] {
  const starts = [0];
  for (let i = 0; i < md.length; i++) if (md.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** 字符偏移所在的行号：最后一个起始偏移不超过它的行 */
export function lineIndexAt(lineStarts: number[], charOffset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= charOffset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export type ChipKind = 'success' | 'error' | 'warning' | 'normal' | 'value' | 'formula' | 'cycle';

/** chip 展示数据 */
export interface Chip {
  text: string;
  kind: ChipKind;
  /** 循环态 chip：完整链路（带表名）写入 title */
  title?: string;
  /** 循环态 chip：所在格的全局键 `表名!B2`，hover / 点击高亮环时定位用 */
  cell?: string;
  /** 循环态 chip：环上各格，决定高亮范围 */
  cycle?: CellCycle;
  /** 结果相对上次展示值变化的方向；生成 chip 时写入，渲染成 DOM 后取走（只播一次动画） */
  flash?: ChipFlash;
}

/** 结果变化着色方向：变大 up、变小 down */
export type ChipFlash = 'up' | 'down';

/** 上次展示的数值，键为全局键（表格格 `表名!B2`、正文行 `line:行号`），跨计算轮次保留 */
const shownValues = new Map<string, number>();
/** 上次展示值的键数上限，超过即整体清空（放弃一次着色换取有界内存） */
const SHOWN_VALUES_LIMIT = 5000;

/** 整篇替换文档时清空上次展示值：行键按行号算，新文档同一行的值与旧文档无关，不该着色 */
export function resetShownValues(): void {
  shownValues.clear();
}

/**
 * 比较结果数值与上次展示值，返回着色方向并记录本次展示值。
 * 首次出现（上次无值）、出错 / 非数值（顺带清掉旧记录）都不着色
 * @param key 结果的全局键
 * @param numeric 本次的数值，无则不着色
 */
function flashOf(key: string, numeric: number | undefined): ChipFlash | undefined {
  if (numeric === undefined) {
    shownValues.delete(key);
    return undefined;
  }
  const previous = shownValues.get(key);
  if (shownValues.size >= SHOWN_VALUES_LIMIT && previous === undefined) shownValues.clear();
  shownValues.set(key, numeric);
  if (previous === undefined || previous === numeric) return undefined;
  return numeric > previous ? 'up' : 'down';
}

/** chip 的 class 串，并取走一次性的着色方向：缓存的 chip 之后再次渲染成 DOM 时不重播动画 */
export function takeChipClass(chip: Chip): string {
  const { flash } = chip;
  chip.flash = undefined;
  return `nc-chip nc-chip--${chip.kind}${flash ? ` nc-chip--${flash}` : ''}`;
}

/** 行级结果 → chip 文本与类型，无结果返回 null；key 为该行的全局键，用于结果变化着色 */
export function lineChip(result: CalculationResult | undefined, t: Translate, key: string): Chip | null {
  if (!result) return null;
  if (result.type === 'error') return { text: `${t('错误')}: ${result.error}`, kind: 'error' };
  if (!result.result) return null;
  const kind: ChipKind =
    result.type === 'assignment' || result.type === 'expression' || result.type === 'unitConversion'
      ? 'success'
      : result.type === 'equation' && result.isCorrect === false
        ? 'warning'
        : 'normal';
  const value = result.isLargeNumber && result.formattedNumber ? result.formattedNumber : result.result;
  return { text: `= ${value}`, kind, flash: flashOf(key, result.numeric) };
}

/**
 * 单元格结果 → chip（仅公式单元格），否则 null。
 * editing：光标所在单元格显示公式原文 + 「= 值」chip；否则只显示值（Excel 式），错误始终可见；
 * 环上的格用循环态（文案省略本表前缀，title 带完整链路）；
 * key 为该格的全局键，用于结果变化着色
 */
export function cellChip(
  cell: TableCellResult | undefined,
  editing: boolean,
  tableName: string,
  t: Translate,
  key: string,
): Chip | null {
  if (!cell?.formula) return null;
  if (cell.cycle) {
    const { cycle } = cell;
    return {
      text: `${t('错误')}: ${t('循环引用')} ${cycleChain(cycle, tableName)}`,
      kind: 'cycle',
      title: cycleChain(cycle),
      cell: cycle.cells[0],
      cycle,
    };
  }
  if (cell.error) return { text: `${t('错误')}: ${cell.error}`, kind: 'error' };
  if (cell.value === undefined) return null;
  const flash = flashOf(key, cell.numeric);
  /** 精度后缀写入 title，悬停可见该格覆盖了全局展示精度 */
  const title = cell.precision !== undefined ? `.${cell.precision}f` : undefined;
  return editing
    ? { text: `= ${cell.value}`, kind: 'success', flash, title }
    : { text: `${cell.value}`, kind: 'formula', flash, title };
}

/** 结果 chip 的 DOM 构造器，只读、不进文档 */
export function chipWidget(chip: Chip, marginLeft: number): () => HTMLElement {
  return () => {
    const span = document.createElement('span');
    span.className = takeChipClass(chip);
    span.style.marginLeft = `${marginLeft}px`;
    span.textContent = chip.text;
    if (chip.title) span.title = chip.title;
    /** 循环态：把所在格与环写进 data 属性，编辑器 hover / 点击时据此定位，无需反查文档位置 */
    if (chip.cell) span.dataset.cell = chip.cell;
    if (chip.cycle) span.dataset.cycle = chip.cycle.cells.join(' ');
    return span;
  };
}

/** 单元格展示态的值 widget：只读、不可聚焦，光标只能落在（被隐藏的）公式原文上 */
export function cellValueWidget(chip: Chip): () => HTMLElement {
  return () => {
    const span = chipWidget(chip, 0)();
    span.contentEditable = 'false';
    /** 带类型标记，mousedown 据此识别「点的是公式格的结果」 */
    span.dataset.kind = chip.kind;
    return span;
  };
}

/**
 * 单元格编辑态的结果 widget（公式行尾）：带 data-kind=result，样式据此右浮动到单元格内侧；
 * 外边距交给样式表，不写内联值
 */
export function cellResultWidget(chip: Chip): () => HTMLElement {
  return () => {
    const span = chipWidget(chip, 0)();
    span.contentEditable = 'false';
    span.dataset.kind = 'result';
    return span;
  };
}

/** 段落内各个换行的位置：文本里的 \n（软换行）以及 hardbreak 节点 */
export function lineBreakPositions(paragraph: Node, contentStart: number): number[] {
  const positions: number[] = [];
  let pos = contentStart;
  paragraph.forEach((child) => {
    if (child.isText) {
      const text = child.text ?? '';
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) positions.push(pos + i);
    } else if (child.type.name === 'hardbreak') {
      positions.push(pos);
    }
    pos += child.nodeSize;
  });
  return positions;
}

/** 词元类型 → 高亮 class；空白与无法识别的字符不着色 */
const TOKEN_CLASS: Partial<Record<Token['type'], string>> = {
  NUMBER: 'nc-tok-number',
  IDENTIFIER: 'nc-tok-var',
  RANGE: 'nc-tok-var',
  OPERATOR: 'nc-tok-op',
  PERCENT: 'nc-tok-op',
  UNIT: 'nc-tok-unit',
  TO: 'nc-tok-kw',
  LPAREN: 'nc-tok-paren',
  RPAREN: 'nc-tok-paren',
  COMMA: 'nc-tok-paren',
};

/** 与引擎一致的赋值行形态：变量名 = 表达式 */
const ASSIGNMENT_RE = /^([a-zA-Z0-9_一-龥]+)(\s*=\s*)(.+)$/;
/** 数学函数名，函数调用染成关键字色 */
const FUNCTION_NAMES = new Set<string>([
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'log',
  'ln',
  'sqrt',
  'abs',
  'exp',
  'pow',
  'min',
  'max',
  'round',
  'floor',
  'ceil',
  'cbrt',
]);

/**
 * 单行文本的语法高亮范围：注释整行、赋值行拆成「变量名 / = / 表达式」、其余按表达式词元化。
 * 词法分析失败（半截表达式）时整行不着色，等待用户继续输入
 */
function highlightLine(line: string): Array<{ from: number; to: number; cls: string }> {
  const comment = line.indexOf('//');
  if (comment === 0) return [{ from: 0, to: line.length, cls: 'nc-tok-comment' }];

  const ranges: Array<{ from: number; to: number; cls: string }> = [];
  let offset = 0;
  const assignment = ASSIGNMENT_RE.exec(line);
  if (assignment) {
    offset = line.indexOf(assignment[3]!);
    ranges.push({ from: 0, to: assignment[1]!.length, cls: 'nc-tok-var' });
    ranges.push({ from: assignment[1]!.length, to: offset, cls: 'nc-tok-assign' });
  }

  let tokens: Token[];
  try {
    /** 精度后缀不是表达式的一部分，词法分析前剥掉，单独按关键字色标注 */
    const { formula, precision } = splitPrecisionSuffix(line.slice(offset));
    tokens = tokenize(formula);
    if (precision !== undefined) {
      ranges.push({ from: offset + formula.length, to: line.length, cls: 'nc-tok-kw' });
    }
  } catch {
    return ranges;
  }
  for (const token of tokens) {
    const cls = TOKEN_CLASS[token.type];
    if (!cls) continue;
    const isCall =
      token.type === 'IDENTIFIER' &&
      FUNCTION_NAMES.has(token.value.toLowerCase()) &&
      /^\s*\(/.test(line.slice(offset + token.pos + token.value.length));
    ranges.push({
      from: offset + token.pos,
      to: offset + token.pos + token.value.length,
      cls: isCall ? 'nc-tok-kw' : cls,
    });
  }
  return ranges;
}

/** 行内 class 范围（文档坐标） */
export interface ClassRange {
  from: number;
  to: number;
  cls: string;
}

/**
 * 段落内的语法高亮范围。按 hardbreak 把段落切成行，在「文本节点序」上定位每个范围，
 * 范围不会跨越 hardbreak，但可能跨多个文本节点（如行内含强调标记），用字符偏移映射
 */
export function syntaxRanges(node: Node, contentStart: number): ClassRange[] {
  const decorations: ClassRange[] = [];
  /** 行内文本节点的文档位置与长度，用于把行内字符偏移映射回文档位置 */
  const textNodes: Array<{ pos: number; length: number }> = [];
  let line = '';
  let cursor = 0;
  /** 当前行开始处的文档位置 */
  let lineStart = contentStart;

  const pushRange = (range: { from: number; to: number; cls: string }, base: number): void => {
    const from = base + range.from;
    const to = base + range.to;
    /** 拆到各文本节点内，装饰器不能跨越内联节点边界 */
    for (const tn of textNodes) {
      const s = Math.max(from, tn.pos);
      const e = Math.min(to, tn.pos + tn.length);
      if (s < e) decorations.push({ from: s, to: e, cls: range.cls });
    }
  };

  const flushLine = (): void => {
    if (line) {
      for (const range of highlightLine(line)) pushRange(range, lineStart);
    }
    line = '';
    textNodes.length = 0;
  };

  node.forEach((child) => {
    if (child.type.name === 'hardbreak') {
      flushLine();
      cursor += 1;
      lineStart = contentStart + cursor;
      return;
    }
    /** 文本可能嵌套在强调等标记里：叶子文本节点直接收集，容器节点用 descendants 收集 */
    if (child.isText && child.text) {
      textNodes.push({ pos: contentStart + cursor, length: child.text.length });
      line += child.text;
    } else {
      child.descendants((desc, descOffset) => {
        if (desc.isText && desc.text) {
          textNodes.push({ pos: contentStart + cursor + descOffset, length: desc.text.length });
          line += desc.text;
        }
      });
    }
    cursor += child.nodeSize;
  });
  flushLine();
  return decorations;
}

/** 行尾 chip（块内相对坐标）：位置、正文渲染宽度、是否挂在换行符上 */
export interface RelativeChip {
  pos: number;
  chip: Chip;
  /** 本行正文的渲染宽度（对齐前） */
  textWidth: number;
  /** 对齐后 chip 的左边距，由 assignMargins 写入 */
  width: number;
  /** 是否挂在换行符位置（否则挂在段落末尾） */
  anchored: boolean;
}

/** 块内装饰器（相对块起始位置）：行内 class 范围，或 widget（展示态的单元格值 / 编辑态的结果） */
export type RelativeDecoration =
  | { from: number; to: number; cls: string }
  | { pos: number; chip: Chip; kind: 'value' | 'result' | 'chip' };

/** 一个顶层块的装饰器缓存内容 */
export interface BlockDecorations {
  /** 块内语法高亮 / 单元格装饰器，相对块起始位置 */
  decorations: RelativeDecoration[];
  /** 块内各行的行尾 chip；表格与其他块为空数组 */
  chips: RelativeChip[];
}

/** 段落块：语法高亮 + 每行结果 chip（需要测量行宽） */
export function paragraphBlock(
  node: Node,
  nodeLines: string[],
  results: CalculationResult[],
  startLine: number,
  measure: (text: string) => number,
  t: Translate,
): BlockDecorations {
  const breaks = lineBreakPositions(node, 1);
  const lineCount = Math.min(nodeLines.length, breaks.length + 1);
  const decorations: RelativeDecoration[] = [...syntaxRanges(node, 1)];
  const chips: RelativeChip[] = [];
  for (let k = 0; k < lineCount; k++) {
    const chip = lineChip(results[startLine + k], t, `line:${startLine + k}`);
    if (!chip) continue;
    const anchored = k < breaks.length;
    chips.push({
      pos: anchored ? breaks[k]! : 1 + node.content.size,
      chip,
      textWidth: measure(nodeLines[k] ?? ''),
      width: 0,
      anchored,
    });
  }
  return { decorations, chips };
}

/** 单元格段落内容的起始相对位置（跳过行节点、单元格节点、段落节点的三个开标签） */
const CELL_CONTENT_BASE = 4;

/**
 * 表格块：公式格在光标所在格显示「= 值」chip，其余格隐藏公式原文只显示值。
 * 结果行与表格行一一对应（含表头行）；没有结果（尚未计算）时不产生任何装饰器
 */
export function tableBlock(node: Node, table: TableResult | undefined, editing: boolean, from: number, t: Translate) {
  const decorations: RelativeDecoration[] = [];
  if (!table) return { decorations, chips: [] } satisfies BlockDecorations;
  node.forEach((row, rowOffset, rowIndex) => {
    row.forEach((cell, cellOffset, colIndex) => {
      const contentStart = CELL_CONTENT_BASE + rowOffset + cellOffset;
      const contentSize = cell.firstChild?.content.size ?? 0;
      const contentEnd = contentStart + contentSize;
      const isEditing = editing && from >= contentStart && from <= contentEnd;
      const chip = cellChip(
        table.rows[rowIndex]?.[colIndex],
        isEditing,
        table.name,
        t,
        cellKey(table.name, `${columnLabel(colIndex)}${rowIndex + 1}`),
      );
      if (!chip) return;
      if (!isEditing) {
        /** 展示态：公式原文隐藏，只留结果 */
        if (contentSize > 0) decorations.push({ from: contentStart, to: contentEnd, cls: 'nc-cell-source' });
        decorations.push({ pos: contentStart, chip, kind: 'value' });
        return;
      }
      decorations.push({ pos: contentEnd, chip, kind: 'result' });
    });
  });
  return { decorations, chips: [] } satisfies BlockDecorations;
}

/** 环上各格在表格块内的节点范围（相对块起始位置，与 tableBlock 的相对坐标约定一致） */
export interface CycleCellRange {
  from: number;
  to: number;
  /** 是否为当前 hover / 锁定的那一格 */
  source: boolean;
}

/**
 * 一组全局键落在某张表里的格：按全局键匹配表格块的单元格节点，键跨表时只返回本表的部分。
 * 循环高亮与上游高亮共用
 * @param sourceCell 当前的来源格（循环 chip 所在格 / 光标所在公式格），命中时标为 source
 */
export function cellRangesOf(
  node: Node,
  tableName: string,
  cells: Iterable<string>,
  sourceCell: string | undefined,
): CycleCellRange[] {
  const members = new Set(cells);
  const prefix = `${tableName}!`;
  const ranges: CycleCellRange[] = [];
  node.forEach((row, rowOffset, rowIndex) => {
    row.forEach((cell, cellOffset, colIndex) => {
      const key = `${prefix}${columnLabel(colIndex)}${rowIndex + 1}`;
      if (!members.has(key)) return;
      /** forEach 的偏移分别相对表格 / 行的内容起点，块起始位置还要加上表格与行两个开标签 */
      const from = 2 + rowOffset + cellOffset;
      ranges.push({ from, to: from + cell.nodeSize, source: key === sourceCell });
    });
  });
  return ranges;
}

/** 循环引用环落在某张表里的格（cellRangesOf 的循环用法） */
export function cycleCellRanges(node: Node, tableName: string, cycle: CellCycle, sourceCell: string): CycleCellRange[] {
  return cellRangesOf(node, tableName, cycle.cells, sourceCell);
}

/**
 * 把一组格的节点范围平移成带 class 的节点装饰器
 * @param sourceCls 来源格额外追加的 class
 */
export function applyCellRanges(
  target: Decoration[],
  ranges: CycleCellRange[],
  base: number,
  cls: string,
  sourceCls: string,
): void {
  for (const range of ranges) {
    target.push(
      Decoration.node(range.from + base, range.to + base, { class: range.source ? `${cls} ${sourceCls}` : cls }),
    );
  }
}

/** 把环上各格的节点范围平移成带 class 的节点装饰器：环成员 `nc-cycle-ring`，当前格另加 `nc-cycle-ring-source` */
export function applyCycleRing(target: Decoration[], ranges: CycleCellRange[], base: number): void {
  applyCellRanges(target, ranges, base, 'nc-cycle-ring', 'nc-cycle-ring-source');
}

/** 把块内相对装饰器平移成文档坐标的装饰器 */
export function applyRelative(target: Decoration[], items: RelativeDecoration[], base: number): void {
  for (const item of items) {
    if ('pos' in item) {
      const widget =
        item.kind === 'value'
          ? cellValueWidget(item.chip)
          : item.kind === 'result'
            ? cellResultWidget(item.chip)
            : chipWidget(item.chip, BASE_MARGIN);
      /**
       * 展示态的值 widget 挂在内容起点，side:1 让它排在落在起点的光标之后（公式原文隐藏，光标在它前面）；
       * 编辑态的结果 widget 挂在内容末尾，side:-1 让它排在公式末尾的光标之前，浏览器才不会把光标画到它右边
       */
      const spec =
        item.kind === 'value'
          ? { side: 1, ignoreSelection: true }
          : item.kind === 'result'
            ? { side: -1, ignoreSelection: true }
            : { side: -1 };
      target.push(Decoration.widget(item.pos + base, widget, spec));
    } else {
      target.push(Decoration.inline(item.from + base, item.to + base, { class: item.cls }));
    }
  }
}

/**
 * 同组对齐：相邻有结果的行归为一组，chip 的左边缘对齐到「组内最长行 + 基础间距」；
 * 行宽差超过阈值的相邻行视为不同组（避免一行超长把整组推远）
 */
export function assignMargins(seq: Array<RelativeChip | null>, threshold: number): void {
  let group: RelativeChip[] = [];
  const flush = () => {
    const max = Math.max(...group.map((item) => item.textWidth));
    for (const item of group) item.width = max - item.textWidth + BASE_MARGIN;
    group = [];
  };
  for (const item of seq) {
    if (!item) {
      flush();
      continue;
    }
    const last = group.at(-1);
    if (last && Math.abs(item.textWidth - last.textWidth) > threshold) flush();
    group.push(item);
  }
  flush();
}

/** 把对齐后的行尾 chip 写成装饰器：挂在换行上的用节点装饰器交给换行节点视图绘制，否则是行尾 widget */
export function applyChips(target: Decoration[], seq: Array<RelativeChip | null>, base: number): void {
  for (const item of seq) {
    if (!item) continue;
    const pos = item.pos + base;
    if (item.anchored) {
      target.push(Decoration.node(pos, pos + 1, {}, { chip: item.chip, margin: item.width }));
    } else {
      target.push(Decoration.widget(pos, chipWidget(item.chip, item.width), { side: -1 }));
    }
  }
}

/** 装饰器集合要求按文档位置有序，否则树结构会错乱 */
export function sortDecorations(decorations: Decoration[]): void {
  decorations.sort((a, b) => a.from - b.from || a.to - b.to);
}
