import type { TableResult } from './tableCalculator';

/** 定义计算结果的类型 */
export interface CalculationResult {
  type:
    | 'normal'
    | 'title'
    | 'subtitle'
    | 'empty'
    | 'comment'
    | 'error'
    | 'assignment'
    | 'expression'
    | 'equation'
    | 'unitConversion'
    | 'table';
  content: string;
  result?: string;
  error?: string;
  /** 结果为有限数值时的原值（未格式化），供展示层比较前后变化；赋值行与表达式行有 */
  numeric?: number;
  /** 表格整体求值结果，仅挂在表格末行的结果上（当 type === 'table' 时） */
  table?: TableResult;
  /** 表示计算结果是否在误差范围内,为 false 表示超出了误差范围，也就是不正确 */
  isCorrect?: boolean;
  /** 是否是简单的赋值语句，例如 `a = 10` */
  isSimpleAssignment?: boolean;
  isLargeNumber?: boolean;
  formattedNumber?: string;
  highlightedContent?: Array<{ text: string; isNumber: boolean }>;
}

/** 定义行变化的类型 */
export interface TextDiff {
  type: 'insert' | 'delete' | 'modify' | 'none';
  lineIndex: number;
  content?: string;
}

/** 定义计算器配置 */
export interface CalculatorConfig {
  precision: number;
  showPrecision: number;
}

/** 行类型 */
export type LineType =
  | 'empty'
  | 'comment'
  | 'title'
  | 'subtitle'
  | 'assignment'
  | 'expression'
  | 'unitConversion'
  | 'equation'
  | 'normal';

/** 语法高亮部分 */
export interface HighlightedPart {
  text: string;
  type: 'text' | 'number' | 'variable' | 'operator' | 'function';
}

/** 解析后的行 */
export interface ParsedLine {
  type: LineType;
  content: string;
  varName?: string;
  expression?: string;
  targetUnit?: string;
}

/** 光标位置 */
export interface CursorPosition {
  lineIndex: number;
  offset: number;
}

/** 行渲染属性 */
export interface LineRenderProps {
  line: string;
  result: CalculationResult;
  lineIndex: number;
  isFocused: boolean;
  showResult: boolean;
}
