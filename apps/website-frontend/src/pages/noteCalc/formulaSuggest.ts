import { MATH_CONSTANTS, MATH_FUNCTIONS } from '@tsfullstack/note-calc-engine';

/** 联想条目 */
export interface SuggestItem {
  /** 显示名，也是补全文本 */
  label: string;
  /** 右侧说明 */
  detail: string;
  /** 补全后光标是否放进括号内（函数） */
  isFunction: boolean;
}

/** 函数的中文说明，未登记的只显示参数形态 */
const FUNCTION_DETAILS: Record<string, string> = {
  sqrt: '平方根',
  cbrt: '立方根',
  abs: '绝对值',
  sign: '符号',
  ceil: '向上取整',
  floor: '向下取整',
  round: '四舍五入',
  sin: '正弦',
  cos: '余弦',
  tan: '正切',
  asin: '反正弦',
  acos: '反余弦',
  atan: '反正切',
  atan2: 'y/x 的反正切',
  log: '自然对数',
  log2: '以 2 为底对数',
  log10: '以 10 为底对数',
  exp: 'e^x',
  pow: '幂 base^exp',
  max: '最大值，可多参数',
  min: '最小值，可多参数',
  mod: '取模 a mod b',
  sum: '求和，参数可为区域 B2:B5',
  avg: '平均值，参数可为区域',
  count: '计数，参数可为区域',
  product: '连乘，参数可为区域',
};

/** 引擎函数目录，按名称排序 */
export const FUNCTION_ITEMS: SuggestItem[] = Object.keys(MATH_FUNCTIONS)
  .sort()
  .map((name) => ({
    label: name,
    detail: FUNCTION_DETAILS[name] ?? `函数，${MATH_FUNCTIONS[name]?.length ?? 1} 个参数`,
    isFunction: true,
  }));

/** 引擎常量目录 */
export const CONSTANT_ITEMS: SuggestItem[] = Object.keys(MATH_CONSTANTS)
  .sort()
  .map((name) => ({ label: name, detail: '常量', isFunction: false }));

/** 正文中已赋值的变量名（含中文），按出现顺序去重 */
export function collectVariables(text: string): SuggestItem[] {
  const names = new Set<string>();
  for (const line of text.split('\n')) {
    const match = /^([a-zA-Z0-9_一-龥]+)\s*=/.exec(line.trimStart());
    if (match?.[1]) names.add(match[1]);
  }
  return [...names].map((name) => ({ label: name, detail: '变量', isFunction: false }));
}

/** 按前缀过滤（大小写不敏感），空结果返回空数组 */
export function filterItems(items: SuggestItem[], query: string): SuggestItem[] {
  const lower = query.toLowerCase();
  return items.filter((item) => item.label.toLowerCase().startsWith(lower));
}

/**
 * 输入位置的联想上下文：光标前的半截标识符。
 * 没有正在输入的标识符时返回 null
 */
export function matchQuery(beforeCursor: string): { query: string; from: number } | null {
  const match = /([a-zA-Z_一-龥][a-zA-Z0-9_一-龥]*)$/.exec(beforeCursor);
  if (!match?.[1]) return null;
  return { query: match[1], from: beforeCursor.length - match[1].length };
}

/**
 * 联想浮层：挂在 body 上跟随光标，支持上下键与确认。
 * 只用 DOM API，不进文档
 */
export class SuggestPopup {
  private dom: HTMLDivElement | null = null;
  private items: SuggestItem[] = [];
  private active = 0;

  get isOpen(): boolean {
    return this.dom !== null && this.items.length > 0;
  }

  get activeItem(): SuggestItem | undefined {
    return this.items[this.active];
  }

  show(items: SuggestItem[]): void {
    if (items.length === 0) {
      this.hide();
      return;
    }
    if (!this.dom) {
      this.dom = document.createElement('div');
      this.dom.className = 'nc-suggest';
      document.body.append(this.dom);
    }
    this.items = items;
    this.active = 0;
    this.renderList();
    this.renderActive();
  }

  /** 定位到光标下方（光标坐标由调用方提供，避免依赖编辑器内部） */
  place(left: number, top: number): void {
    if (!this.dom) return;
    this.dom.style.left = `${left}px`;
    this.dom.style.top = `${top}px`;
  }

  move(delta: number): void {
    if (!this.isOpen) return;
    this.active = (this.active + delta + this.items.length) % this.items.length;
    this.renderActive();
  }

  hide(): void {
    this.dom?.remove();
    this.dom = null;
    this.items = [];
  }

  private renderList(): void {
    if (!this.dom) return;
    this.dom.replaceChildren(
      ...this.items.map((item) => {
        const row = document.createElement('div');
        row.className = 'nc-suggest-item';
        const label = document.createElement('span');
        label.className = 'nc-suggest-label';
        label.textContent = item.label;
        const detail = document.createElement('span');
        detail.className = 'nc-suggest-detail';
        detail.textContent = item.detail;
        row.append(label, detail);
        return row;
      }),
    );
  }

  private renderActive(): void {
    if (!this.dom) return;
    for (const [i, child] of [...this.dom.children].entries()) {
      child.classList.toggle('nc-suggest-item--active', i === this.active);
      if (i === this.active) child.scrollIntoView({ block: 'nearest' });
    }
  }
}
