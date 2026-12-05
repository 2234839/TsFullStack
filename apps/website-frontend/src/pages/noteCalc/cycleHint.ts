/**
 * 单元格提示：非阻塞的小浮层，挂在 body 上跟随锚点。
 * 只用 DOM API，不进文档；表格滚动或窗口缩放时隐藏，下次编辑器更新再重新定位。
 * 循环链路提示与下游引用提示共用，外观由构造时传入的 class 决定
 */
export class CellHint {
  private dom: HTMLDivElement | null = null;
  private readonly onScroll = () => this.hide();

  /** @param className 浮层的 class，决定配色 */
  constructor(private readonly className: string) {}

  get isOpen(): boolean {
    return this.dom !== null;
  }

  /**
   * 在锚点旁显示，越出视口时向内收
   * @param place below：锚点左下方；above-right：锚点右上角上方
   */
  show(text: string, anchor: DOMRect, place: 'below' | 'above-right' = 'below'): void {
    this.hide();
    const dom = document.createElement('div');
    dom.className = this.className;
    dom.textContent = text;
    document.body.append(dom);
    if (place === 'below') {
      dom.style.left = `${Math.max(0, Math.min(anchor.left, window.innerWidth - dom.offsetWidth - 8))}px`;
      dom.style.top = `${Math.max(0, Math.min(anchor.bottom + 4, window.innerHeight - dom.offsetHeight - 8))}px`;
    } else {
      dom.style.left = `${Math.max(0, Math.min(anchor.right - dom.offsetWidth, window.innerWidth - dom.offsetWidth - 8))}px`;
      dom.style.top = `${Math.max(0, anchor.top - dom.offsetHeight - 4)}px`;
    }
    this.dom = dom;
    window.addEventListener('scroll', this.onScroll, true);
    window.addEventListener('resize', this.onScroll);
  }

  hide(): void {
    if (!this.dom) return;
    this.dom.remove();
    this.dom = null;
    window.removeEventListener('scroll', this.onScroll, true);
    window.removeEventListener('resize', this.onScroll);
  }
}

/**
 * 非阻塞的二次确认浮层：挂在 body 上，确定 / 取消 / Esc 各自结束一次询问。
 * 嵌入式浏览器环境禁用 window.confirm，需要确认的破坏性操作走这里
 */
export class ConfirmBox {
  private dom: HTMLDivElement | null = null;
  private finish: ((ok: boolean) => void) | null = null;

  /** @param t 翻译函数（按钮文案） */
  constructor(private readonly t: (key: string) => string) {}

  get isOpen(): boolean {
    return this.dom !== null;
  }

  /** 询问；上一次询问未结束时先按取消结束它 */
  ask(message: string, anchor?: DOMRect | null): Promise<boolean> {
    this.close(false);
    return new Promise<boolean>((resolve) => {
      this.finish = resolve;
      const dom = document.createElement('div');
      dom.className = 'nc-confirm-box';
      const text = document.createElement('span');
      text.className = 'nc-confirm-text';
      text.textContent = message;
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'nc-confirm-btn nc-confirm-ok';
      ok.textContent = this.t('确定');
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'nc-confirm-btn nc-confirm-cancel';
      cancel.textContent = this.t('取消');
      ok.addEventListener('click', () => this.close(true));
      cancel.addEventListener('click', () => this.close(false));
      dom.append(text, cancel, ok);
      document.body.append(dom);
      const left = anchor ? Math.max(0, Math.min(anchor.left, window.innerWidth - dom.offsetWidth - 8)) : 8;
      const top = anchor ? Math.max(0, Math.min(anchor.bottom + 4, window.innerHeight - dom.offsetHeight - 8)) : 8;
      dom.style.left = `${left}px`;
      dom.style.top = `${top}px`;
      this.dom = dom;
      document.addEventListener('keydown', this.onKeydown, true);
      ok.focus();
    });
  }

  /** Esc 等同取消 */
  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') this.close(false);
  };

  /** 组件卸载时关闭：等同取消，等待方拿到 false */
  dismiss(): void {
    this.close(false);
  }

  /** @param ok 确定 / 取消 */
  private close(ok: boolean): void {
    if (!this.dom) return;
    this.dom.remove();
    this.dom = null;
    document.removeEventListener('keydown', this.onKeydown, true);
    const finish = this.finish;
    this.finish = null;
    finish?.(ok);
  }
}
