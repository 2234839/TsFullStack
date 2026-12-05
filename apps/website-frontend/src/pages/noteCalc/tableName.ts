/**
 * 表名的文档模型：表名是表格节点的 `name` 属性，不占正文段落，由表格视图渲染成唯一一行可编辑标签。
 * Markdown 里仍是「表名行 + 空行 + 表格」的纯文本写法（与计算引擎 tableDisplayName 的约定一致）：
 * 解析时 remark 插件把紧邻表格的标识符行并入表格节点，序列化时在表格前还原这一行
 */
import type { NodeSchema } from '@milkdown/kit/transformer';
import { tableSchema } from '@milkdown/kit/preset/gfm';
import { $remark } from '@milkdown/kit/utils';
import { TABLE_NAME_RE } from './tableCalculator';

/** 表格节点上存表名的属性名 */
export const TABLE_NAME_ATTR = 'name';

/** mdast 表格节点上的表名字段（remark 插件写入，解析 runner 读取） */
const MDAST_NAME = 'ncTableName';

/** mdast 树的最小结构（Milkdown 的 MarkdownNode 带 index signature，与 mdast 的 Root 不兼容） */
interface MdTree {
  type: string;
  children?: MdTree[];
  value?: string;
}

/**
 * 取段落末行作为表名：末行是合法标识符才算（与 tableDisplayName 的判定一致）。
 * 命中时把这一行从段落里摘掉，段落因此为空由调用方移除整段
 */
function takeLastNameLine(paragraph: MdTree): string | null {
  const children = paragraph.children ?? [];
  const last = children.at(-1);
  if (!last || last.type !== 'text' || typeof last.value !== 'string') return null;
  const lineAt = last.value.lastIndexOf('\n') + 1;
  const name = last.value.slice(lineAt).trim();
  if (!TABLE_NAME_RE.test(name)) return null;

  const rest = last.value.slice(0, lineAt).replace(/\n$/, '');
  if (rest.trim() === '') children.pop();
  else children[children.length - 1] = { ...last, value: rest };
  return name;
}

/** 解析侧：紧邻表格的段落若以合法表名结尾，则并入表格节点 */
function mergeTableNames(tree: MdTree): void {
  const { children } = tree;
  if (!children) return;
  for (const child of children) mergeTableNames(child);
  for (let i = children.length - 1; i > 0; i--) {
    const table = children[i];
    const prev = children[i - 1];
    if (table.type !== 'table' || prev.type !== 'paragraph') continue;
    const name = takeLastNameLine(prev);
    if (name === null) continue;
    (table as MdTree & Record<string, unknown>)[MDAST_NAME] = name;
    if (prev.children?.length === 0) children.splice(i - 1, 1);
  }
}

/** 把表名行并入表格节点的 remark 插件（只作用于解析，序列化由表格 schema 还原） */
export const tableNameRemark = $remark('nc-table-name', () => () => mergeTableNames, {});

/**
 * 给 gfm 表格节点加 `name` 属性。
 * gfm 的解析/序列化 runner 不透传属性，这里整体重写，除表名读写外与 gfm 保持一致
 */
export const namedTableSchema = tableSchema.extendSchema((base) => (ctx): NodeSchema => {
  const spec = base(ctx);
  return {
    ...spec,
    attrs: { ...spec.attrs, [TABLE_NAME_ATTR]: { default: null } },
    parseMarkdown: {
      ...spec.parseMarkdown,
      runner: (state, node, type) => {
        const align = (node.align ?? []) as (string | null)[];
        const children = (node.children ?? []).map((x, i) => ({ ...x, align, isHeader: i === 0 }));
        const name = node[MDAST_NAME];
        state.openNode(type, typeof name === 'string' ? { [TABLE_NAME_ATTR]: name } : undefined);
        state.next(children);
        state.closeNode();
      },
    },
    toMarkdown: {
      ...spec.toMarkdown,
      runner: (state, node) => {
        const name = node.attrs[TABLE_NAME_ATTR];
        if (typeof name === 'string' && name) {
          state.openNode('paragraph');
          state.addNode('text', undefined, name);
          state.closeNode();
        }
        const firstLine = node.content.firstChild?.content;
        if (!firstLine) return;
        const align: (string | null)[] = [];
        firstLine.forEach((cell) => {
          align.push(cell.attrs.alignment as string | null);
        });
        state.openNode('table', undefined, { align });
        state.next(node.content);
        state.closeNode();
      },
    },
  };
});
