import { getUnitNames } from '../units/definitions';
import { MATH_FUNCTIONS } from '../functions';

/** Token 类型 */
export type TokenType =
  | 'NUMBER'
  | 'IDENTIFIER'
  | 'OPERATOR'
  | 'PERCENT'
  | 'UNIT'
  | 'TO'
  | 'LPAREN'
  | 'RPAREN'
  | 'COMMA'
  | 'RANGE'
  | 'EOF';

/** 标识符字符：字母、数字、下划线、中文 */
const IDENT_CHAR_RE = /[a-zA-Z0-9_一-龥]/;
/** 标识符起始字符 */
const IDENT_START_RE = /[a-zA-Z_一-龥]/;

/**
 * 从 pos 起读取一个标识符，读不到返回 null
 */
function readIdent(expression: string, pos: number): { value: string; end: number } | null {
  if (pos >= expression.length || !IDENT_START_RE.test(expression[pos]!)) return null;
  let end = pos + 1;
  while (end < expression.length && IDENT_CHAR_RE.test(expression[end]!)) end++;
  return { value: expression.slice(pos, end), end };
}

/**
 * `word` 已作为一个标识符读出，若其后紧跟 `.` 和另一个标识符，则合并为成员引用 `word.name`。
 * 紧跟 `.` 但后面不是标识符（如 `1.to`）时不合并，交给后续逻辑
 */
function matchMember(expression: string, pos: number, word: string): { value: string; end: number } | null {
  if (expression[pos] !== '.') return null;
  const member = readIdent(expression, pos + 1);
  if (!member) return null;
  return { value: `${word}.${member.value}`, end: member.end };
}

/** 单元格地址 `B2` 或整列 `A`（无行号） */
const CELL_OR_COLUMN_RE = /^[A-Za-z]+[0-9]*$/;

/** 地址里的行号部分，整列写法返回空串 */
function rowPart(address: string): string {
  return address.replace(/^[A-Za-z]+/, '');
}

/**
 * `word` 已作为单元格引用读出，若其后紧跟 `:地址`，则合并为区域引用 `B2:B5` / `表名.A:A`。
 * 冒号两侧必须都是地址；整列写法（无行号）只允许两侧都是整列（`A:A`、`A:C`），
 * 避免 `x:` 之类普通写法被误吞
 */
function matchRange(expression: string, pos: number, word: string): { value: string; end: number } | null {
  if (expression[pos] !== ':') return null;
  const head = word.slice(word.lastIndexOf('.') + 1);
  const tail = readIdent(expression, pos + 1);
  if (!tail || !CELL_OR_COLUMN_RE.test(head) || !CELL_OR_COLUMN_RE.test(tail.value)) return null;
  if (!rowPart(head) && rowPart(tail.value)) return null;
  return { value: `${word}:${tail.value}`, end: tail.end };
}

/** Token */
export interface Token {
  type: TokenType;
  /** 字面值 */
  value: string;
  /** 在表达式中的位置 */
  pos: number;
}

/** 单位名集合（缓存） */
let cachedUnitNames: string[] | null = null;

function getUnitNamesCached(): string[] {
  if (!cachedUnitNames) {
    cachedUnitNames = getUnitNames();
  }
  return cachedUnitNames;
}

/** 字母 + 数字的词是单元格引用（如 M2、CM2）；仅紧跟在数字后才按单位解析（如 3m2 = 平方米） */
const CELL_LIKE_RE = /^[A-Za-z]+[0-9]+$/;

/** 最大 token 数量限制（防止超长表达式 DoS） */
const MAX_TOKENS = 500;

/** 将表达式字符串转换为 Token 流 */
export function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  const unitNames = getUnitNamesCached();
  const funcNames = Object.keys(MATH_FUNCTIONS);
  let pos = 0;

  while (pos < expression.length) {
    /** 跳过空白 */
    if (/\s/.test(expression[pos]!)) {
      pos++;
      continue;
    }

    const char = expression[pos]!;

    /** 数字字面量 */
    if (/[0-9]/.test(char) || (char === '.' && pos + 1 < expression.length && /[0-9]/.test(expression[pos + 1]!))) {
      const start = pos;
      let hasDot = false;
      while (pos < expression.length && (/[0-9]/.test(expression[pos]!) || (expression[pos] === '.' && !hasDot))) {
        if (expression[pos] === '.') hasDot = true;
        pos++;
      }
      tokens.push({ type: 'NUMBER', value: expression.slice(start, pos), pos: start });
      continue;
    }

    /** 引用前缀 `@名字` / `@对象.名字`：与普通标识符同为变量，只把 `@` 吃掉 */
    if (char === '@') {
      const ident = readIdent(expression, pos + 1);
      if (!ident) throw new Error(`'@' 后应该是名字，在位置 ${pos + 1}`);
      const start = pos + 1;
      pos = ident.end;
      const member = matchMember(expression, pos, ident.value);
      const qualified = member ?? { value: ident.value, end: pos };
      const range = matchRange(expression, qualified.end, qualified.value);
      pos = range?.end ?? qualified.end;
      tokens.push({ type: range ? 'RANGE' : 'IDENTIFIER', value: range?.value ?? qualified.value, pos: start });
      continue;
    }

    /** 标识符（变量名、函数名、常量）或单位 */
    if (IDENT_START_RE.test(char)) {
      const start = pos;
      const ident = readIdent(expression, pos)!;
      pos = ident.end;
      const word = ident.value;

      /** 成员引用 `对象.名字`（如表格的 `销售表.B2`）：作为一个带命名空间的变量，优先于单位/to 判断 */
      const member = matchMember(expression, pos, word);
      if (member) {
        const range = matchRange(expression, member.end, member.value);
        pos = range?.end ?? member.end;
        tokens.push({ type: range ? 'RANGE' : 'IDENTIFIER', value: range?.value ?? member.value, pos: start });
        continue;
      }

      /** 本表区域 `B2:B5` / 整列 `A:A`：与带表名的区域同为 RANGE token */
      const range = matchRange(expression, pos, word);
      if (range) {
        pos = range.end;
        tokens.push({ type: 'RANGE', value: range.value, pos: start });
        continue;
      }

      /** 检查后面是否紧跟单位（数字后的标识符优先识别为单位） */
      if (tokens.length > 0 && tokens[tokens.length - 1]!.type === 'NUMBER') {
        const unitMatch = unitNames.find((u) => u.toLowerCase() === word.toLowerCase());
        if (unitMatch) {
          tokens.push({ type: 'UNIT', value: unitMatch, pos: start });
          continue;
        }
      }

      /** 不是函数名也不是常量的标识符，检查是否为 to 关键字 */
      if (word === 'to' || word === 'TO' || word === 'To') {
        tokens.push({ type: 'TO', value: 'to', pos: start });
        continue;
      }

      /** 不是函数名也不是常量的标识符，检查是否为单位（单独出现的单位名） */
      const isFunc = funcNames.includes(word);
      /** `to` 之后一定是单位（如 `10 km2 to m2`），其他位置字母 + 数字的词留给单元格引用 */
      const afterTo = tokens[tokens.length - 1]?.type === 'TO';
      if (!isFunc && (afterTo || !CELL_LIKE_RE.test(word))) {
        const unitMatch = unitNames.find((u) => u.toLowerCase() === word.toLowerCase());
        if (unitMatch) {
          tokens.push({ type: 'UNIT', value: unitMatch, pos: start });
          continue;
        }
      }

      tokens.push({ type: 'IDENTIFIER', value: word, pos: start });
      continue;
    }

    /** 百分号 */
    if (char === '%') {
      tokens.push({ type: 'PERCENT', value: '%', pos });
      pos++;
      continue;
    }

    /** 运算符 */
    if (char === '+' || char === '-' || char === '*' || char === '/' || char === '^') {
      tokens.push({ type: 'OPERATOR', value: char, pos });
      pos++;
      continue;
    }

    /** 括号 */
    if (char === '(') {
      tokens.push({ type: 'LPAREN', value: '(', pos });
      pos++;
      continue;
    }
    if (char === ')') {
      tokens.push({ type: 'RPAREN', value: ')', pos });
      pos++;
      continue;
    }

    /** 逗号 */
    if (char === ',') {
      tokens.push({ type: 'COMMA', value: ',', pos });
      pos++;
      continue;
    }

    /** 无法识别的字符 */
    throw new Error(`无法识别的字符「${char}」（第 ${pos + 1} 个字符处）`);
  }

  if (tokens.length > MAX_TOKENS) {
    throw new Error(`表达式过于复杂，最多支持 ${MAX_TOKENS} 个 token`);
  }

  tokens.push({ type: 'EOF', value: '', pos });
  return tokens;
}
