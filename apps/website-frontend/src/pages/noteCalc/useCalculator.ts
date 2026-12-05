/**
 * 计算笔记的计算层：行级表达式 + 表格公式统一求值
 *
 * ## 驱动方式（对外契约）
 * - `calculateAll(content)`：全文入口，签名与返回结构保持不变，任何增量路径失败都回退到它
 * - `updateTableCell(table, cell, raw)`：单格原文直达更新。适用：只改了某个单元格的文本、表格行列数不变。
 *   跳过全文解析，直接改该格节点的 raw，由响应式依赖决定重算范围；
 *   节点键为 `表名!B2`（见 tableCalculator 的 `cellKey`）
 * - `refreshTableShape(table, rows)`：表格增删行列后的直达重建。适用：某张表的行列数变了，但表的位置（首行行号）
 *   和其他表都没动。只重建该表的登记与求值上下文，其他表不动
 * - `tableRegistry`：最近一次 calculateAll 的全文表格登记表，用于查表名、位置、行列数
 *
 * ## fallback 约定
 * 直达 API 找不到表 / 越界 / 行号对不上时返回 false，**调用方必须改走 `calculateAll`**，
 * 不能当作成功。表位置变化（上方增删行）、表改名、多表同时变化一律直接走 `calculateAll`
 */
import { reactive, ref } from 'vue';
import {
  tokenize,
  Parser,
  evalAST,
  formatEvalResult,
  isUnitValue,
  type EvalResult,
  type Scope,
} from '@tsfullstack/note-calc-engine';
import type { CalculationResult, CalculatorConfig, TextDiff } from './types';
import {
  parseTable,
  calculateTable,
  collectTables,
  createEvalContext,
  createInlineRefScope,
  buildDependencyIndex,
  formulaUpstream,
  reconcileTable,
  newPass,
  syncCell,
  profileOf,
  type PassProfile,
  splitPrecisionSuffix,
  formatWithPrecision,
  cellKey,
  parseCellReference,
  columnNumber,
  type DependencyIndex,
  type TableEvalContext,
  type TableRegistry,
  type TableRef,
} from './tableCalculator';

/**
 * 计算器 Hook
 * @param initialConfig 初始配置
 * @returns 计算器相关的状态和方法
 */
export function useCalculator(initialConfig: CalculatorConfig) {
  /** 状态 */
  const config = reactive<CalculatorConfig>({
    precision: initialConfig.precision,
    showPrecision: initialConfig.showPrecision,
  });

  const variables = reactive<Scope>({});
  /** Vue reactive 不追踪 Set/Map 内部变更，必须整体赋值触发更新（= new Set()） */
  const dependencyGraph = reactive<Record<string, Set<number>>>({});
  const lineToVars = reactive<Record<number, Set<string>>>({});
  const lineResults = reactive<Record<number, CalculationResult>>({});
  const lineDefinedVars = reactive<Record<number, string>>({});

  /** 全文表格登记表与共享求值上下文，每次全量计算时重建 */
  let tableRegistry: TableRegistry = { tables: [], byName: new Map() };
  /**
   * 最近一次全文计算得到的、按行索引的结果数组（`results[i]` 即第 i 行的结果）。
   * 直达更新（updateTableCell / refreshTableShape）会就地替换其中首行条目的 `table`，
   * 引用本身保持不变，装饰层据 `table` 引用变化判定该表缓存失效
   */
  let lastResults: CalculationResult[] = [];
  let tableEvalContext: TableEvalContext = createEvalContext(tableRegistry, config.showPrecision);

  /** 添加任务队列和执行状态 */
  const calculationQueue = ref<Array<() => Promise<CalculationResult[]>>>([]);
  const isCalculating = ref(false);

  /**
   * 更新配置
   */
  function updateConfig(newConfig: CalculatorConfig): void {
    config.precision = newConfig.precision;
    config.showPrecision = newConfig.showPrecision;
  }

  /**
   * 格式化结果为可显示的字符串
   */
  function formatResult(result: EvalResult): string {
    return formatEvalResult(result, config.showPrecision);
  }

  /**
   * 格式化大数字，添加千位分隔符
   */
  function formatLargeNumber(num: number | string): string {
    /** 如果是字符串，尝试转换为数字 */
    const numValue = typeof num === 'string' ? Number.parseFloat(num) : num;

    /** 如果不是有效数字，返回原始值 */
    if (isNaN(numValue)) return String(num);

    /** 如果是大数字（超过1000），使用千位分隔符格式化 */
    if (Math.abs(numValue) >= 1000) {
      return numValue.toLocaleString('zh-CN');
    }

    /** 否则返回原始数字 */
    return String(numValue);
  }

  /**
   * 高亮文本中的数字
   */
  function highlightSyntax(text: string): Array<{ text: string; isNumber: boolean }> {
    const parts: Array<{ text: string; isNumber: boolean }> = [];
    let lastIndex = 0;

    /** 高亮数字 */
    const numberRegex = /\b\d+\.?\d*\b/g;
    let match: RegExpExecArray | null;

    /** 创建一个临时字符串以保存正则表达式匹配结果 */
    const tempText = text.toString();

    while ((match = numberRegex.exec(tempText)) !== null) {
      if (match.index > lastIndex) {
        /** 添加数字前的文本 */
        parts.push({
          text: tempText.substring(lastIndex, match.index),
          isNumber: false,
        });
      }
      /** 添加高亮的数字 */
      parts.push({
        text: match[0],
        isNumber: true,
      });
      lastIndex = match.index + match[0].length;
    }

    /** 添加剩余的文本 */
    if (lastIndex < tempText.length) {
      parts.push({
        text: tempText.substring(lastIndex),
        isNumber: false,
      });
    }

    /** 如果没有匹配到任何内容，返回原始文本 */
    if (parts.length === 0) {
      parts.push({
        text: text,
        isNumber: false,
      });
    }

    return parts;
  }

  /**
   * 计算表达式
   */
  function evalExpression(expression: string, lineIndex?: number): EvalResult {
    const tokens = tokenize(expression);
    const ast = Parser.parse(tokens);
    /** 含 `@表格引用` 的行在作用域代理中求值，引用由代理按需求值 */
    const scope =
      lineIndex !== undefined && expression.includes('@')
        ? createInlineRefScope(tableEvalContext, variables)
        : variables;
    return evalAST(ast, scope);
  }

  /**
   * 求值一行表达式并格式化展示文本：末尾精度后缀（`.2f`）只影响展示，
   * 赋值行存入变量的仍是未舍入的原值
   */
  function evalLine(
    expression: string,
    lineIndex: number,
  ): { result: EvalResult; text: string; numeric: number | undefined } {
    const { formula, precision } = splitPrecisionSuffix(expression);
    const result = evalExpression(formula, lineIndex);
    const numeric = typeof result === 'number' && Number.isFinite(result) ? result : undefined;
    return { result, text: formatWithPrecision(result, precision, config.showPrecision), numeric };
  }

  /** 文本是否为语法完整的表达式（只检查 parse，不求值） */
  function isExpression(text: string): boolean {
    try {
      Parser.parse(tokenize(text));
      return true;
    } catch {
      return false;
    }
  }

  /** 错误对象 → 展示用文本（去掉 Error: 前缀） */
  function errorText(e: unknown): string {
    return (e instanceof Error ? e.message : String(e)).replace(/^Error:\s*/, '');
  }

  /** 将 eval 结果安全转为数字，非数值返回 NaN */
  function toNumber(result: EvalResult): number {
    if (isUnitValue(result)) return result.value;
    return typeof result === 'number' ? result : Number.NaN;
  }

  /**
   * 提取表达式中的变量
   * 修复：使用与paserSafeExpression相同的词元化方法
   */
  function extractVariables(expression: string): Set<string> {
    const vars = new Set<string>();
    const varNameSet = new Set(Object.keys(variables));

    /** 使用与paserSafeExpression相同的词元化方法 */
    let currentToken = '';

    /** 遍历表达式的每个字符 */
    for (let i = 0; i <= expression.length; i++) {
      const char = i < expression.length ? expression[i] : '';

      /** 如果是字母、数字、下划线或中文，可能是变量名的一部分 */
      if (/[a-zA-Z0-9_\u4e00-\u9fa5]/.test(char || '')) {
        currentToken += char;
      } else {
        /** 如果当前有词元，检查是否是变量名 */
        if (currentToken) {
          if (varNameSet.has(currentToken)) {
            vars.add(currentToken);
          }
          currentToken = '';
        }
      }
    }

    return vars;
  }

  /**
   * 更新依赖图
   */
  function updateDependencyGraph(lineIndex: number, usedVars: Set<string>): void {
    /** 清除该行之前的依赖关系 */
    if (lineToVars[lineIndex]) {
      for (const varName of lineToVars[lineIndex]) {
        dependencyGraph[varName]?.delete(lineIndex);
      }
    }

    /** 更新该行使用的变量 */
    lineToVars[lineIndex] = usedVars;

    /** 更新依赖图 */
    for (const varName of usedVars) {
      if (!dependencyGraph[varName]) {
        dependencyGraph[varName] = new Set<number>();
      }
      dependencyGraph[varName].add(lineIndex);
    }
  }

  /**
   * 获取依赖于指定变量的所有行
   */
  function getDependentLines(varName: string): Set<number> {
    const dependentLines = new Set<number>();

    if (dependencyGraph[varName]) {
      for (const lineIndex of dependencyGraph[varName]) {
        dependentLines.add(lineIndex);

        /** 如果这一行定义了新变量，递归查找依赖于这个新变量的行 */
        const definedVar = lineDefinedVars[lineIndex];
        if (definedVar) {
          const nestedDependents = getDependentLines(definedVar);
          for (const line of nestedDependents) {
            dependentLines.add(line);
          }
        }
      }
    }

    return dependentLines;
  }

  /**
   * 计算单行
   */
  function calculateLine(line: string, lineIndex: number): CalculationResult {
    /** 处理标题 */
    if (line.startsWith('# ')) {
      return {
        type: 'title',
        content: line.substring(2),
      };
    }

    if (line.startsWith('## ')) {
      return {
        type: 'subtitle',
        content: line.substring(3),
      };
    }

    /** 处理空行 */
    if (line.trim() === '') {
      return {
        type: 'empty',
        content: '',
      };
    }

    /** 处理注释 */
    if (line.startsWith('//')) {
      return {
        type: 'comment',
        content: line,
      };
    }

    /** 首先尝试识别变量赋值（允许等号前有空格） */
    const assignmentMatch = line.match(/^([a-zA-Z0-9_\u4e00-\u9fa5]+)\s*=\s*(.+)$/);
    if (assignmentMatch) {
      const varName = assignmentMatch[1]?.trim() ?? '';
      const expression = assignmentMatch[2]?.trim() || '';

      /** 检查右侧是否是一个表达式而不是等式验证 */
      /** 如果右侧不包含等号，则视为变量赋值 */
      if (!expression.includes('=')) {
        try {
          /** 提取表达式中使用的变量 */
          const usedVars = extractVariables(expression);
          updateDependencyGraph(lineIndex, usedVars);

          /** 记录该行定义的变量 */
          lineDefinedVars[lineIndex] = varName;

          /** 计算表达式（末尾精度后缀只影响展示） */
          const { result, text: resultDisplay, numeric } = evalLine(expression, lineIndex);

          /** 存储变量值 */
          variables[varName] = result;

          /** 检查是否是简单赋值（直接赋值一个数字） */
          const isSimpleAssignment = /^\s*\d+(\.\d+)?\s*$/.test(expression.trim());

          /** 如果是简单赋值，显示格式化的数字和变量类型 */
          const formattedNumber = formatLargeNumber(resultDisplay);
          return {
            type: 'assignment',
            content: line,
            result: resultDisplay,
            numeric,
            isLargeNumber: formattedNumber !== resultDisplay,
            formattedNumber: formattedNumber,
            isSimpleAssignment,
            highlightedContent: highlightSyntax(line),
          };
        } catch (e: unknown) {
          return {
            type: 'error',
            content: line,
            error: errorText(e),
            highlightedContent: highlightSyntax(line),
          };
        }
      }
    }

    /** 处理等号表达式（如 "1+2 = 3"） */
    const equalsMatch = line.match(/^(.+)=(.+)$/);
    if (equalsMatch) {
      const leftExpression = equalsMatch[1]?.trim() ?? '';
      const rightExpression = equalsMatch[2]?.trim() || '';

      /** 检查左侧是否是简单变量名，如果是，已经在上面处理过了 */
      if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]+$/.test(leftExpression)) {
        try {
          /** 提取左侧表达式中使用的变量 */
          const leftVars = extractVariables(leftExpression);
          updateDependencyGraph(lineIndex, leftVars);

          /** 计算左侧表达式 */
          const leftResult = evalExpression(leftExpression, lineIndex);
          const leftDisplay = formatResult(leftResult);

          /** 检查右侧是否是数值表达式 */
          const isRightNumeric = /^\s*\d+(\.\d+)?\s*$/.test(rightExpression);

          /** 如果右侧是数值，检查计算结果是否匹配 */
          if (isRightNumeric) {
            const rightValue = Number.parseFloat(rightExpression);
            const isCorrect = Math.abs(toNumber(leftResult) - rightValue) < 1e-10; // 允许小误差

            return {
              type: 'equation',
              content: line,
              result: leftDisplay,
              isCorrect,
              highlightedContent: highlightSyntax(line),
            };
          } else {
            /** 如果右侧不是简单数值，也计算它 */
            const rightVars = extractVariables(rightExpression);
            for (const v of rightVars) {
              leftVars.add(v);
            }
            updateDependencyGraph(lineIndex, leftVars);

            const rightResult = evalExpression(rightExpression, lineIndex);
            const isCorrect = Math.abs(toNumber(leftResult) - toNumber(rightResult)) < 1e-10; // 允许小误差

            return {
              type: 'equation',
              content: line,
              result: leftDisplay,
              isCorrect,
              highlightedContent: highlightSyntax(line),
            };
          }
        } catch (e: unknown) {
          /** 左侧不是合法表达式（如夹带表格引用的普通文字）即不是等式，按普通行处理 */
          if (!isExpression(leftExpression)) return { type: 'normal', content: line };
          return {
            type: 'error',
            content: line,
            error: errorText(e),
            highlightedContent: highlightSyntax(line),
          };
        }
      }
    }

    /** 处理普通表达式（含 to 单位转换，parser 原生支持） */
    try {
      /** 提取表达式中使用的变量 */
      const usedVars = extractVariables(line);
      updateDependencyGraph(lineIndex, usedVars);

      /** 计算表达式（末尾精度后缀只影响展示） */
      const { result, text: resultDisplay, numeric } = evalLine(line, lineIndex);

      const isConversion = /\bto\b/i.test(line) && isUnitValue(result);
      return {
        type: isConversion ? 'unitConversion' : 'expression',
        content: line,
        result: resultDisplay,
        numeric,
        highlightedContent: highlightSyntax(line),
      };
    } catch {
      /** 如果不是表达式，就原样返回 */
      return {
        type: 'normal',
        content: line,
      };
    }
  }

  /** 最近一次全文计算的行级统计：总行数与直接复用上轮结果的行数（表格行不计） */
  let lineStats = { total: 0, reused: 0 };

  /** 行内所有标识符（变量、函数名、中文变量都算），行级缓存用它找依赖 */
  const IDENTIFIER_RE = /[a-zA-Z_\u4e00-\u9fa5][a-zA-Z0-9_\u4e00-\u9fa5]*/g;

  /** 变量当前的快照文本：格式化失败（异常值）时退回 String，保证不出错 */
  function varSignature(value: EvalResult | undefined): string {
    try {
      return formatResult(value as EvalResult);
    } catch {
      return String(value);
    }
  }

  /** 上一轮全量计算的行结果与变量值快照：行级缓存的数据源，每次全量开始时拍一份 */
  let previousLineResults: Record<number, CalculationResult> = {};
  let previousVarValues: Scope = {};

  /**
   * 行级结果缓存：普通行的结果只依赖行文本 + 它用到的变量值。
   * 行文本相同、不是赋值行（不改环境）、不含 `@` 表格引用、且行内每个标识符对应的变量值都没变
   * （含「上轮有、本轮没了」）时，直接复用上一轮的结果对象；否则走 calculateLine
   */
  function cachedLineResult(line: string, i: number): CalculationResult {
    lineStats.total++;
    const previous = previousLineResults[i];
    if (
      previous &&
      previous.type !== 'assignment' &&
      previous.type !== 'table' &&
      previous.content === line &&
      !line.includes('@')
    ) {
      let hit = true;
      for (const token of line.match(IDENTIFIER_RE) ?? []) {
        if (varSignature(variables[token]) !== varSignature(previousVarValues[token])) {
          hit = false;
          break;
        }
      }
      if (hit) {
        lineStats.reused++;
        return previous;
      }
    }
    return calculateLine(line, i);
  }

  /**
   * 计算第 i 行并追加到 results
   * 表格行作为整体求值，表格整体结果挂在首行；返回下一待处理行索引
   */
  async function pushLineResult(lines: string[], i: number, results: CalculationResult[]): Promise<number> {
    /** 防止卡死ui */
    if (i % 10 === 0) await delay(1);

    const table = parseTable(lines, i);
    if (table) {
      const ref = tableRegistry.tables.find((t) => t.startLine === i);
      const tableResult = ref ? calculateTable(ref, tableEvalContext) : undefined;
      for (let r = i; r < table.endIndex; r++) {
        const result: CalculationResult = { type: 'table', content: lines[r] ?? '' };
        if (r === i && tableResult) result.table = tableResult;
        results.push(result);
        lineResults[r] = result;
      }
      return table.endIndex;
    }

    const result = cachedLineResult(lines[i] ?? '', i);
    results.push(result);
    lineResults[i] = result;
    return i + 1;
  }

  /** 把某表最新的 TableResult 写回其首行的行结果（首行结果不存在时不动） */
  function writeBackTableResult(table: TableRef): void {
    const head = lineResults[table.startLine];
    if (!head || head.type !== 'table') return;
    head.table = calculateTable(table, tableEvalContext);
  }

  /**
   * 单格原文直达更新：跳过全文解析，只改该格原文并开启新一轮求值（结果按格惰性重算）；
   * 表格结构（行列数）不变时用。找不到表 / 越界 / 原文缺失返回 false，调用方须回退 calculateAll
   */
  function updateTableCell(tableName: string, cell: string, raw: string): boolean {
    const table = tableRegistry.byName.get(tableName);
    const ref = cell ? parseCellReference(cell) : null;
    const key = table && ref ? cellKey(table.name, `${ref.column}${ref.row}`) : null;
    if (!table || !ref || !key || !tableEvalContext.cells.has(key)) return false;
    const row = ref.row - 1;
    const col = columnNumber(ref.column);
    if (row < 0 || row >= table.rows.length || col < 0 || col >= (table.rows[0]?.length ?? 0)) return false;
    table.rows[row]![col] = raw;
    syncCell(tableEvalContext, key, raw);
    newPass(tableEvalContext, '单格编辑');
    writeBackTableResult(table);
    return true;
  }

  /**
   * 表格增删行列后重建该表的登记与求值上下文（其他表不动）。
   * 前提：表的首行行号不变；`rows` 为补齐成矩形的原始单元格文本（含表头行）。
   * 找不到表返回 false，调用方须回退 calculateAll
   */
  function refreshTableShape(tableName: string, rows: string[][]): boolean {
    const table = tableRegistry.byName.get(tableName);
    if (!table) return false;
    const cols = Math.max(0, ...rows.map((row) => row.length));
    table.rows = rows.map((row) => {
      const padded = [...row];
      while (padded.length < cols) padded.push('');
      return padded;
    });
    table.endIndex = table.startLine + table.rows.length + 1;
    reconcileTable(tableEvalContext, table);
    writeBackTableResult(table);
    return true;
  }

  /**
   * 处理计算队列
   */
  async function processCalculationQueue(): Promise<void> {
    if (isCalculating.value || calculationQueue.value.length === 0) {
      return;
    }

    isCalculating.value = true;
    try {
      /** 取出队列中的第一个任务并执行 */
      const task = calculationQueue.value.shift();
      if (task) {
        await task();
      }
    } catch {
      /** 队列任务执行错误，静默处理（单个任务失败不影响队列继续） */
    } finally {
      isCalculating.value = false;

      /** 如果队列中还有任务，继续处理 */
      if (calculationQueue.value.length > 0) {
        await processCalculationQueue();
      }
    }
  }

  /**
   * 添加计算任务到队列
   */
  function addCalculationTask(task: () => Promise<CalculationResult[]>): Promise<CalculationResult[]> {
    return new Promise((resolve, reject) => {
      /** 创建一个包装任务，执行完成后解析Promise */
      const wrappedTask = async () => {
        try {
          const results = await task();
          resolve(results);
          return results;
        } catch (error: unknown) {
          reject(error);
          throw error;
        }
      };

      /** 添加到队列 */
      calculationQueue.value.push(wrappedTask);

      /** 如果当前没有计算任务在执行，开始处理队列 */
      if (!isCalculating.value) {
        processCalculationQueue();
      }
    });
  }

  /**
   * 全量计算
   */
  async function calculateAll(content: string): Promise<CalculationResult[]> {
    /** 将计算任务添加到队列 */
    return addCalculationTask(() => calculateAllTask(content));
  }

  /**
   * 全量计算的任务体（已在队列中执行时直接调用，避免重复入队）
   */
  async function calculateAllTask(content: string): Promise<CalculationResult[]> {
    const lines = content.split('\n');
    const results: CalculationResult[] = [];
    lineStats = { total: 0, reused: 0 };

    previousLineResults = { ...lineResults };
    previousVarValues = { ...variables };

    /** 重置状态 */
    Object.keys(variables).forEach((key) => delete variables[key]);
    Object.keys(dependencyGraph).forEach((key) => delete dependencyGraph[key]);
    Object.keys(lineToVars).forEach((key) => delete lineToVars[Number(key)]);
    Object.keys(lineResults).forEach((key) => delete lineResults[Number(key)]);
    Object.keys(lineDefinedVars).forEach((key) => delete lineDefinedVars[Number(key)]);

    /** 收集全文表格并命名，重建共享求值上下文 */
    tableRegistry = collectTables(lines);
    /** 在上一轮上下文上对账：原文没变的格不重算，只重算变脏的格 */
    tableEvalContext = createEvalContext(tableRegistry, config.showPrecision, tableEvalContext);

    /** 初始化变量映射 */
    /** 处理每一行 */
    for (let i = 0; i < lines.length;) {
      i = await pushLineResult(lines, i, results);
    }
    lastResults = results;
    return results;
  }

  /**
   * 智能检测文本变化
   */
  function detectTextChanges(prevText: string, newText: string): TextDiff[] {
    const prevLines = prevText.split('\n');
    const newLines = newText.split('\n');
    const diffs: TextDiff[] = [];

    /** 使用最长公共子序列算法找出差异 */
    /** 这里使用一个简化版本，只处理简单的插入、删除和修改 */

    /** 如果行数相同，检查每行是否有修改 */
    if (prevLines.length === newLines.length) {
      for (const [i, prevLine] of prevLines.entries()) {
        if (prevLine !== newLines[i]) {
          diffs.push({
            type: 'modify',
            lineIndex: i,
            content: newLines[i],
          });
        }
      }
      return diffs;
    }

    /** 如果新文本比旧文本多行，可能是插入了行 */
    if (newLines.length > prevLines.length) {
      /** 找到第一个不同的行 */
      let diffIndex = 0;
      while (diffIndex < prevLines.length && prevLines[diffIndex] === newLines[diffIndex]) {
        diffIndex++;
      }

      /** 检查是否是简单的插入（后续行保持不变） */
      let isSimpleInsert = true;
      for (let i = diffIndex; i < prevLines.length; i++) {
        if (prevLines[i] !== newLines[i + 1]) {
          isSimpleInsert = false;
          break;
        }
      }

      if (isSimpleInsert) {
        /** 简单插入一行 */
        diffs.push({
          type: 'insert',
          lineIndex: diffIndex,
          content: newLines[diffIndex],
        });
        return diffs;
      }
    }

    /** 如果新文本比旧文本少行，可能是删除了行 */
    if (newLines.length < prevLines.length) {
      /** 找到第一个不同的行 */
      let diffIndex = 0;
      while (diffIndex < newLines.length && prevLines[diffIndex] === newLines[diffIndex]) {
        diffIndex++;
      }

      /** 检查是否是简单的删除（后续行保持不变） */
      let isSimpleDelete = true;
      for (let i = diffIndex; i < newLines.length; i++) {
        if (prevLines[i + 1] !== newLines[i]) {
          isSimpleDelete = false;
          break;
        }
      }

      if (isSimpleDelete) {
        /** 简单删除一行 */
        diffs.push({
          type: 'delete',
          lineIndex: diffIndex,
        });
        return diffs;
      }
    }

    /** 如果不是简单的插入或删除，则标记所有行为修改 */
    /** 这是一个保守的做法，确保所有变化都被处理 */
    const maxLength = Math.max(prevLines.length, newLines.length);
    for (let i = 0; i < maxLength; i++) {
      if (i < prevLines.length && i < newLines.length && prevLines[i] !== newLines[i]) {
        diffs.push({
          type: 'modify',
          lineIndex: i,
          content: newLines[i],
        });
      } else if (i >= prevLines.length) {
        diffs.push({
          type: 'insert',
          lineIndex: i,
          content: newLines[i],
        });
      } else if (i >= newLines.length) {
        diffs.push({
          type: 'delete',
          lineIndex: i,
        });
      }
    }

    return diffs;
  }

  /**
   * 增量计算
   */
  async function calculateIncremental(prevContent: string, newContent: string): Promise<CalculationResult[]> {
    /** 将增量计算任务添加到队列 */
    return addCalculationTask(async () => {
      /** 如果内容相同，直接返回 */
      if (prevContent === newContent) {
        return Object.values(lineResults);
      }

      /** 表格内跨行引用不走行级依赖图，含表格时退化为全量计算 */
      const newLinesForTableCheck = newContent.split('\n');
      if (newLinesForTableCheck.some((_, i) => parseTable(newLinesForTableCheck, i))) {
        return calculateAllTask(newContent);
      }

      /** 检测文本变化 */
      const diffs = detectTextChanges(prevContent, newContent);

      if (diffs.length === 0) {
        return Object.values(lineResults);
      }

      const newLines = newContent.split('\n');
      const linesToRecalculate = new Set<number>();

      /** 处理每个变化 */
      for (const diff of diffs) {
        switch (diff.type) {
          case 'insert':
            /** 插入行只需要计算新行 */
            linesToRecalculate.add(diff.lineIndex);

            /** 更新后续行的索引 */
            updateLineIndices(diff.lineIndex, 1);
            break;

          case 'delete':
            /** 删除行需要找出依赖于该行定义的变量的所有行 */
            const deletedVar = lineDefinedVars[diff.lineIndex];
            if (deletedVar) {
              const dependentLines = getDependentLines(deletedVar);
              for (const line of dependentLines) {
                if (line > diff.lineIndex) {
                  /** 调整行号（因为删除了一行） */
                  linesToRecalculate.add(line - 1);
                } else if (line < diff.lineIndex) {
                  linesToRecalculate.add(line);
                }
              }

              /** 删除变量 */
              delete variables[deletedVar];
            }

            /** 删除行相关的记录 */
            delete lineResults[diff.lineIndex];
            delete lineDefinedVars[diff.lineIndex];
            if (lineToVars[diff.lineIndex]) {
              delete lineToVars[diff.lineIndex];
            }

            /** 更新后续行的索引 */
            updateLineIndices(diff.lineIndex, -1);
            break;

          case 'modify':
            /** 修改行需要重新计算该行和依赖于该行的所有行 */
            linesToRecalculate.add(diff.lineIndex);

            /** 如果该行定义了变量，找出所有依赖该变量的行 */
            const modifiedVar = lineDefinedVars[diff.lineIndex];
            if (modifiedVar) {
              const dependentLines = getDependentLines(modifiedVar);
              for (const line of dependentLines) {
                linesToRecalculate.add(line);
              }
            }
            break;
        }
      }

      /** 重新计算受影响的行 */
      for (const lineIndex of linesToRecalculate) {
        if (lineIndex < newLines.length) {
          const line = newLines[lineIndex];
          /** 防止卡死ui */
          if (lineIndex % 10 === 0) await delay(1);

          const result = calculateLine(line || '', lineIndex);
          lineResults[lineIndex] = result;
        }
      }

      /** 构建结果数组 */
      const results: CalculationResult[] = [];
      for (const [i] of newLines.entries()) {
        if (lineResults[i]) {
          results.push(lineResults[i]!);
        } else {
          /** 如果没有计算结果（可能是新增的行），计算它 */
          const line = newLines[i];
          const result = calculateLine(line || '', i);
          lineResults[i] = result;
          results.push(result);
        }
      }

      return results;
    });
  }

  /**
   * 更新行索引（插入或删除行后）
   */
  function updateLineIndices(startIndex: number, offset: number): void {
    /** 更新行到变量的映射 */
    const newLineToVars: Record<number, Set<string>> = {};
    for (const [lineStr, vars] of Object.entries(lineToVars)) {
      const line = Number.parseInt(lineStr);
      if (line >= startIndex) {
        newLineToVars[line + offset] = vars;
      } else {
        newLineToVars[line] = vars;
      }
    }

    /** 清空原对象 */
    Object.keys(lineToVars).forEach((key) => delete lineToVars[Number(key)]);
    /** 填充新值 */
    Object.entries(newLineToVars).forEach(([key, value]) => {
      lineToVars[Number.parseInt(key)] = value;
    });

    /** 更新行定义的变量 */
    const newLineDefinedVars: Record<number, string> = {};
    for (const [lineStr, varName] of Object.entries(lineDefinedVars)) {
      const line = Number.parseInt(lineStr);
      if (line >= startIndex) {
        newLineDefinedVars[line + offset] = varName;
      } else {
        newLineDefinedVars[line] = varName;
      }
    }

    /** 清空原对象 */
    Object.keys(lineDefinedVars).forEach((key) => delete lineDefinedVars[Number(key)]);
    /** 填充新值 */
    Object.entries(newLineDefinedVars).forEach(([key, value]) => {
      lineDefinedVars[Number.parseInt(key)] = value;
    });

    /** 更新行结果 */
    const newLineResults: Record<number, CalculationResult> = {};
    for (const [lineStr, result] of Object.entries(lineResults)) {
      const line = Number.parseInt(lineStr);
      if (line >= startIndex) {
        newLineResults[line + offset] = result;
      } else {
        newLineResults[line] = result;
      }
    }

    /** 清空原对象 */
    Object.keys(lineResults).forEach((key) => delete lineResults[Number(key)]);
    /** 填充新值 */
    Object.entries(newLineResults).forEach(([key, value]) => {
      lineResults[Number.parseInt(key)] = value;
    });

    /** 更新依赖图 */
    for (const varName in dependencyGraph) {
      const newDependents = new Set<number>();
      for (const line of dependencyGraph[varName] || []) {
        if (line >= startIndex) {
          newDependents.add(line + offset);
        } else {
          newDependents.add(line);
        }
      }
      dependencyGraph[varName] = newDependents;
    }
  }

  /**
   * 延迟函数，防止UI卡死
   */
  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 取消所有计算任务
   */
  function cancelAllCalculations(): void {
    /** 清空计算队列 */
    calculationQueue.value = [];

    /** 如果当前有计算任务在执行，将在当前任务完成后停止 */
    /** 由于JavaScript的单线程特性，无法中断正在执行的任务 */
    /** 但可以通过标志位来控制任务的执行流程 */
  }

  /** 返回需要在组件中使用的状态和方法 */
  return {
    /** 状态 */
    config,
    isCalculating,

    /** 方法 */
    updateConfig,
    calculateAll,
    calculateIncremental,
    detectTextChanges,
    cancelAllCalculations,
    updateTableCell,
    refreshTableShape,
    /** 最近一次全文计算（或其后经直达更新就地修订）的按行索引结果数组，只读 */
    get lastResults(): readonly CalculationResult[] {
      return lastResults;
    },
    /** 最近一次 calculateAll 的全文表格登记表（尚未计算过时为空登记表） */
    get tableRegistry(): TableRegistry | null {
      return tableEvalContext.registry.tables.length ? tableRegistry : null;
    },
    /** 全文单元格引用索引（上游 / 下游），随原文变化增量维护 */
    get dependencyIndex(): DependencyIndex {
      return buildDependencyIndex(tableEvalContext);
    },
    /** 当前求值轮次的剖析数据（重算次数 / 复用次数 / 结果变化数 / 调用树） */
    get profile(): Readonly<PassProfile> {
      return profileOf(tableEvalContext);
    },
    /** 最近一次全文计算的行级统计（总行数 / 复用行数） */
    get lineStats(): { total: number; reused: number } {
      return lineStats;
    },
    /** 某表一个公式（不含 =）直接引用的格，用于正在编辑、尚未进入索引的公式 */
    upstreamOf(tableName: string, formula: string): Set<string> {
      return formulaUpstream(tableEvalContext, tableName, formula);
    },
  };
}
