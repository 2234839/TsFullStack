/** 函数参数：单个数值，或区域引用展开后的数值数组 */
type MathArg = number | number[];

/** 把参数里的区域数组展开为一维数值 */
function flatten(args: MathArg[]): number[] {
  return args.flatMap((arg) => (Array.isArray(arg) ? arg : [arg]));
}

/** 固定参数个数的函数：严格校验个数，避免缺参时静默得到 NaN */
function fixed(name: string, arity: number, fn: (args: number[]) => number): (...args: MathArg[]) => number {
  return (...args) => {
    const all = flatten(args);
    if (all.length !== arity) throw new Error(`${name.toUpperCase()} 需要 ${arity} 个参数，得到 ${all.length} 个`);
    return fn(all);
  };
}

/** 聚合函数：没有任何数值时报错而非静默返回 -Infinity */
function aggregate(name: string, fn: (args: number[]) => number): (...args: MathArg[]) => number {
  return (...args) => {
    const all = flatten(args);
    if (!all.length) throw new Error(`${name.toUpperCase()} 至少需要一个数值`);
    return fn(all);
  };
}

/** 单参数数值函数：区域只作聚合用，传了区域直接报错 */
function scalar(fn: (x: number) => number): (x: MathArg) => number {
  return (x) => {
    if (Array.isArray(x)) throw new Error('这个函数只接受单个数值，区域请用 SUM/AVG/MIN/MAX/COUNT');
    return fn(x);
  };
}

/** 安全的数学函数白名单 */
export const MATH_FUNCTIONS: Record<string, (...args: MathArg[]) => number> = {
  /** 平方根 */
  sqrt: scalar(Math.sqrt),
  /** 立方根 */
  cbrt: scalar(Math.cbrt),
  /** 绝对值 */
  abs: scalar(Math.abs),
  /** 符号 */
  sign: scalar(Math.sign),
  /** 向上取整 */
  ceil: scalar(Math.ceil),
  /** 向下取整 */
  floor: scalar(Math.floor),
  /** 四舍五入 */
  round: scalar(Math.round),
  /** 正弦 */
  sin: scalar(Math.sin),
  /** 余弦 */
  cos: scalar(Math.cos),
  /** 正切 */
  tan: scalar(Math.tan),
  /** 反正弦 */
  asin: scalar(Math.asin),
  /** 反余弦 */
  acos: scalar(Math.acos),
  /** 反正切 */
  atan: scalar(Math.atan),
  /** 双参数反正切 */
  atan2: fixed('atan2', 2, ([y, x]) => Math.atan2(y!, x!)),
  /** 自然对数 */
  log: scalar(Math.log),
  /** 以 2 为底对数 */
  log2: scalar(Math.log2),
  /** 以 10 为底对数 */
  log10: scalar(Math.log10),
  /** 指数函数 e^x */
  exp: scalar(Math.exp),
  /** 幂运算 */
  pow: fixed('pow', 2, ([base, exp]) => Math.pow(base!, exp!)),
  /** 最大值 */
  max: aggregate('max', (args) => Math.max(...args)),
  /** 最小值 */
  min: aggregate('min', (args) => Math.min(...args)),
  /** 取模 */
  mod: fixed('mod', 2, ([a, b]) => {
    if (b === 0) throw new Error('MOD 的除数不能为 0');
    return a! % b!;
  }),
  /** 求和，参数可为区域 */
  sum: (...args) => flatten(args).reduce((total, n) => total + n, 0),
  /** 平均值，参数可为区域 */
  avg: (...args) => {
    const all = flatten(args);
    return all.length ? all.reduce((total, n) => total + n, 0) / all.length : NaN;
  },
  /** 计数，参数可为区域 */
  count: (...args) => flatten(args).length,
  /** 连乘，参数可为区域 */
  product: (...args) => flatten(args).reduce((total, n) => total * n, 1),
};

/** 数学常量白名单 */
export const MATH_CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  PI: Math.PI,
  e: Math.E,
  E: Math.E,
};
