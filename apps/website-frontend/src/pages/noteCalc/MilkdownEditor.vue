<template>
  <div class="milkdown-editor" :class="{ 'milkdown-editor--has-content': modelValue.length > 0 }">
    <!-- 工具栏 -->
    <div v-if="!hideToolbar" class="editor-toolbar">
      <div class="toolbar-left">
        <button
          class="toolbar-button"
          :class="{ active: config.isAutoCalculate }"
          :title="config.isAutoCalculate ? t('关闭自动计算') : t('开启自动计算')"
          @click="toggleAutoCalculate"
        >
          <i class="pi" :class="config.isAutoCalculate ? 'pi-check' : 'pi-times'" />
          <span>{{ t('自动计算') }}</span>
        </button>

        <span class="toolbar-divider" />

        <button
          v-for="item in INSERT_ITEMS"
          :key="item.label"
          class="toolbar-button toolbar-button--icon"
          :title="t(item.title)"
          @mousedown.prevent
          @click="insertBlock(item)"
        >
          <i class="pi" :class="item.icon" />
        </button>
      </div>

      <div class="toolbar-right">
        <div v-if="calculator.isCalculating.value" class="calculation-status">
          <ProgressSpinner class="compact-spinner" />
          <span>{{ t('计算中...') }}</span>
        </div>

        <div v-else-if="lastCalculationTime" class="calculation-time">
          <span>{{ t('上次计算') }}: {{ lastCalculationTime_v }}</span>
        </div>
      </div>
    </div>

    <!-- Milkdown 挂载容器 -->
    <div ref="rootEl" class="editor-container"></div>

    <!-- 求值剖析：本次改动重算了多少格、时间花在哪 -->
    <ProfilePanel v-if="!hideToolbar" :profile="profile" :lines="calculator.lineStats" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useThrottleFn } from '@vueuse/core';
import '@milkdown/kit/prose/view/style/prosemirror.css';
import '@milkdown/kit/prose/tables/style/tables.css';
import {
  Editor,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  parserCtx,
  rootCtx,
  serializerCtx,
} from '@milkdown/kit/core';
import { commonmark, hardbreakSchema } from '@milkdown/kit/preset/commonmark';
import { gfm, tableSchema } from '@milkdown/kit/preset/gfm';
import { history } from '@milkdown/kit/plugin/history';
import { undo, undoDepth } from '@milkdown/kit/prose/history';
import { listener, listenerCtx } from '@milkdown/kit/plugin/listener';
import { $prose, $view } from '@milkdown/kit/utils';
import { namedTableSchema, TABLE_NAME_ATTR, tableNameRemark } from './tableName';
import {
  EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Command,
  type Selection,
  type Transaction,
} from '@milkdown/kit/prose/state';
import { ReplaceAroundStep, ReplaceStep } from '@milkdown/kit/prose/transform';
import type { Node, ResolvedPos } from '@milkdown/kit/prose/model';
import { Fragment, Slice } from '@milkdown/kit/prose/model';
import {
  Decoration,
  DecorationSet,
  type EditorView,
  type NodeView,
  type ViewMutationRecord,
} from '@milkdown/kit/prose/view';
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  cellAround,
  CellSelection,
  deleteColumn,
  deleteRow,
  findTable,
  inSameTable,
  TableMap,
} from '@milkdown/kit/prose/tables';
import { tokenize } from '@tsfullstack/note-calc-engine';

/** 引擎词元类型，从 tokenize 的返回值推导，避免依赖包内未导出的类型 */
type Token = ReturnType<typeof tokenize>[number];
import { useCalculator } from './useCalculator';
import {
  columnLabel,
  columnNumber,
  cycleChain,
  cellKey,
  parseCellReference,
  parseReference,
  rangeCells,
  referenceList,
  TABLE_NAME_RE,
  type CellCycle,
  type Reference,
} from './tableCalculator';
import type { TableRef } from './tableCalculator';
import {
  applyCycleRing,
  assignMargins,
  applyChips,
  takeChipClass,
  resetShownValues,
  applyCellRanges,
  applyRelative,
  cellRangesOf,
  countChar,
  cycleCellRanges,
  GROUP_CHAR_THRESHOLD,
  lineIndexAt,
  lineStartsOf,
  normalize,
  paragraphBlock,
  sortDecorations,
  tableBlock,
  type BlockDecorations,
  type Chip,
  type RelativeChip,
  type Translate,
} from './decorations';
import { CellHint, ConfirmBox } from './cycleHint';
import ProfilePanel from './ProfilePanel.vue';
import type { PassProfile } from './tableCalculator';
import {
  CONSTANT_ITEMS,
  FUNCTION_ITEMS,
  SuggestPopup,
  collectVariables,
  filterItems,
  matchQuery,
  type SuggestItem,
} from './formulaSuggest';
import type { CalculationResult, CalculatorConfig } from './types';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';

const { t } = useI18n();
/** 清空有下游的格时的警告 toast（带撤销按钮） */
const toast = useToast();

interface Props {
  /** 模型值（Markdown 文本） */
  modelValue: string;
  /** 配置 */
  config: CalculatorConfig & { isAutoCalculate: boolean };
  /** 是否隐藏工具栏（嵌入模式） */
  hideToolbar?: boolean;
}

const { hideToolbar = false, config, modelValue } = defineProps<Props>();

const emit = defineEmits<{
  'update:modelValue': [content: string];
  'update:config': [config: CalculatorConfig & { isAutoCalculate: boolean }];
}>();

/** 状态 */
const rootEl = ref<HTMLElement>();
const editor = shallowRef<Editor>();
const lastCalculationTime = ref<Date | null>(null);
/** 当前正在计算的内容，用于丢弃过期结果 */
let calculating: string | null = null;

/** 计算器实例 */
const calculator = useCalculator({
  precision: config.precision,
  showPrecision: config.showPrecision,
});

/**
 * 当前轮次的剖析数据。剖析对象随求值原地累加、引用不变，所以每次结果落地后递增计数器，
 * 计算属性据此重新读取
 */
const profileTick = ref(0);
const profile = computed<PassProfile>(() => {
  void profileTick.value;
  return calculator.profile as PassProfile;
});

/** 时间格式化 */
const lastCalculationTime_v = computed(() => {
  if (!lastCalculationTime.value) return '';
  const date = lastCalculationTime.value;
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const seconds = date.getSeconds().toString().padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
});

/** 工具栏可插入的块 */
interface InsertItem {
  label: string;
  title: string;
  icon: string;
  /** 要插入的 Markdown 片段；前导空行保证它成为独立块 */
  markdown: string;
}

const INSERT_ITEMS: InsertItem[] = [
  {
    label: 'table',
    title: '插入表格',
    icon: 'pi-table',
    markdown: '\n\n| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |',
  },
  { label: 'heading', title: '插入标题', icon: 'pi-heading', markdown: '\n\n## ' },
  { label: 'list', title: '插入列表', icon: 'pi-list', markdown: '\n\n- ' },
];

/** 在光标所在块之后插入 Markdown 块，光标落到新块内；光标在单元格里时插到整张表之后 */
function insertBlock(item: InsertItem): void {
  const view = getView();
  if (!view || !editor.value) return;
  const { $from } = view.state.selection;
  const table = findTable($from);
  const depth = $from.depth === 0 ? 0 : 1;
  const end = table ? table.pos + table.node.nodeSize : $from.end(depth);
  const parse = editor.value.action((ctx) => ctx.get(parserCtx));
  const fragment = parse(item.markdown).content;
  const tr = view.state.tr.replaceWith(end, end, fragment);
  const sel = TextSelection.near(tr.doc.resolve(end + fragment.size), -1);
  view.focus();
  view.dispatch(tr.setSelection(sel).scrollIntoView());
}

/** 结果 chip 与数字高亮的总集合，通过事务 meta 更新 */
const RESULT_KEY = new PluginKey<DecorationSet>('noteCalcResult');
/** 公式引用单元格高亮的装饰器状态 */
const REF_KEY = new PluginKey<DecorationSet>('noteCalcRefHighlight');
/** 拾取态：被编辑格的节点装饰器集合；null 表示未处于拾取态（对应 Excel 的「正在输入公式」） */
/** 拾取态：记录正在编辑公式的单元格位置，装饰器只负责给它加高亮 class */
interface PickState {
  cellPos: number;
  deco: DecorationSet;
}

const PICK_KEY = new PluginKey<PickState | null>('noteCalcPick');

/** 翻译函数适配：装饰器纯函数只依赖字符串键 */
const translate: Translate = (key) => t(key);

/** 顶层块在全文中的定位：文档偏移与 Markdown 中的首行号 */
interface BlockLocation {
  node: Node;
  offset: number;
  startLine: number;
  /** 单块独立序列化（已规范化），随缓存复用 */
  text?: string;
}

/** 块之前的前缀文档定位首行（旧方式）：前缀以空行分隔各块并以换行结尾，块首行 = 前缀换行数 + 1；首块从第 0 行起 */
function prefixStartLine(doc: Node, offset: number, serializer: Serializer): number {
  if (offset === 0) return 0;
  const prefix = serializer(doc.cut(0, offset));
  return countChar(prefix, 0, prefix.length, '\n') + 1;
}

/**
 * 全文只序列化一次，再逐块定位首行：把每个顶层块单独序列化，按文档顺序在全文里顺序查找，
 * 命中处的行号即块首行（与「前缀文档换行数 + 1」等价：前缀就是之前各块的拼接）。
 * 单块序列化结果随节点缓存，未变的块不再序列化。空块、独立序列化失败或在全文里找不到的块
 * 用前缀方式定位，并从此块起游标失效（之后的块都用前缀方式），保证结果与原来一致
 */
function locateBlocks(doc: Node, md: string, lineStarts: number[], serializer: Serializer): BlockLocation[] {
  const blocks: BlockLocation[] = [];
  let cursor = 0;
  let located = true;
  doc.forEach((node, offset) => {
    const cached = blockCache.get(offset);
    let text = cached?.node === node ? cached.text : undefined;
    if (located) {
      try {
        text ??= normalize(serializer(doc.cut(offset, offset + node.nodeSize)));
      } catch {
        /** 单块无法独立序列化：走前缀方式 */
      }
      const core = text?.replace(/\n+$/, '') ?? '';
      const found = core ? md.indexOf(core, cursor) : -1;
      if (found >= 0) {
        blocks.push({ node, offset, startLine: lineIndexAt(lineStarts, found), text });
        cursor = found + core.length;
        return;
      }
      located = false;
    }
    blocks.push({ node, offset, startLine: prefixStartLine(doc, offset, serializer), text });
  });
  return blocks;
}

/**
 * 表格块在登记表里对应的条目：显式命名则直接按名查，否则按文档中表格的出现顺序对应第 N 张表，
 * 不依赖表格首行行号，表格上方的正文增删不会让它错配
 */
function tableRefOf(node: Node, tableIndex: number): TableRef | undefined {
  const registry = calculator.tableRegistry;
  if (!registry) return undefined;
  const explicit = node.attrs[TABLE_NAME_ATTR];
  return (
    (typeof explicit === 'string' && explicit ? registry.byName.get(explicit) : undefined) ??
    registry.tables[tableIndex]
  );
}

/** 当前选区所在单元格节点的位置，不在表格内或整格选中（CellSelection，非编辑态）为空串 */
function selectionCellKey(state: EditorState): string {
  if (state.selection instanceof CellSelection) return '';
  const cell = cellAround(state.selection.$from);
  return cell ? `${cell.pos}` : '';
}

/** 最近一次计算结果，光标在单元格间移动时据此重建装饰器 */
let lastResults: CalculationResult[] = [];
/** 最近一次重建时选区所在单元格，相同则装饰器与选区无关，不必重建 */
let lastCellKey = '';
/**
 * 自上次全文计算以来，是否存在无法直达（走 updateTableCell / refreshTableShape）的文档变化。
 * 每个改文档的事务在插件 apply 里即时判定：能直达则保持 false，否则置 true，
 * 节流回调据此决定是直接重建装饰器还是回退 calculateAll
 */
let pendingFullRecalc = true;

/** 一个顶层块的装饰器缓存：节点引用相同即内容相同，再核对它依赖的行结果与选区状态 */
interface BlockCache {
  node: Node;
  /** 生成缓存时选区是否在该表格块内及光标位置（表格块专用） */
  key: string;
  /** 生成缓存时的编辑器焦点态 */
  focused: boolean;
  /** 段落块各依赖行的结果引用；表格块为表格结果所在的那一条 */
  refs: Array<CalculationResult | undefined>;
  block: BlockDecorations;
  /** 单块独立序列化文本，供定位复用 */
  text?: string;
}
/** 顶层块文档偏移 → 缓存，每次重建后只保留当前文档里仍存在的块 */
const blockCache = new Map<number, BlockCache>();
/** 表格块在文档中的偏移 → 表名（含自动名），每次 buildDecorations 整体重建，拾取提示与表名标签查用 */
let tableNames: ReadonlyMap<number, string> = new Map();
/** 文档位置所在的表格及其表名 */
function tableNamedAt(doc: Node, pos: number): { pos: number; name: string } | null {
  const table = findTable(doc.resolve(pos));
  if (!table) return null;
  const name = tableNames.get(table.pos);
  return name ? { pos: table.pos, name } : null;
}

/** Markdown 序列化器 */
type Serializer = (doc: Node) => string;

/**
 * 根据计算结果生成装饰器：行尾 chip、单元格 chip、数字高亮。
 * 每个顶层块的结果按节点缓存，只有内容、依赖的行结果或（表格块的）光标状态变了的块才重算，
 * 其余块只是把缓存的块内装饰器平移到新的文档位置
 */
function buildDecorations(state: EditorState, results: CalculationResult[]): DecorationSet {
  const serializer = editor.value?.action((ctx) => ctx.get(serializerCtx));
  if (!serializer) return DecorationSet.empty;

  const { doc } = state;
  /** 整格选中不是编辑态：按展示态渲染，from 置为块外使其不落入任何格 */
  const from = state.selection instanceof CellSelection ? -1 : state.selection.from;
  /** 编辑器失焦时所有单元格都按展示态显示 */
  const editorFocused = getView()?.hasFocus() ?? false;
  lastCellKey = selectionCellKey(state);
  /** 本轮文档里所有表格的名字，重建后整体替换，已删除的表不会残留 */
  const names = new Map<number, string>();
  const md = normalize(serializer(doc));
  const lines = md.split('\n');
  const lineStarts = lineStartsOf(md);
  const decorations: Decoration[] = [];
  /** 文档顺序的 chip 序列，null 表示分组断点 */
  const seq: Array<RelativeChip | null> = [];
  const nextCache = new Map<number, BlockCache>();

  /** 用与正文相同字体的隐藏 span 测量文本宽度 */
  const measurer = document.createElement('span');
  measurer.className = 'nc-measurer';
  rootEl.value?.append(measurer);
  const measure = (text: string): number => {
    measurer.textContent = text;
    return measurer.getBoundingClientRect().width;
  };

  try {
    const blocks = locateBlocks(doc, md, lineStarts, serializer);
    let tableIndex = 0;

    for (const [i, block] of blocks.entries()) {
      const { node, offset, startLine, text } = block;
      const endLine = blocks[i + 1]?.startLine ?? lines.length;
      const nodeLines = lines.slice(startLine, endLine);
      const isTable = node.type.name === 'table';
      const isParagraph = node.type.name === 'paragraph';
      /** 只有表格块的装饰器与选区 / 焦点有关：记录选区是否落在该表内及光标位置 */
      const selectionIn = from >= offset && from <= offset + node.nodeSize;
      const key = isTable && selectionIn ? `${from}` : '';
      const focused = isTable && editorFocused;
      const ref = isTable ? tableRefOf(node, tableIndex++) : undefined;
      const table = ref ? results[ref.startLine]?.table : undefined;
      const refs = isTable ? [results[ref?.startLine ?? -1]] : nodeLines.map((_, k) => results[startLine + k]);
      const tableName = table?.name ?? '';
      if (isTable) names.set(offset, tableName);

      const cached = blockCache.get(offset);
      const reusable =
        cached?.node === node &&
        cached.key === key &&
        cached.focused === focused &&
        cached.refs.length === refs.length &&
        cached.refs.every((r, k) => r === refs[k]);
      const entry: BlockCache =
        cached && reusable
          ? cached
          : {
              node,
              key,
              focused,
              refs,
              text,
              block: isParagraph
                ? paragraphBlock(node, nodeLines, results, startLine, measure, translate)
                : tableBlock(node, table, focused, from - offset, translate),
            };
      nextCache.set(offset, entry);
      applyRelative(decorations, entry.block.decorations, offset);
      if (entry.block.chips.length) seq.push(...entry.block.chips);
      else seq.push(null);
    }

    /** 只有存在行尾 chip 时才需要测量阈值并做同组对齐 */
    if (seq.some((item) => item !== null)) {
      assignMargins(seq, measure('0'.repeat(GROUP_CHAR_THRESHOLD)));
      for (const block of blocks) applyChips(decorations, nextCache.get(block.offset)?.block.chips ?? [], block.offset);
    }
  } finally {
    measurer.remove();
  }

  blockCache.clear();
  for (const [offset, entry] of nextCache) blockCache.set(offset, entry);
  tableNames = names;

  sortDecorations(decorations);
  return DecorationSet.create(doc, decorations);
}

/** 装饰器状态插件 */
/**
 * 本次 mousedown 落在展示态公式格上的目标格：按住期间拖动扩选、松开时决定进入编辑态还是整格选中，
 * 捕获层已截断 PM 与 prosemirror-tables 的 mousedown
 */
let pendingSelectCell: ResolvedPos | null = null;
/** 本次按下注册的 mousemove / mouseup 监听的解绑函数：鼠标在编辑器窗口外松开时收不到 mouseup，下次按下前先解绑 */
let endPendingSelect: (() => void) | null = null;

/** resultPlugin.apply 里刚处理过的事务（含文档变化），供 view.update 做有副作用的增量同步；副作用不放在 apply 里（PM 允许重放 apply） */
let lastDocTr: Transaction | null = null;

const resultPlugin = $prose(
  () =>
    new Plugin({
      key: RESULT_KEY,
      state: {
        init: () => DecorationSet.empty,
        apply(tr, value, _oldState, newState) {
          if (tr.getMeta(RESULT_KEY)) return tr.getMeta(RESULT_KEY);
          if (tr.docChanged) lastDocTr = tr;
          /** 只有光标进出单元格（换了所在格）才切换公式 / 结果的展示形态；纯正文移动不重建 */
          if (tr.selectionSet && lastResults.length && selectionCellKey(newState) !== lastCellKey) {
            /** 幂等的 DOM 读（把当前列宽记为下限），重建前必须先做，重放也无副作用 */
            for (const tableView of TableView.alive) tableView.captureColumnFloor();
            return buildDecorations(newState, lastResults);
          }
          return value.map(tr.mapping, tr.doc);
        },
      },
      props: {
        decorations: (state) => RESULT_KEY.getState(state) ?? DecorationSet.empty,
      },
      view(view) {
        /**
         * 失焦后所有单元格切回展示态；回到编辑器恢复光标所在单元格的公式。
         * 编辑表名时焦点才落到编辑器上，这次重建会把选区拉回正文光标，必须跳过
         */
        const onFocusChange = () => {
          if (TableView.editingName()) return;
          /** 失焦：所有格切回展示态，列宽下限一并解除 */
          for (const tableView of TableView.alive) tableView.releaseColumnFloor();
          rebuildForResult();
        };
        view.dom.addEventListener('blur', onFocusChange);
        view.dom.addEventListener('focus', onFocusChange);

        /**
         * 展示态公式格的点击 / 拖选（Excel 语义：单击选格、再点编辑、拖动扩选）必须在捕获阶段接管：
         * PM 的 mousedown 会把光标落进 chip，prosemirror-tables 的拖选又会从 chip 内部位置起选
         */
        const onCaptureMouseDown = (event: MouseEvent) => {
          if (event.button !== 0 || !(event.target instanceof Element)) return;
          const targetEl = event.target.closest('td, th');
          if (!targetEl) return;
          const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
          const target = hit ? resolveCell(view.state.doc, hit) : null;
          if (!target) return;
          if (targetEl.querySelector('.nc-chip--formula')) {
            const { selection } = view.state;
            /** 引用拾取态交给插件层处理 */
            if (isRefPicking(view.state)) return;
            /** Shift+点击：以现有整格选区的锚点为起点扩选到本格（prosemirror-tables 的同名行为已被下面的截断绕开） */
            if (event.shiftKey && selection instanceof CellSelection) {
              event.preventDefault();
              event.stopPropagation();
              view.focus();
              view.dispatch(
                view.state.tr.setSelection(CellSelection.create(view.state.doc, selection.$anchorCell.pos, target.pos)),
              );
              return;
            }
            endPendingSelect?.();
            pendingSelectCell = target;
            /**
             * 阻止浏览器把原生选区塌缩到格里：否则 PM 的 DOMObserver 会读回一个 TextSelection，
             * 按住期间格就进入编辑态（chip 变 result、格变宽），松开才被拉回，看起来闪一下。
             * 同时截断冒泡：PM 不落光标，prosemirror-tables 也不再注册它自己的拖选（它把 chip 内部位置当锚点，选区错位），
             * 拖动扩选由下面的 mousemove 自己实现
             */
            event.preventDefault();
            event.stopPropagation();
            view.focus();
            /** 拖到过别的格：mouseup 时保留拖出的范围，不进入编辑态 */
            let dragged = false;
            /** 拖动中：以按下的格为锚点、鼠标所在格为头扩选出 CellSelection（拖回锚点格即收回单格） */
            const onMove = (e: MouseEvent) => {
              if (pendingSelectCell !== target) return endPendingSelect?.();
              const moveHit = view.posAtCoords({ left: e.clientX, top: e.clientY });
              const head = moveHit ? resolveCell(view.state.doc, moveHit) : null;
              if (!head) return;
              if (head.pos !== target.pos) dragged = true;
              const range = CellSelection.create(view.state.doc, target.pos, head.pos);
              if (!view.state.selection.eq(range)) view.dispatch(view.state.tr.setSelection(range));
            };
            /**
             * 松开时定夺：拖过则保留拖出的范围；没拖则进入编辑态（光标落到公式末尾）。
             * 编辑态在松开后才切换，按住期间格始终是展示态。期间文档变了、该格已不在也不动
             */
            const onUp = () => {
              clean();
              const cell = pendingSelectCell;
              pendingSelectCell = null;
              if (!cell || dragged) return;
              const stillThere =
                cellAround(view.state.doc.resolve(Math.min(cell.pos + 1, view.state.doc.content.size)))?.pos ===
                cell.pos;
              if (stillThere) placeCaretAtCellEnd(view, cell, event);
            };
            const clean = () => {
              endPendingSelect = null;
              document.removeEventListener('mousemove', onMove);
              document.removeEventListener('mouseup', onUp);
            };
            endPendingSelect = clean;
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
            return;
          }
          /**
           * 编辑态公式格的结果 chip（data-kind=result，右浮动）：点它等于点公式末尾，
           * PM 对浮动 widget 解析不出末尾位置，直接把光标落到公式末尾
           */
          const hitChip = event.target.closest<HTMLElement>('.nc-chip[data-kind="result"]');
          if (hitChip) {
            event.stopPropagation();
            placeCaretAtCellEnd(view, target, event);
            return;
          }
          /**
           * 普通文本格 / 编辑态的公式格：单击直接把光标落进去，不走 prosemirror-tables 的整格拖选
           * （Excel 式「单击选格」只保留给展示态的公式格）；Shift+点击、以及拾取态下点格插引用
           * 都要走到插件层的 handleDOMEvents，这里不拦
           */
          if (event.shiftKey || isRefPicking(view.state) || view.state.selection instanceof CellSelection) {
            return;
          }
          event.stopPropagation();
          event.stopImmediatePropagation();
        };
        view.dom.addEventListener('mousedown', onCaptureMouseDown, true);
        /** 整格选中态下 Esc：收回到锚点格公式末尾的光标，不让用户卡在 CellSelection 里 */
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== 'Escape' || !(view.state.selection instanceof CellSelection)) return;
          event.preventDefault();
          placeCaretAtCellEnd(view, view.state.selection.$anchorCell, event);
        };
        view.dom.addEventListener('keydown', onKeyDown, true);
        return {
          update: () => {
            const tr = lastDocTr;
            lastDocTr = null;
            if (tr && (!config.isAutoCalculate || !applyDocChangeIncremental(tr))) pendingFullRecalc = true;
            /** 结果已被装饰层读取过：表名标签跟新名字、剖析计数推进 */
            for (const tableView of TableView.alive) tableView.refreshName();
            profileTick.value++;
          },
          destroy: () => {
            view.dom.removeEventListener('blur', onFocusChange);
            view.dom.removeEventListener('focus', onFocusChange);
            view.dom.removeEventListener('mousedown', onCaptureMouseDown, true);
            view.dom.removeEventListener('keydown', onKeyDown, true);
            endPendingSelect?.();
            endPendingSelect = null;
          },
        };
      },
    }),
);

/** 用最近结果重建装饰器（焦点变化不产生事务，需显式派发） */
function rebuildForResult(): void {
  const view = getView();
  if (!view || !lastResults.length) return;
  view.dispatch(view.state.tr.setMeta(RESULT_KEY, buildDecorations(view.state, lastResults)));
}

/**
 * 点击行尾 chip 右侧的空白：PM 对 widget 右侧的空白解析不出文本坐标，光标会原地不动，
 * 看起来像「光标跳到了结果后面」。这里按点击位置找到最近行的末尾，把光标落到 chip 之前（公式末尾）
 */
function onClickBlank(view: EditorView, event: MouseEvent): boolean {
  if (event.button !== 0 || !(event.target instanceof Element)) return false;
  /** 只接管直接落在段落 / 正文容器上的点击（点到文字、chip、表格框架都交给 PM；单元格内的段落同样适用） */
  if (event.target.closest('.nc-chip, .nc-table-wrap')) return false;
  const block = event.target.closest('p, h1, h2, h3');
  if (!block || !block.querySelector('.nc-chip')) return false;
  /** 与点击点同一行（Y 坐标重叠）的最右侧 chip：光标落到该行的末尾 */
  const lineTop = event.clientY;
  let chip: HTMLElement | null = null;
  let right = -Infinity;
  for (const el of block.querySelectorAll<HTMLElement>('.nc-chip')) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom < lineTop || rect.top > lineTop) continue;
    if (rect.right > right) {
      right = rect.right;
      chip = el;
    }
  }
  if (!chip) return false;
  const para = chip.closest('p')!;
  const cell = cellAround(view.state.doc.resolve(view.posAtDOM(para, 0) ?? 0));
  /** 单元格内：光标落到该格公式末尾（展示态 chip 在段首、side:1，直接按 chip 解析会落到开头） */
  if (cell) return placeCaretAtCellEnd(view, cell, event);
  const pos = view.posAtDOM(chip, 0, -1);
  if (pos === null || pos < 0) return false;
  event.preventDefault();
  /** chip 是 side:-1 的 widget，其文档位置之前即本行文本末尾 */
  view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos), -1)).scrollIntoView());
  view.focus();
  return true;
}

/** 把光标落到某单元格公式的末尾并聚焦（单元格内各种点击的统一落点） */
function placeCaretAtCellEnd(view: EditorView, cell: ResolvedPos, event: Event): boolean {
  const end = cell.pos + 2 + (cell.nodeAfter?.firstChild?.content.size ?? 0);
  event.preventDefault();
  view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(end), -1)).scrollIntoView());
  view.focus();
  return true;
}

/** 联想状态：当前半截标识符的位置与候选列表 */
interface SuggestState {
  /** 标识符在文档中的起止位置 */
  from: number;
  to: number;
  items: SuggestItem[];
}

/** 联想浮层实例，由插件视图创建与销毁 */
let suggestPopup: SuggestPopup | null = null;
/** 用户已关闭联想的选区范围（from:to），范围不变时不再弹出 */
let suggestDismissed = '';

/** 当前选区是否在表格单元格内 */
function selectionInCell($from: ResolvedPos): boolean {
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if (name === 'table_cell' || name === 'table_header') return true;
    if (name === 'table') return false;
  }
  return false;
}

/**
 * 根据光标位置计算联想：
 * - 表格单元格：内容以 = 开头时才联想（公式上下文），候选为函数与常量
 * - 正文段落：候选为函数、常量与全文已赋值的变量；正在输入赋值左侧时不联想
 */
function computeSuggest(selection: Selection): SuggestState | null {
  const { $from, empty } = selection;
  const parent = $from.parent;
  if (!empty || !parent.isTextblock) return null;

  let depth = $from.depth;
  let inTable = false;
  for (; depth > 0; depth--) if ($from.node(depth).type.name === 'table') inTable = true;
  if (!inTable) {
    if (selectionInCell($from)) return null;
  } else {
    if (!selectionInCell($from) || !parent.textContent.startsWith('=')) return null;
  }
  if (!inTable && parent.type.name !== 'paragraph') return null;

  /** 换行节点按一个字符计入，保证偏移与光标一致 */
  const before = parent.textBetween(0, $from.parentOffset, undefined, '\n');
  const line = before.split('\n').at(-1) ?? '';
  const after = parent.textBetween($from.parentOffset, parent.content.size, undefined, '\n').split('\n')[0] ?? '';
  /** 赋值行左侧不是表达式，不联想 */
  if (/^\s*=/.test(after)) return null;
  const matched = matchQuery(line);
  if (!matched) return null;

  const catalog = inTable
    ? [...FUNCTION_ITEMS, ...CONSTANT_ITEMS]
    : [...FUNCTION_ITEMS, ...collectVariables(selection.$from.doc.textContent), ...CONSTANT_ITEMS];
  const items = filterItems(catalog, matched.query);
  if (items.length === 0) return null;
  const from = $from.pos - line.length + matched.from;
  return { from, to: $from.pos, items };
}

/** 联想插件：每次视图更新按当前选区重算，浮层跟随光标 */
const suggestPlugin = $prose(
  () =>
    new Plugin({
      view: () => {
        const popup = new SuggestPopup();
        suggestPopup = popup;
        return {
          update(view) {
            /** 输入法合成中不弹联想（候选窗会抢焦点） */
            if (view.composing) return;
            const state = computeSuggest(view.state.selection);
            if (!state) {
              popup.hide();
              return;
            }
            const range = `${state.from}:${state.to}`;
            if (range === suggestDismissed) {
              popup.hide();
              return;
            }
            popup.show(state.items);
            const rect = view.coordsAtPos(state.to);
            popup.place(rect.left, rect.bottom + 4);
          },
          destroy() {
            popup.hide();
            suggestPopup = null;
          },
        };
      },
    }),
);

/** 接受当前联想项：替换半截标识符，函数把光标放进括号内 */
function acceptSuggestion(view: EditorView, state: SuggestState): void {
  const item = suggestPopup?.activeItem ?? state.items[0];
  if (!item) return;
  const text = item.isFunction ? `${item.label}(` : item.label;
  const tr = view.state.tr.insertText(text, state.from, state.to);
  const cursor = state.from + text.length;
  /** 补全常量/变量后光标仍在该词末尾，不再对它自身联想 */
  suggestDismissed = `${cursor - item.label.length}:${cursor}`;
  view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(cursor), 1)).scrollIntoView());
}

/** 表格右键菜单项：[标签, 执行函数] */
type MenuItem = [string, () => boolean | void];

/**
 * 表格右键菜单：挂在 body 上跟随鼠标，点击外部 / Esc / 滚动时关闭。只用 DOM API，不进文档
 */
class TableMenu {
  private dom: HTMLDivElement | null = null;

  private readonly onOutside = (event: MouseEvent) => {
    if (event.target instanceof Element && !this.dom?.contains(event.target)) this.hide();
  };
  private readonly onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') this.hide();
  };
  private readonly onScroll = () => this.hide();

  /** 在鼠标位置弹出，越出视口时向内收 */
  show(items: MenuItem[], x: number, y: number): void {
    this.hide();
    const dom = document.createElement('div');
    dom.className = 'nc-table-menu';
    for (const [label, command] of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nc-table-menu-item';
      button.textContent = label;
      button.addEventListener('click', () => {
        this.hide();
        command();
      });
      dom.append(button);
    }
    document.body.append(dom);
    dom.style.left = `${Math.max(0, Math.min(x, window.innerWidth - dom.offsetWidth - 8))}px`;
    dom.style.top = `${Math.max(0, Math.min(y, window.innerHeight - dom.offsetHeight - 8))}px`;
    this.dom = dom;
    document.addEventListener('mousedown', this.onOutside);
    document.addEventListener('keydown', this.onKey, true);
    window.addEventListener('scroll', this.onScroll, true);
    window.addEventListener('resize', this.onScroll);
  }

  hide(): void {
    this.dom?.remove();
    this.dom = null;
    document.removeEventListener('mousedown', this.onOutside);
    document.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('scroll', this.onScroll, true);
    window.removeEventListener('resize', this.onScroll);
  }
}

let tableMenu: TableMenu | null = null;

/** 表格菜单单例，首次右键时创建 */
function getTableMenu(): TableMenu {
  tableMenu ??= new TableMenu();
  return tableMenu;
}

/**
 * 表格节点视图：真实 table 元素 + 唯一一行可编辑的表名标签 + 右侧加列 / 底部加行入口，行列增删走右键菜单
 * contentDOM 为 tbody，表头行/数据行/单元格由 ProseMirror 按 schema 渲染
 */
class TableView implements NodeView {
  /** 存活中的表格视图，buildDecorations 填完自动表名后统一刷新标签 */
  static alive = new Set<TableView>();

  /** 查找包裹某个表格内 DOM 元素的视图实例 */
  static forDom(el: Element | null): TableView | null {
    const wrap = el?.closest?.('.nc-table-wrap');
    if (!wrap) return null;
    for (const tv of TableView.alive) if (tv.dom === wrap) return tv;
    return null;
  }

  /** 是否正在编辑某个表名标签（焦点在表名 input 上） */
  static editingName(): boolean {
    const active = document.activeElement;
    return active instanceof HTMLInputElement && active.classList.contains('nc-table-name');
  }

  dom: HTMLDivElement;
  contentDOM: HTMLTableSectionElement;
  private node: Node;
  private head: HTMLTableSectionElement;
  private nameEl: HTMLInputElement;
  private hint: HTMLSpanElement;
  private cellHint: HTMLSpanElement;
  private getPos: () => number | undefined;
  private headWidth = 0;
  /** 列宽下限（colgroup 各 col 的宽度）：编辑器有焦点期间各列只增不减，空数组 = 未启用 */
  private columnWidths: number[] = [];
  private colgroupEl!: HTMLTableColElement;
  private cols: HTMLTableColElement[] = [];

  constructor(node: Node, view: EditorView, getPos: () => number | undefined) {
    this.node = node;
    this.getPos = getPos;
    const wrapper = document.createElement('div');
    wrapper.className = 'nc-table-wrap';
    /**
     * 表名用 input 而不是 contenteditable：input 的焦点不是 DOM Range，编辑器不会把它拉回文档选区，
     * 输入、全选、粘贴、输入法都是原生行为，不需要和编辑器抢焦点
     */
    this.nameEl = document.createElement('input');
    this.nameEl.type = 'text';
    this.nameEl.className = 'nc-table-name';
    this.nameEl.spellcheck = false;
    this.nameEl.placeholder = t('表名');
    this.nameEl.autocomplete = 'off';
    this.bindNameEvents(view);
    this.refreshName();
    const table = document.createElement('table');
    this.head = document.createElement('thead');
    this.head.className = 'nc-table-head';
    this.contentDOM = document.createElement('tbody');
    const colgroup = document.createElement('colgroup');
    table.append(colgroup, this.head, this.contentDOM);
    this.colgroupEl = colgroup;
    this.renderHead(TableMap.get(node).width);

    /** 拾取态提示条：只在拾取态可见，告诉用户现在点击 = 插入引用、Esc 退出 */
    this.hint = document.createElement('span');
    this.hint.className = 'nc-table-pick-hint';
    this.hint.textContent = t('点击单元格插入引用 · Shift+点击选区域 · Esc 退出');
    /** 悬停格地址提示：跟随所悬停的单元格显示（表格内 DOM 属性一律不改，避免触发编辑器重绘） */
    this.cellHint = document.createElement('span');
    this.cellHint.className = 'nc-cell-hint';

    /** Excel 式入口：最右侧加一列、最下方加一行，总是追加到末尾；与表格同宽的纵向壳让加行条跟表格等宽 */
    const body = document.createElement('div');
    body.className = 'nc-table-body';
    body.append(table, this.makeAddButton(view, 'nc-table-add-col', t('添加一列'), addColumnAfter));
    const frame = document.createElement('div');
    frame.className = 'nc-table-frame';
    frame.append(body, this.makeAddButton(view, 'nc-table-add-row', t('添加一行'), addRowAfter));
    wrapper.append(this.nameEl, this.hint, this.cellHint, frame);
    wrapper.addEventListener('contextmenu', (event) => this.openMenu(view, event));
    this.dom = wrapper;
    TableView.alive.add(this);
  }

  /** 追加行列的入口按钮：挂在表格外侧，不属于文档内容 */
  private makeAddButton(view: EditorView, className: string, title: string, command: Command): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `nc-table-add ${className}`;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.textContent = '+';
    button.addEventListener('mousedown', (e) => e.preventDefault());
    button.addEventListener('click', () => this.runAt(view, command, this.lastCellOffset()));
    return button;
  }

  /** TableMap 中末行末列单元格的偏移（相对表格内容区起点） */
  private lastCellOffset(): number {
    const { map } = TableMap.get(this.node);
    return map[map.length - 1] ?? 0;
  }

  /**
   * 以表格内某个单元格为目标执行行列命令。cellOffset 相对表格内容区起点（表位置 + 1），
   * TableMap 的偏移指单元格节点本身，+2 才进入其中的段落
   */
  private runAt(view: EditorView, command: Command, cellOffset: number): boolean {
    const pos = this.getPos();
    if (pos === undefined) return false;
    const state = view.state;
    const sel = TextSelection.near(state.doc.resolve(pos + 1 + cellOffset + 2), 1);
    view.focus();
    return command(state.apply(state.tr.setSelection(sel)), view.dispatch);
  }

  /** 表格节点在文档中的位置 */
  tablePos(): number | undefined {
    return this.getPos();
  }

  /** 整表选中（NodeSelection）：此后 Ctrl/Cmd+C / X 原生拷贝/剪切整表，Ctrl/Cmd+↑/↓ 上下移动，Enter 进入首格 */
  private selectWholeTable(view: EditorView): void {
    const pos = this.getPos();
    if (pos === undefined) return;
    view.focus();
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
  }

  /** 右键：按所点单元格的位置弹出行列菜单。点列字母行只有列操作，行落在首个数据行；表头行不可删 */
  private openMenu(view: EditorView, event: MouseEvent): void {
    const pos = this.getPos();
    const target = event.target;
    if (pos === undefined || !(target instanceof Element)) return;
    const map = TableMap.get(this.node);
    const base = pos + 1;
    let row = 1;
    let column = -1;
    if (this.head.contains(target)) {
      const th = target.closest('th');
      if (!th) return;
      column = [...this.head.children].indexOf(th);
    } else if (this.contentDOM.contains(target)) {
      const td = target.closest('td');
      const cell = td ? cellAround(view.state.doc.resolve((view.posAtDOM(td, 0) ?? -1) + 1)) : null;
      if (!td || !cell || cell.pos < base || cell.pos > pos + this.node.nodeSize) return;
      const rect = map.findCell(cell.pos - base);
      row = Math.max(rect.top, 1);
      column = rect.left;
    } else return;
    const offset = map.map[row * map.width + column];
    if (offset === undefined) return;
    event.preventDefault();
    const items: MenuItem[] = [
      [t('选中整表'), () => this.selectWholeTable(view)],
      [t('在上方插入行'), () => this.runAt(view, addRowBefore, offset)],
      [t('在下方插入行'), () => this.runAt(view, addRowAfter, offset)],
      [t('在左侧插入列'), () => this.runAt(view, addColumnBefore, offset)],
      [t('在右侧插入列'), () => this.runAt(view, addColumnAfter, offset)],
      [t('删除行'), () => this.runDelete(view, deleteRow, offset, 'row')],
      [t('删除列'), () => this.runDelete(view, deleteColumn, offset, 'column')],
    ];
    getTableMenu().show(items, event.clientX, event.clientY);
  }

  /**
   * 删除行 / 列：被删范围内的格若被范围外的公式引用，先二次确认（非阻塞浮层），确认后才执行；
   * 确认期间文档可能已变化，执行时由 runAt 重新读取当前状态
   */
  private runDelete(view: EditorView, command: Command, cellOffset: number, axis: 'row' | 'column'): void {
    const pos = this.getPos();
    if (pos === undefined) return;
    const message = deleteImpact(view.state, pos, this.node, cellOffset, axis);
    const run = (): void => {
      this.runAt(view, command, cellOffset);
    };
    if (!message) {
      run();
      return;
    }
    const anchorNode = view.nodeDOM(pos);
    const anchor = (anchorNode instanceof HTMLElement ? anchorNode : this.dom) as HTMLElement;
    void confirmBox()
      .ask(message, anchor?.getBoundingClientRect() ?? null)
      .then((ok) => {
        if (ok) run();
      });
  }

  /** 表名标签：显式名取表格属性，否则显示引擎给的自动名（表N）并标为占位样式；正文引用按此名书写 */
  refreshName(force = false): void {
    const el = this.nameEl;
    if (!force && document.activeElement === el) return;
    const explicit = this.explicitName();
    const pos = this.getPos();
    const name = explicit ?? (pos === undefined ? '' : (tableNames.get(pos) ?? ''));
    el.value = name;
    el.classList.toggle('nc-table-name--auto', explicit === null);
    el.title = name ? `${t('表格名')}: ${name} · ${name}.A1 · ${t('点击修改')}` : t('点击输入表名');
  }

  /** 表格属性里的显式表名，未命名返回 null */
  private explicitName(): string | null {
    const name = this.node.attrs[TABLE_NAME_ATTR];
    return typeof name === 'string' && name ? name : null;
  }

  /**
   * 表名编辑：聚焦时全选（自动名视为占位，清空待输入），回车写回并把光标送到表格后的正文，
   * Esc 还原，失焦写回。空值退回自动命名，非法字符（非标识符）保留原名
   */
  private bindNameEvents(view: EditorView): void {
    const el = this.nameEl;
    el.addEventListener('focus', () => {
      if (this.explicitName() === null) el.value = '';
      el.classList.remove('nc-table-name--auto');
      el.select();
    });
    el.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      this.finishName(view, event.key === 'Enter', true);
    });
    /** 粘贴只收纯文本并去掉空白，与标识符规则一致 */
    el.addEventListener('paste', (event) => {
      event.preventDefault();
      const text = (event.clipboardData?.getData('text/plain') ?? '').replace(/\s+/g, '');
      const { selectionStart, selectionEnd } = el;
      el.setRangeText(text, selectionStart ?? 0, selectionEnd ?? 0, 'end');
    });
    el.addEventListener('drop', (event) => event.preventDefault());
    el.addEventListener('blur', () => this.finishName(view, true, false));
  }

  /**
   * 结束表名编辑：写回（或还原）；moveOut 时把光标送到表格之后的正文。
   * 表格已被移出文档（剪切/撤销/重做）时视图已销毁但 input 的 blur 仍会触发，此时只还原不移动
   */
  private finishName(view: EditorView, commit: boolean, moveOut: boolean): void {
    if (!TableView.alive.has(this)) return;
    if (commit) this.commitName(view);
    else this.refreshName(true);
    const pos = this.getPos();
    if (!moveOut || pos === undefined || !TableView.alive.has(this)) return;
    const { doc } = view.state;
    const end = pos + this.node.nodeSize;
    if (end > doc.content.size) return;
    const after = TextSelection.near(doc.resolve(end), 1);
    view.focus();
    view.dispatch(view.state.tr.setSelection(after).scrollIntoView());
  }

  /** 把标签文本写回表格 name 属性并恢复展示 */
  private commitName(view: EditorView): void {
    const current = this.explicitName();
    const text = this.nameEl.value.replace(/\s+/g, '');
    const name = text === '' ? null : TABLE_NAME_RE.test(text) ? text : current;
    const pos = this.getPos();
    if (pos === undefined || name === current) {
      this.refreshName();
      return;
    }
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, [TABLE_NAME_ATTR]: name }));
    this.refreshName();
  }

  /** 在单元格上方显示其完整地址 */
  showCellHint(td: HTMLElement, text: string): void {
    const el = this.cellHint;
    if (el.textContent !== text) el.textContent = text;
    el.style.left = `${td.offsetLeft + td.offsetWidth / 2}px`;
    el.style.top = `${td.offsetTop}px`;
    el.dataset.show = '1';
  }

  hideCellHint(): void {
    if (this.cellHint.dataset.show) delete this.cellHint.dataset.show;
  }

  destroy(): void {
    TableView.alive.delete(this);
  }

  /**
   * 列宽下限：编辑态的公式格（公式 + 结果并排）比展示态宽，切换编辑格时两列一缩一伸，整张表横向跳动。
   * 在 DOM 更新前记下首行各列的实际宽度，与已有下限逐列取大。
   * 必须由 colgroup 承载：td 在编辑器的 contentDOM 里，改它的属性会被 DOMObserver 当成文档变动触发重绘
   */
  captureColumnFloor(): void {
    const cells = this.contentDOM.rows[0]?.cells;
    if (!cells?.length) return;
    const widths = Array.from(cells, (cell, i) =>
      Math.max(Math.ceil(cell.getBoundingClientRect().width), this.columnWidths[i] ?? 0),
    );
    /** 列宽下限落到 col 上：自动布局下 col 宽度即列的最小宽度，内容更宽时仍可撑开 */
    widths.forEach((width, i) => {
      const col = this.cols[i];
      if (col && col.style.width !== `${width}px`) col.style.width = `${width}px`;
    });
    this.columnWidths = widths;
  }

  /** 失焦回到展示态布局：解除列宽下限 */
  releaseColumnFloor(): void {
    this.columnWidths = [];
    for (const col of this.cols) col.style.width = '';
  }

  /** 表头的列字母行（A、B、C…），列数与数据列一致，左侧留出行号的缩进 */
  private renderHead(width: number): void {
    if (width === this.headWidth) return;
    this.headWidth = width;
    /** 列数变了：colgroup 重建，已有的列宽下限失效 */
    this.columnWidths = [];
    this.cols = Array.from({ length: width }, () => document.createElement('col'));
    this.colgroupEl.replaceChildren(...this.cols);
    const cells: HTMLTableCellElement[] = [];
    for (let i = 0; i < width; i++) {
      const cell = document.createElement('th');
      cell.className = 'nc-table-coord';
      cell.textContent = columnLabel(i);
      cells.push(cell);
    }
    this.head.replaceChildren(...cells);
  }

  update(node: Node): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.renderHead(TableMap.get(node).width);
    this.refreshName();
    return true;
  }

  /**
   * 表名标签、入口按钮不属于文档内容，其 DOM 变动不交给编辑器处理；
   * 标签（input）内的选区变化同样忽略，否则编辑器会把光标重新落到表格里
   */
  ignoreMutation(mutation: ViewMutationRecord): boolean {
    if (mutation.type === 'selection') {
      return mutation.target instanceof Element && !this.contentDOM.contains(mutation.target);
    }
    return !this.contentDOM.contains(mutation.target);
  }

  /** 表名标签、列字母行、入口按钮上的事件由本视图接管，不落到编辑器的正文光标上 */
  stopEvent(event: Event): boolean {
    const target = event.target;
    return target instanceof Element && !this.contentDOM.contains(target) && this.dom.contains(target);
  }
}

const tableViewPlugin = $view(tableSchema.node, () => (node, view, getPos) => new TableView(node, view, getPos));

/**
 * 行内 hardbreak（Markdown 软换行）默认渲染成一个空格，这里改为真正的换行符，
 * 让逐行书写的计算笔记每行独占一行；正文为 pre-wrap，换行符会被原样显示。
 * 行尾结果 chip 通过节点装饰器传入，画在换行符之前
 */
const hardbreakViewPlugin = $view(hardbreakSchema.node, () => (node, _view, _getPos, decorations) => {
  const dom = document.createElement('span');
  dom.dataset.type = 'hardbreak';
  const chip = document.createElement('span');

  /** 按节点装饰器刷新 chip，并保证 chip 在换行符之前 */
  const render = (decos: readonly Decoration[]) => {
    const spec = decos.find((d) => d.spec?.chip)?.spec as { chip: Chip; margin: number } | undefined;
    chip.className = spec ? takeChipClass(spec.chip) : 'nc-chip nc-chip--hidden';
    chip.textContent = spec?.chip.text ?? '';
    chip.style.marginLeft = `${spec?.margin ?? 0}px`;
    dom.replaceChildren(chip, document.createTextNode(node.attrs.isInline ? '\n' : ''));
  };

  const view: NodeView = {
    dom,
    update(next, decos) {
      if (next.type !== node.type) return false;
      node = next;
      render(decos);
      return true;
    },
  };
  render(decorations);
  return view;
});

/** 引用 token 的字符：单元格地址、表名、区域冒号 */
const REF_CHAR_RE = /[A-Za-z0-9_一-龥:.]/;

/**
 * 光标紧邻的引用 token 范围（段落内偏移）：单元格 `B2` 或区域 `B2:B5`、`A:A`，解析结果一并返回。
 * Excel 习惯——光标落在某个引用上（如 B|3）时点击其他单元格，整体替换该引用而不是硬插进去
 */
function adjacentCellRef(parent: Node, offset: number): { from: number; to: number; ref: Reference } | null {
  const text = parent.textContent;
  const tokenAt = (caret: number) => {
    let from = caret;
    let to = caret;
    while (from > 0 && REF_CHAR_RE.test(text[from - 1] ?? '')) from--;
    while (to < text.length && REF_CHAR_RE.test(text[to] ?? '')) to++;
    const ref = parseReference(text.slice(from, to));
    return ref ? { from, to, ref } : null;
  };
  /** 从光标处向两侧扩展出完整 token，光标在 token 内部或紧贴其前后都能命中 */
  return tokenAt(offset);
}

/**
 * 把点击命中结果解析为所在单元格的 ResolvedPos。
 * posAtCoords 的 inside/pos 可能正好落在单元格边界上，cellAround 对边界位置返回 null，
 * 因此依次尝试 inside、pos 与它们后一位，命中任一即可
 */
function resolveCell(doc: Node, hit: { pos: number; inside: number }): ResolvedPos | null {
  for (const p of [hit.inside, hit.pos, hit.inside + 1, hit.pos + 1]) {
    if (p < 0 || p > doc.content.size) continue;
    const cell = cellAround(doc.resolve(p));
    if (cell) return cell;
  }
  return null;
}

/**
 * 点单元格是否属于引用拾取场景：光标所在格处于拾取态，或正文里光标紧跟在 @（可带半截表名）之后
 * （与 onEditorMouseDown 的判定同源，捕获层的导航接管据此放行）
 */
function isRefPicking(state: EditorState): boolean {
  const { $from } = state.selection;
  if (!$from.parent.isTextblock) return false;
  if (selectionInCell($from)) return PICK_KEY.getState(state) !== null;
  const text = $from.parent.textContent;
  const at = text.lastIndexOf('@', $from.parentOffset - 1);
  return at !== -1 && !/\s/.test(text.slice(at, $from.parentOffset));
}

/**
 * 引用拾取：点击单元格把它的引用写进当前的公式上下文，并阻止光标移动。
 * - 拾取态（光标所在单元格本次键入过字符且为公式）内点击：同表写 B2，跨表写 表名.B2
 * - 正文里光标紧跟在 @（可带半截表名）之后点击：把 @ 替换为 @表名.B2；其余点击正常移动光标，
 *   保证从正文点进单元格的导航不被劫持
 * - 非拾取态时点击单元格一律正常移动光标（对应 Excel 未进入公式编辑时的导航）
 * - 有选区：替换选中内容；光标落在某个引用 token 上：整体替换该 token（Excel 行为，避免得到 BC33 这类坏引用）
 * 必须走 handleDOMEvents.mousedown：这是选区变化之前唯一的拦截点，PM 处理后公式上下文已丢失
 */
function onEditorMouseDown(view: EditorView, event: MouseEvent): boolean {
  if (event.button !== 0) return false;
  const { selection } = view.state;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return false;

  const text = $from.parent.textContent;
  const inCell = selectionInCell($from);
  /** 正文模式下光标前的 @ 位置，-1 表示不在 @ 之后 */
  const at = inCell ? -1 : text.lastIndexOf('@', $from.parentOffset - 1);
  const mention = at !== -1 && !/\s/.test(text.slice(at, $from.parentOffset));
  /** 拾取上下文：单元格处于拾取态，或正文 @ 之后 */
  const picking = inCell && PICK_KEY.getState(view.state) !== null;

  const targetEl = event.target as HTMLElement | null;
  /**
   * 非拾取态下点到展示态的值 chip：交给 PM 把光标移过去（进入编辑态），
   * 拾取态下则不拦，目标格即便在展示态也要能被引用（捕获层在拾取态同样放行到这里）
   */
  if (!picking && targetEl?.closest?.('.nc-chip--formula')) return false;
  /** 既非拾取态也不在正文 @ 之后：不是引用拾取场景，交给 PM 正常移动光标 / 选中单元格 */
  if (!picking && !mention) return false;

  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit) return false;
  const current = cellAround($from);
  const target = resolveCell(view.state.doc, hit);
  if (!target || target.pos === current?.pos) return false;
  const targetTable = tableNamedAt(view.state.doc, target.pos);
  if (!targetTable) return false;

  const table = findTable(target)!;
  const map = TableMap.get(table.node);
  const { left, top } = map.findCell(target.pos - table.start);
  const cell = columnLabel(left) + (top + 1);
  /** 跨表引用必须带表名；同表引用只写单元格地址 */
  const qualified = current ? !inSameTable(current, target) : true;
  const ref = qualified ? `${targetTable.name}.${cell}` : cell;

  /** 写入范围：选区 > 光标所在引用 token / 半截 @引用 > 光标位置 */
  let from = $from.pos;
  let to = $from.pos;
  if (selection.from !== selection.to) {
    ({ from, to } = selection);
  } else if (mention) {
    from = $from.pos - ($from.parentOffset - at);
  } else if (text.startsWith('=')) {
    const token = adjacentCellRef($from.parent, $from.parentOffset);
    if (token) {
      const paraFrom = $from.pos - $from.parentOffset;
      from = paraFrom + token.from;
      to = paraFrom + token.to;
      /**
       * Shift+点击：把紧贴光标前的引用扩成区域（B2 → B2:B5），已是区域则改写尾地址（B2:B5 → B2:B7）。
       * 仅当光标紧跟在引用之后、且点击的是同一张表时生效，否则退回普通插入
       */
      const headTable = token.ref.table ?? (current ? tableNamedAt(view.state.doc, current.pos)?.name : undefined);
      if (event.shiftKey && to === $from.pos && headTable === targetTable.name) {
        const head = text.slice(token.from, token.to).split(':')[0]!;
        event.preventDefault();
        view.dispatch(view.state.tr.insertText(`${head}:${cell}`, from, to).scrollIntoView());
        view.focus();
        return true;
      }
    }
  }
  const prefix = !inCell ? '@' : '';

  event.preventDefault();
  view.dispatch(view.state.tr.insertText(prefix + ref, from, to).scrollIntoView());
  view.focus();
  return true;
}

/** 循环焦点：hover 或点击锁定的循环 chip 所在格（全局键 `表名!B2`） */
interface CycleFocus {
  cell: string;
  /** 点击锁定：鼠标移开仍保持高亮并显示链路提示 */
  locked: boolean;
}

/** 循环焦点插件状态：焦点 + 环上各格的节点装饰器；只在焦点变化或结果重建时生成 */
interface CycleState {
  focus: CycleFocus;
  /** 环的本表可读链路，提示浮层用 */
  text: string;
  deco: DecorationSet;
}

const CYCLE_KEY = new PluginKey<CycleState | null>('noteCalcCycleFocus');

/** 事件目标所在的循环 chip 对应的格（全局键），不是循环 chip 返回 null */
function cycleChipCell(event: Event): string | null {
  const target = event.target instanceof Element ? event.target.closest('.nc-chip--cycle') : null;
  return target instanceof HTMLElement ? (target.dataset.cell ?? null) : null;
}

/** 编辑器 DOM 里某个格的循环 chip */
function cycleChipOf(dom: HTMLElement, cell: string): HTMLElement | null {
  for (const chip of dom.querySelectorAll<HTMLElement>('.nc-chip--cycle')) if (chip.dataset.cell === cell) return chip;
  return null;
}

/** 某格最近的计算结果里的循环链路：不在环上 / 尚无结果返回 null */
function cycleAt(cell: string): CellCycle | null {
  const bang = cell.lastIndexOf('!');
  const table = calculator.tableRegistry?.byName.get(cell.slice(0, bang));
  const ref = parseCellReference(cell.slice(bang + 1));
  if (!table || !ref) return null;
  return lastResults[table.startLine]?.table?.rows[ref.row - 1]?.[columnNumber(ref.column)]?.cycle ?? null;
}

/** 格所在表的名字（全局键 `表名!B2` 的前缀） */
function tableOfCellKey(cell: string): string {
  return cell.slice(0, cell.lastIndexOf('!'));
}

/** 生成循环焦点状态：环落在该表的格加节点装饰器，当前格另加来源 class；环已不存在返回 null */
function cycleStateFor(state: EditorState, focus: CycleFocus): CycleState | null {
  const cycle = cycleAt(focus.cell);
  const name = tableOfCellKey(focus.cell);
  if (!cycle) return null;
  const tablePos = tablePosByName(name);
  if (tablePos === null) return null;
  const node = state.doc.nodeAt(tablePos);
  if (!node) return null;
  const decorations: Decoration[] = [];
  applyCycleRing(decorations, cycleCellRanges(node, name, cycle, focus.cell), tablePos);
  return { focus, text: cycleChain(cycle, name), deco: DecorationSet.create(state.doc, decorations) };
}

/**
 * 循环引用可视化：hover 循环 chip 高亮同表环上各格；点击锁定并在 chip 下方提示链路，
 * 再点 / Esc / 选区离开该表解锁。只在焦点变化、结果重建或文档映射时更新，不参与逐事务的装饰器重建
 */
const cyclePlugin = $prose(
  () =>
    new Plugin<CycleState | null>({
      key: CYCLE_KEY,
      state: {
        init: (): CycleState | null => null,
        apply(tr, value, _old, newState) {
          const meta = tr.getMeta(CYCLE_KEY);
          if (meta !== undefined) return meta ? cycleStateFor(newState, meta) : null;
          if (!value) return null;
          /** 结果重建后环可能已解除：焦点格不再在环上即清掉 */
          if (tr.getMeta(RESULT_KEY) && !cycleAt(value.focus.cell)) return null;
          /** 锁定态下选区离开该表即解锁 */
          if (
            value.focus.locked &&
            tr.selectionSet &&
            tableNamedAt(newState.doc, newState.selection.from)?.name !== tableOfCellKey(value.focus.cell)
          )
            return null;
          return { focus: value.focus, text: value.text, deco: value.deco.map(tr.mapping, tr.doc) };
        },
      },
      props: {
        decorations: (state) => CYCLE_KEY.getState(state)?.deco ?? DecorationSet.empty,
        handleDOMEvents: {
          mouseover(view, event) {
            const cell = cycleChipCell(event);
            const current = CYCLE_KEY.getState(view.state);
            if (!cell || current?.focus.cell === cell) return false;
            view.dispatch(view.state.tr.setMeta(CYCLE_KEY, { cell, locked: false } satisfies CycleFocus));
            return false;
          },
          mouseout(view, event) {
            const current = CYCLE_KEY.getState(view.state);
            if (!current || current.focus.locked || cycleChipCell(event) !== current.focus.cell) return false;
            const from = event.target instanceof Element ? event.target : null;
            /** 在 chip 内部移动（target 不变）不算离开 */
            if (!from || event.relatedTarget === event.target) return false;
            view.dispatch(view.state.tr.setMeta(CYCLE_KEY, null));
            return false;
          },
          /** 点击循环 chip：切换锁定；不交给 PM 把光标移进单元格 */
          mousedown(view, event) {
            const cell = event.button === 0 ? cycleChipCell(event) : null;
            if (!cell) return false;
            const current = CYCLE_KEY.getState(view.state);
            const locked = !(current?.focus.cell === cell && current.focus.locked);
            event.preventDefault();
            view.dispatch(view.state.tr.setMeta(CYCLE_KEY, { cell, locked } satisfies CycleFocus));
            return true;
          },
        },
        /** Esc 解除锁定（未锁定时清掉 hover 焦点） */
        handleKeyDown(view, event) {
          const current = CYCLE_KEY.getState(view.state);
          if (event.key !== 'Escape' || !current) return false;
          const next: CycleFocus | null = current.focus.locked ? { cell: current.focus.cell, locked: false } : null;
          view.dispatch(view.state.tr.setMeta(CYCLE_KEY, next));
          return true;
        },
      },
      /**
       * 锁定时把链路提示贴在 chip 下方；滚动 / 缩放隐藏后由下次更新重新定位。
       * 点击 chip 锁定时 mousedown 被拦截，编辑器没有焦点，Esc 到不了 PM 的 handleKeyDown，
       * 所以锁定期间在 document 捕获阶段监听 Esc 解锁，解锁 / 销毁时移除
       */
      view: () => {
        const hint = new CellHint('nc-cycle-hint');
        /** 当前挂着的 document 级 Esc 监听的解绑函数，未锁定时为 null */
        let unlisten: (() => void) | null = null;
        return {
          update(view) {
            const state = CYCLE_KEY.getState(view.state);
            const locked = state?.focus.locked === true;
            if (!locked) unlisten?.();
            unlisten = null;
            if (!locked) {
              hint.hide();
              return;
            }
            if (!unlisten) {
              const onKeydown = (event: KeyboardEvent): void => {
                if (event.key !== 'Escape') return;
                const current = CYCLE_KEY.getState(view.state);
                if (current?.focus.locked) view.dispatch(view.state.tr.setMeta(CYCLE_KEY, null));
              };
              document.addEventListener('keydown', onKeydown, true);
              unlisten = () => document.removeEventListener('keydown', onKeydown, true);
            }
            const chip = cycleChipOf(view.dom, state.focus.cell);
            if (chip) hint.show(`${t('循环')}: ${state.text}`, chip.getBoundingClientRect());
            else hint.hide();
          },
          destroy() {
            unlisten?.();
            unlisten = null;
            hint.hide();
          },
        };
      },
    }),
);

/** 二次确认浮层，按需创建、复用 */
let confirmBoxInstance: ConfirmBox | null = null;
function confirmBox(): ConfirmBox {
  confirmBoxInstance ??= new ConfirmBox((key) => t(key));
  return confirmBoxInstance;
}

/** 光标所在格的全局键 `表名!B2`（选区落在单元格内部的文本块里才有值），否则为空串 */
function focusCellKey(state: EditorState): { key: string; table: string; cellPos: number } | null {
  const { $from } = state.selection;
  if (!$from.parent.isTextblock) return null;
  const $cell = cellAround($from);
  if (!$cell) return null;
  const named = tableNamedAt(state.doc, $cell.pos + 1);
  const table = findTable($from);
  if (!named || !table) return null;
  const { left, top } = TableMap.get(table.node).findCell($cell.pos - table.start);
  return { key: cellKey(named.name, `${columnLabel(left)}${top + 1}`), table: named.name, cellPos: $cell.pos };
}

/** 引用追踪插件状态：光标公式格的上游格节点装饰器 */
interface TraceState {
  /** 生成装饰器时的光标格与公式文本，都相同则不重算 */
  cell: string;
  formula: string;
  deco: DecorationSet;
}

const TRACE_KEY = new PluginKey<TraceState>('noteCalcRefTrace');

/** 光标所在公式格引用的上游格（含跨表）加 `nc-ref-upstream` 节点装饰器，公式格自身加来源 class */
function traceStateFor(state: EditorState): TraceState {
  const focus = focusCellKey(state);
  if (!focus) return { cell: '', formula: '', deco: DecorationSet.empty };
  const text = state.selection.$from.parent.textContent;
  const formula = text.trimStart().slice(1);
  if (!text.trimStart().startsWith('=')) return { cell: focus.key, formula: '', deco: DecorationSet.empty };
  /** 按上游格所在的表分组，每张表只遍历一次表格节点；公式格自身也纳入，才能带上来源 class */
  const byTable = new Map<string, string[]>([[focus.table, [focus.key]]]);
  for (const key of calculator.upstreamOf(focus.table, formula)) {
    const name = tableOfCellKey(key);
    const group = byTable.get(name);
    if (group) group.push(key);
    else byTable.set(name, [key]);
  }
  const decorations: Decoration[] = [];
  for (const [name, keys] of byTable) {
    const tablePos = tablePosByName(name);
    const node = tablePos === null ? undefined : state.doc.nodeAt(tablePos);
    if (node && tablePos !== null)
      applyCellRanges(
        decorations,
        cellRangesOf(node, name, keys, focus.key),
        tablePos,
        'nc-ref-upstream',
        'nc-ref-upstream-source',
      );
  }
  return { cell: focus.key, formula, deco: DecorationSet.create(state.doc, decorations) };
}

/**
 * 清空了有下游的格：给 toast 加撤销按钮（PM history）。只在事务应用时同步判定，
 * 此刻计算层的依赖索引还是改动前的（本插件注册在结果插件之前）
 */
function notifyClearedCell(tr: Transaction): void {
  if (!tr.docChanged || !calculator.tableRegistry) return;
  if (!tr.steps.every((step) => step instanceof ReplaceStep || step instanceof ReplaceAroundStep)) return;
  const index = calculator.dependencyIndex;
  for (const [i, step] of tr.steps.entries()) {
    /**
     * 第 i 个 step 的位置在「前 i 步应用后」的中间文档里：先经前序步骤的逆映射回到 tr.before，
     * 再经第 i 步及之后的步骤映射到 tr.doc（加列 / 加行是每行 / 每列一个 step 的多步事务）
     */
    const beforeCell = cellAround(tr.before.resolve(tr.mapping.slice(0, i).invert().map(step.from, 1)));
    const afterPos = Math.min(tr.mapping.slice(i).map(step.from, 1), tr.doc.content.size);
    const afterCell = cellAround(tr.doc.resolve(afterPos));
    if (!beforeCell || !afterCell) continue;
    const beforeText = tr.before.nodeAt(beforeCell.pos)?.textContent ?? '';
    const afterText = tr.doc.nodeAt(afterCell.pos)?.textContent ?? '';
    if (beforeText === '' || afterText !== '') continue;
    const table = findTable(tr.before.resolve(beforeCell.pos + 1));
    if (!table) continue;
    const name = tableNameOf(tr.before, table);
    const { left, top } = TableMap.get(table.node).findCell(beforeCell.pos - table.start);
    const address = `${columnLabel(left)}${top + 1}`;
    const downstream = index.downstream.get(cellKey(name, address));
    if (!downstream?.size) continue;
    const refs = referenceList(downstream, name, 5, (n) => t('等 {n} 处', { n }));
    toast.add({
      variant: 'warn',
      summary: t('已清空 {cell}', { cell: address }),
      detail: t('它被 {refs} 引用', { refs }),
      life: 8000,
      action: {
        label: t('撤销'),
        handler: () => {
          const view = getView();
          if (view && undoDepth(view.state) > 0) undo(view.state, view.dispatch);
        },
      },
    });
  }
}

/** 下游引用提示文案：`被 C3、C5 引用`（本表省略表名，超过 5 个显示「等 N 处」）；无下游返回空串 */
function downstreamText(focus: { key: string; table: string }): string {
  if (!calculator.tableRegistry) return '';
  const downstream = calculator.dependencyIndex.downstream.get(focus.key);
  if (!downstream?.size) return '';
  return t('被 {refs} 引用', { refs: referenceList(downstream, focus.table, 5, (n) => t('等 {n} 处', { n })) });
}

/**
 * 引用追踪：光标进入公式格时高亮其上游格；光标所在格有下游时在格右上角提示「谁依赖我」；
 * 清空有下游的格时 toast + 撤销。上游高亮只在光标格 / 公式文本 / 文档变化时重算，
 * 不参与逐事务的装饰器重建；下游提示在视图更新里按光标格变化重定位
 */
const refTracePlugin = $prose(
  () =>
    new Plugin<TraceState>({
      key: TRACE_KEY,
      state: {
        init: (_value, state) => traceStateFor(state),
        apply(tr, value, _old, state) {
          notifyClearedCell(tr);
          const meta = tr.getMeta(TRACE_KEY);
          if (meta === null) return { cell: '', formula: '', deco: DecorationSet.empty };
          if (meta === true || tr.docChanged || tr.selectionSet) {
            const focus = focusCellKey(state);
            /** 光标格与公式文本都没变（格内移动光标）时沿用旧装饰器 */
            if (
              !tr.docChanged &&
              focus &&
              value.cell === focus.key &&
              value.formula === state.selection.$from.parent.textContent.trimStart().slice(1)
            )
              return { cell: value.cell, formula: value.formula, deco: value.deco.map(tr.mapping, tr.doc) };
            return traceStateFor(state);
          }
          return { cell: value.cell, formula: value.formula, deco: value.deco.map(tr.mapping, tr.doc) };
        },
      },
      props: {
        decorations: (state) => TRACE_KEY.getState(state)?.deco ?? DecorationSet.empty,
      },
      view(view) {
        const hint = new CellHint('nc-ref-hint');
        /** 上次显示时的光标格与文案，相同则不重建浮层 */
        let shownCell = '';
        let shownText = '';
        const update = (): void => {
          const focus = focusCellKey(view.state);
          const text = focus ? downstreamText(focus) : '';
          if (!focus || !text) {
            shownCell = '';
            shownText = '';
            hint.hide();
            return;
          }
          /** 文案没变且浮层还在：不动；滚动 / 缩放隐藏后由本次更新重新定位 */
          if (focus.key === shownCell && text === shownText && hint.isOpen) return;
          const td = view.nodeDOM(focus.cellPos);
          if (!(td instanceof HTMLElement)) {
            hint.hide();
            return;
          }
          shownCell = focus.key;
          shownText = text;
          hint.show(text, td.getBoundingClientRect(), 'above-right');
        };
        /** 失焦清掉上游高亮与提示，回到编辑器恢复 */
        const onBlur = (): void => view.dispatch(view.state.tr.setMeta(TRACE_KEY, null));
        const onFocus = (): void => view.dispatch(view.state.tr.setMeta(TRACE_KEY, true));
        view.dom.addEventListener('blur', onBlur);
        view.dom.addEventListener('focus', onFocus);
        return {
          update,
          destroy() {
            view.dom.removeEventListener('blur', onBlur);
            view.dom.removeEventListener('focus', onFocus);
            hint.hide();
          },
        };
      },
    }),
);

/**
 * 删除行 / 列的影响文案：被删范围内的格若被范围外的公式引用，返回确认文案，否则 null。
 * 只查依赖索引的下游表
 */
function deleteImpact(
  state: EditorState,
  tablePos: number,
  node: Node,
  cellOffset: number,
  axis: 'row' | 'column',
): string | null {
  if (!calculator.tableRegistry) return null;
  const named = tableNamedAt(state.doc, tablePos + 1);
  if (!named) return null;
  const map = TableMap.get(node);
  const { left, top } = map.findCell(cellOffset);
  const keys: string[] = [];
  if (axis === 'row') for (let c = 0; c < map.width; c++) keys.push(cellKey(named.name, `${columnLabel(c)}${top + 1}`));
  else for (let r = 0; r < map.height; r++) keys.push(cellKey(named.name, `${columnLabel(left)}${r + 1}`));
  const removed = new Set(keys);
  const index = calculator.dependencyIndex;
  const entries: string[] = [];
  for (const key of keys) {
    const outside = [...(index.downstream.get(key) ?? [])].filter((dep) => !removed.has(dep));
    if (outside.length)
      entries.push(
        `${referenceList([key], named.name, 1, (n) => String(n))} ${t('被')} ${referenceList(outside, named.name, 5, (n) => t('等 {n} 处', { n }))} ${t('引用')}`,
      );
  }
  if (!entries.length) return null;
  const head = axis === 'row' ? t('将删除第 {n} 行', { n: top + 1 }) : t('将删除第 {c} 列', { c: columnLabel(left) });
  return `${head}，${t('其中')} ${entries.join('；')}，${t('删除后这些公式会报错，确定？')}`;
}

/** 本事务的文本替换步骤是否真的改动了光标所在段落：整篇替换 / 恢复文档不算键入 */
function stepsTouchParagraph(tr: Transaction, paraFrom: number, paraTo: number): boolean {
  /** 新文档的位置反查回旧文档，才能与各步骤在旧文档上的范围比较 */
  const invert = tr.mapping.invert();
  const from = invert.map(paraFrom, -1);
  const to = invert.map(paraTo, 1);
  return tr.steps.some((step) => {
    if (!(step instanceof ReplaceStep) && !(step instanceof ReplaceAroundStep)) return false;
    /** 步骤在旧文档上的范围；该步骤之后还有步骤时是近似值，键入路径每事务只有一个步骤 */
    return step.from <= to && step.to >= from;
  });
}

/**
 * 拾取态：光标所在单元格本次被键入过字符、且内容为公式时开启（对应 Excel 「正在输入公式」）。
 * 光标离开该单元格、按 Esc、或内容不再是公式时关闭。仅光标落在公式格上不算拾取态，
 * 否则用户无法点进其他单元格编辑
 */
const pickPlugin = $prose(
  () =>
    new Plugin<PickState | null>({
      key: PICK_KEY,
      state: {
        init: (): PickState | null => null,
        apply(tr, value, _old, state) {
          /** 开启：本事务显式设置；保持：上一事务已处于拾取态；或本事务让光标格文本刚变成 = 开头（与输入路径无关，输入法 composition 也覆盖） */
          const meta = tr.getMeta(PICK_KEY);
          const { $from } = state.selection;
          const typedFormula =
            meta === undefined &&
            value === null &&
            tr.docChanged &&
            $from.parent.textContent.trimStart().startsWith('=') &&
            cellAround($from) !== null &&
            stepsTouchParagraph(
              tr,
              $from.pos - $from.parentOffset,
              $from.pos - $from.parentOffset + $from.parent.nodeSize - 2,
            );
          const active = meta !== undefined ? meta : value !== null || typedFormula;
          if (!active) return null;
          const $cell = cellAround($from);
          /** 公式被删掉（不再以 = 开头）即退出 */
          if (!$cell || !$from.parent.textContent.startsWith('=')) return null;
          /** 保持在拾取态时，光标必须仍在原拾取格内 */
          if (meta === undefined && value && $cell.pos !== value.cellPos) return null;
          if (value && value.cellPos === $cell.pos) return value;
          /** cellAround 解析到行层，pos 指向紧邻的单元格节点 */
          const cell = $cell.nodeAfter;
          if (!cell) return null;
          return {
            cellPos: $cell.pos,
            deco: DecorationSet.create(state.doc, [
              Decoration.node($cell.pos, $cell.pos + cell.nodeSize, { class: 'nc-cell-picking' }),
            ]),
          };
        },
      },
      props: {
        decorations: (state) => PICK_KEY.getState(state)?.deco ?? DecorationSet.empty,
        /** 拾取态下悬停单元格时提示引用地址，用户不必自己算行列号 */
        handleDOMEvents: {
          mouseover(view, event) {
            if (PICK_KEY.getState(view.state) === null) return false;
            const target = event.target as HTMLElement | null;
            const td = target?.closest?.('td, th') as HTMLElement | null;
            const tv = TableView.forDom(td);
            if (!td || !tv) return false;
            const cell = resolveCell(view.state.doc, { pos: view.posAtDOM(td, 0) ?? 0, inside: 0 });
            const named = cell ? tableNamedAt(view.state.doc, cell.pos) : null;
            const table = cell ? findTable(cell) : null;
            if (!cell || !named || !table) return false;
            const { left, top } = TableMap.get(table.node).findCell(cell.pos - table.start);
            tv.showCellHint(td, `${named.name}.${columnLabel(left)}${top + 1}`);
            return false;
          },
          mouseout(_view, event) {
            TableView.forDom(event.target instanceof Element ? event.target : null)?.hideCellHint();
            return false;
          },
        },
        /** Esc 退出拾取态 */
        handleKeyDown(view, event) {
          if (event.key !== 'Escape' || PICK_KEY.getState(view.state) === null) return false;
          view.dispatch(view.state.tr.setMeta(PICK_KEY, null));
          return true;
        },
      },
      /** 拾取态结束（Esc / 点击正文 / 公式被删）时收起所有悬停提示，鼠标不动不会触发 mouseout */
      view: () => ({
        update: (view) => {
          if (PICK_KEY.getState(view.state) === null) for (const tv of TableView.alive) tv.hideCellHint();
        },
      }),
    }),
);

/**
 * 表格与正文之间的移动、整表选中与整表拷贝/剪切/粘贴/上下移动。
 * 表格是 isolating 块节点，没有这些路径时用户会被锁在表格里或表格前后无处落光标
 */
const tableOpsPlugin = $prose(
  () =>
    new Plugin({
      props: {
        /**
         * 点到表格视图自给的非单元格区域（表名下方、表格右侧空白）时，把光标送到表格前/后最近的正文位置；
         * 那里没有可落的段落就建一个
         */
        handleDOMEvents: {
          mousedown(view, event) {
            if (event.button !== 0 || !(event.target instanceof Element)) return false;
            const wrap = event.target.closest('.nc-table-wrap');
            if (!wrap || event.target.closest('table, .nc-table-name, .nc-table-add')) return false;
            const tv = TableView.forDom(wrap);
            const pos = tv?.tablePos();
            if (!tv || pos === undefined) return false;
            event.preventDefault();
            /** 点击位置在表格上方去表前，否则去表后 */
            const body = wrap.querySelector('.nc-table-body');
            const toBefore = body && event.clientY < body.getBoundingClientRect().top;
            placeCursorBesideTable(view, pos, toBefore ? 'before' : 'after');
            return true;
          },
        },
        /**
         * Alt+↑/↓ 从表格首/末行跳到表前/后的正文（无段落则建）；
         * 整表选中时 Ctrl/Cmd+↑/↓ 把整表往前/后移一个块位，Enter 进入首格
         */
        handleKeyDown(view, event) {
          const { selection } = view.state;
          if (selection instanceof NodeSelection && selection.node.type.name === 'table') {
            if (event.key === 'Enter') {
              const inside = selection.from + 2;
              const tr = view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(inside), 1));
              view.dispatch(tr.scrollIntoView());
              return true;
            }
            if ((event.metaKey || event.ctrlKey) && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
              return moveTable(view, selection, event.key === 'ArrowUp' ? -1 : 1);
            }
            return false;
          }
          if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            const table = findTable(selection.$from);
            if (!table) return false;
            return placeCursorBesideTable(view, table.pos, event.key === 'ArrowUp' ? 'before' : 'after');
          }
          return false;
        },
      },
    }),
);

/**
 * 把光标送到表格前/后最近的正文位置；那里没有可落的段落就先建一个。
 * PM 的 TextSelection.near 对空文档返回文档开头，不是段落，所以要先确保段落存在
 */
function placeCursorBesideTable(view: EditorView, tablePos: number, side: 'before' | 'after'): boolean {
  const { doc } = view.state;
  const tableNode = doc.nodeAt(tablePos);
  if (!tableNode) return false;
  const end = tablePos + tableNode.nodeSize;
  const target = side === 'before' ? tablePos : end;
  const $target = doc.resolve(target);
  const near = TextSelection.near($target, side === 'before' ? -1 : 1);
  /** 近旁已是可落的文本块（且不在表格里）就直接去 */
  if (near.$from.parent.isTextblock && cellAround(near.$from) === null) {
    view.dispatch(view.state.tr.setSelection(near).scrollIntoView());
    view.focus();
    return true;
  }
  /** 否则在该侧插入一个空段落并把光标放进去 */
  const para = view.state.schema.nodes.paragraph?.create();
  if (!para) return false;
  const tr = view.state.tr.insert(target, para);
  tr.setSelection(TextSelection.create(tr.doc, target + 1));
  view.dispatch(tr.scrollIntoView());
  view.focus();
  return true;
}

/**
 * 把整表往前/后移一个块位（与相邻的顶层块交换位置）。
 * 用一个替换步骤重写「表格 + 邻块」这个区间为新顺序，撤销时是一个完整步骤
 */
function moveTable(view: EditorView, sel: NodeSelection, dir: -1 | 1): boolean {
  const { doc } = view.state;
  const table = sel.node;
  const size = table.nodeSize;
  /** 表格与邻块在文档中的起止（都是顶层块，索引即其 before 位置） */
  const tableStart = sel.from;
  const tableEnd = tableStart + size;
  const $near = doc.resolve(dir === -1 ? tableStart : tableEnd);
  const nearNode = dir === -1 ? $near.nodeBefore : $near.nodeAfter;
  if (!nearNode) return false;
  const nearStart = dir === -1 ? tableStart - nearNode.nodeSize : tableEnd;
  const nearEnd = nearStart + nearNode.nodeSize;
  const rangeStart = Math.min(tableStart, nearStart);
  const rangeEnd = Math.max(tableEnd, nearEnd);
  /** 交换后：前移时表格在区间开头，后移时邻块在开头 */
  const slice = new Slice(Fragment.from(dir === -1 ? [table, nearNode] : [nearNode, table]), 0, 0);
  const tr = view.state.tr.replace(rangeStart, rangeEnd, slice);
  const newTableStart = dir === -1 ? rangeStart : rangeStart + nearNode.nodeSize;
  tr.setSelection(NodeSelection.create(tr.doc, newTableStart));
  view.dispatch(tr.scrollIntoView());
  return true;
}

/**
 * 公式引用高亮：光标停在以 = 开头的单元格时，给公式里引用到的单元格加装饰器，
 * 对应 Excel 编辑公式时被引用单元格的彩色边框
 */
const refHighlightPlugin = $prose(
  () =>
    new Plugin({
      key: REF_KEY,
      state: {
        init: (_value, state) => refDecorations(state),
        apply(tr, value, _old, state) {
          /** 结果装饰器重建（焦点变化）或拾取态切换时一并重算，失焦后不再高亮 */
          if (tr.selectionSet || tr.docChanged || tr.getMeta(RESULT_KEY) || tr.getMeta(PICK_KEY) !== undefined)
            return refDecorations(state);
          return value;
        },
      },
      props: {
        decorations: (state) => REF_KEY.getState(state) ?? DecorationSet.empty,
      },
    }),
);

/** 引用配色（Excel 式多引用彩色边框），按引用出现顺序循环取色 */
const REF_COLORS = [
  '--color-blue-500',
  '--color-green-500',
  '--color-orange-500',
  '--color-purple-500',
  '--color-pink-500',
];

/** 计算当前公式引用到的单元格与公式内引用 token 的装饰器 */
function refDecorations(state: EditorState): DecorationSet {
  if (!getView()?.hasFocus()) return DecorationSet.empty;
  const { $from } = state.selection;
  /** 光标落在公式格里就高亮引用（手敲的公式与拾取插入的同样对待），路过普通格不高亮 */
  const text = $from.parent.textContent;
  if (!text.startsWith('=')) return DecorationSet.empty;
  const $cell = cellAround($from);
  const table = $cell ? findTable($cell) : null;
  if (!$cell || !table) return DecorationSet.empty;

  const decorations: Decoration[] = [];
  const paraFrom = $from.pos - $from.parentOffset;
  let index = 0;
  /** 引擎词元化，半截公式（词法失败）不高亮，等用户继续输入 */
  let tokens: Token[];
  try {
    tokens = tokenize(text.slice(1));
  } catch {
    return DecorationSet.empty;
  }
  for (const token of tokens) {
    if (token.type !== 'IDENTIFIER' && token.type !== 'RANGE') continue;
    const ref = parseReference(token.value);
    if (!ref) continue;
    /** 区域要落在被引用的那张表里才能算出全部单元格；表名对应的表不在文档里就只标 token */
    const target = ref.table ? tablePosByName(ref.table) : table.pos;
    if (target === null) continue;
    const targetTable = findTable(state.doc.resolve(target + 1));
    if (!targetTable) continue;
    const targetMap = TableMap.get(targetTable.node);
    const color = `var(${REF_COLORS[index++ % REF_COLORS.length]})`;
    const positions =
      'row' in ref ? [{ row: ref.row - 1, col: columnNumber(ref.column) }] : rangeCells(ref, targetMap.height);
    /** 区域内每个单元格与公式里的引用 token 同色，一个区域只占一种颜色 */
    for (const { row, col } of positions) {
      if (row < 0 || row >= targetMap.height || col < 0 || col >= targetMap.width) continue;
      const cellStart = targetTable.start + targetMap.map[row * targetMap.width + col];
      const size = state.doc.nodeAt(cellStart)?.nodeSize ?? 0;
      if (size > 0) {
        decorations.push(
          Decoration.node(cellStart, cellStart + size, { class: 'nc-cell-ref', style: `--nc-ref-color:${color}` }),
        );
      }
    }
    decorations.push(
      Decoration.inline(paraFrom + 1 + token.pos, paraFrom + 1 + token.pos + token.value.length, {
        class: 'nc-ref-token',
        style: `--nc-ref-color:${color}`,
      }),
    );
  }
  decorations.sort((a, b) => a.from - b.from || a.to - b.to);
  return DecorationSet.create(state.doc, decorations);
}

/** 按表名找表格块在文档中的位置，不存在返回 null */
function tablePosByName(name: string): number | null {
  for (const [pos, table] of tableNames) if (table === name) return pos;
  return null;
}

/** Enter 在段落内插入软换行节点，保持 NoteCalc 逐行书写习惯（表格单元格内走默认行为） */
function handleKeyDown(view: EditorView, event: KeyboardEvent): boolean {
  const suggest = suggestPopup?.isOpen ? computeSuggest(view.state.selection) : null;
  if (suggest) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      suggestPopup?.move(event.key === 'ArrowDown' ? 1 : -1);
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      acceptSuggestion(view, suggest);
      return true;
    }
    if (event.key === 'Escape') {
      suggestDismissed = `${suggest.from}:${suggest.to}`;
      suggestPopup?.hide();
      return true;
    }
  }
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  const { $from, empty } = view.state.selection;
  if (!empty || $from.parent.type.name !== 'paragraph') return false;
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === 'table') return false;
  const hardbreak = view.state.schema.nodes.hardbreak?.create({ isInline: true });
  if (!hardbreak) return false;
  view.dispatch(view.state.tr.replaceSelectionWith(hardbreak).scrollIntoView());
  return true;
}

/** 取得编辑器视图 */
function getView(): EditorView | undefined {
  return editor.value?.status === 'Created' ? editor.value.action((ctx) => ctx.get(editorViewCtx)) : undefined;
}

/** 文档 → 规范化 Markdown 文本 */
function getMarkdown(): string {
  const view = getView();
  if (!view || !editor.value) return '';
  return normalize(editor.value.action((ctx) => ctx.get(serializerCtx)(view.state.doc)));
}

/** 外部内容整体替换文档（加载了另一份笔记） */
function setContent(text: string): void {
  const view = getView();
  if (!view || !editor.value) return;
  const doc = editor.value.action((ctx) => ctx.get(parserCtx)(text));
  view.updateState(
    EditorState.create({
      schema: view.state.schema,
      plugins: view.state.plugins,
      doc,
    }),
  );
  /** 整体替换不产生事务，插件 apply 拦不到，必须显式要求全文计算 */
  pendingFullRecalc = true;
  /** 行键按行号算，新文档同一行与旧文档无关，着色记录不能跨文档沿用 */
  resetShownValues();
  scheduleCalculate();
}

/** 表格节点及其内容区起点（与 prosemirror-tables 的 findTable 返回结构一致） */
interface TableAt {
  /** 表格节点的文档位置（节点开始前一位） */
  pos: number;
  /** 表格内容区起点，TableMap 的偏移以此为基准 */
  start: number;
  node: Node;
}

/** 表格节点的表名：优先显式命名属性，否则取上次重建装饰器时登记的自动名 */
function tableNameOf(doc: Node, table: TableAt): string {
  const explicit = table.node.attrs[TABLE_NAME_ATTR];
  if (typeof explicit === 'string' && explicit) return explicit;
  return tableNamedAt(doc, table.pos + 1)?.name ?? '';
}

/** 从表格节点读出原始单元格文本（含表头行），行内按出现顺序 */
function tableRowsOf(table: Node): string[][] {
  const rows: string[][] = [];
  table.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell) => cells.push(cell.textContent));
    rows.push(cells);
  });
  return rows;
}

/**
 * 表格增删行列的直达判定与执行：
 * - 变化的表必须是文档最后一个顶层块，且其上方所有顶层块与事务前逐个相同（引用相等）；
 * - 表格行列数（TableMap 的 width / height）确实变了。
 * 为什么只允许最后一个块：results 按行索引，表增删行会让其下方所有块的行号整体平移，
 * 直达路径无法修正这些行号；表是最后一个块时下方没有块，行号语义才完整。
 * 满足则用新的行列原文 refreshTableShape 重建该表并返回 true，否则返回 false 由调用方回退全文计算
 */
function applyTableShapeChange(tr: Transaction): boolean {
  if (tr.steps.length === 0 || calculator.tableRegistry === null) return false;
  const beforeBlocks: Node[] = [];
  const afterBlocks: Node[] = [];
  tr.before.forEach((node) => beforeBlocks.push(node));
  tr.doc.forEach((node) => afterBlocks.push(node));
  if (beforeBlocks.length !== afterBlocks.length || afterBlocks.length === 0) return false;

  let changed = -1;
  for (const [i, node] of afterBlocks.entries()) {
    if (node !== beforeBlocks[i]) {
      changed = i;
      break;
    }
  }
  const last = afterBlocks.length - 1;
  if (changed !== last) return false;
  const beforeTable = beforeBlocks[changed]!;
  const afterTable = afterBlocks[changed]!;
  if (beforeTable.type.name !== 'table' || afterTable.type.name !== 'table') return false;
  const beforeMap = TableMap.get(beforeTable);
  const afterMap = TableMap.get(afterTable);
  if (beforeMap.width === afterMap.width && beforeMap.height === afterMap.height) return false;

  let offset = 0;
  for (const node of afterBlocks.slice(0, changed)) offset += node.nodeSize;
  const name = tableNameOf(tr.doc, { pos: offset, start: offset + 1, node: afterTable });
  if (!name) return false;
  return calculator.refreshTableShape(name, tableRowsOf(afterTable));
}

/**
 * 单元格文本编辑的直达判定与执行，条件全部满足才成立：
 * - 全部步骤都是 ReplaceStep；
 * - 每个步骤的替换区间在事务前后都落在同一个单元格内（区间两端向上都能找到 table_cell / table_header，且是同一张表的同一格）；
 * - 该表行列数在事务前后一致。
 * 满足则读该格新文本，用行列坐标拼出单元格地址交给 updateTableCell 并返回 true；
 * 任何条件不满足、表名取不到或 updateTableCell 返回 false 都返回 false，由调用方回退全文计算
 */
function applyCellEditChange(tr: Transaction): boolean {
  if (tr.steps.length === 0 || !tr.steps.every((step) => step instanceof ReplaceStep)) return false;

  let table: TableAt | null = null;
  let cellPos = -1;
  for (const step of tr.steps) {
    const { from, to } = step as ReplaceStep;
    /** 整篇替换类步骤的区间终点等于文档大小，resolve 会越界；越界即不是单格编辑，交给全文计算 */
    if (from < 0 || to > tr.before.content.size || to > tr.doc.content.size) return false;
    const beforeCell = cellAround(tr.before.resolve(from));
    const afterCell = cellAround(tr.doc.resolve(from));
    /** 区间终点可能正好压在单元格末尾边界上，退一位再解析 */
    const endCell = cellAround(tr.doc.resolve(to)) ?? (to > from ? cellAround(tr.doc.resolve(to - 1)) : null);
    if (!beforeCell || !afterCell || !endCell) return false;
    if (afterCell.pos !== endCell.pos || afterCell.pos !== beforeCell.pos) return false;
    const beforeTable = findTable(tr.before.resolve(afterCell.pos + 1));
    const afterTable = findTable(tr.doc.resolve(afterCell.pos + 1));
    if (!beforeTable || !afterTable || afterTable.pos !== beforeTable.pos) return false;
    const beforeMap = TableMap.get(beforeTable.node);
    const afterMap = TableMap.get(afterTable.node);
    if (beforeMap.width !== afterMap.width || beforeMap.height !== afterMap.height) return false;
    if (table && (table.pos !== afterTable.pos || cellPos !== afterCell.pos)) return false;
    table = afterTable;
    cellPos = afterCell.pos;
  }
  if (!table) return false;

  const name = tableNameOf(tr.doc, table);
  if (!name) return false;
  const { left, top } = TableMap.get(table.node).findCell(cellPos - table.start);
  const cell = afterCellText(tr.doc, cellPos);
  return cell !== null && calculator.updateTableCell(name, `${columnLabel(left)}${top + 1}`, cell);
}

/** 单元格节点内的纯文本，节点不存在时为空 */
function afterCellText(doc: Node, cellPos: number): string | null {
  const cell = doc.nodeAt(cellPos);
  return cell ? cell.textContent : null;
}

/**
 * 改文档事务的直达入口：先试单元格编辑，再试表格增删行列，都不成立则返回 false。
 * 在装饰器插件的 state.apply 中逐事务同步调用，保证判定时 tr.before / tr.doc 与计算层登记表处于同一基线
 */
function applyDocChangeIncremental(tr: Transaction): boolean {
  if (!tr.docChanged) return false;
  return applyCellEditChange(tr) || applyTableShapeChange(tr);
}

/** 计算全文并把结果写入装饰器 */
async function calculateContent(): Promise<void> {
  const view = getView();
  const md = getMarkdown();
  if (!view || !md) return;
  /** 计算期间再有不可直达的变化会重新置位，由下一次节流回调补算 */
  pendingFullRecalc = false;
  calculating = md;

  const results = await calculator.calculateAll(md);
  lastResults = results;

  /** 计算期间文档已变化，结果过期直接丢弃 */
  if (calculating !== md || getView() !== view || getMarkdown() !== md) return;
  view.dispatch(view.state.tr.setMeta(RESULT_KEY, buildDecorations(view.state, results)));
  lastCalculationTime.value = new Date();
}

/** 节流计算 */
const scheduleCalculate = useThrottleFn(
  () => {
    if (!config.isAutoCalculate) return;
    /** 自上次全文计算以来的变化都已直达更新，直接用计算层的最新结果重建装饰器即可 */
    if (!pendingFullRecalc) {
      lastResults = calculator.lastResults as CalculationResult[];
      rebuildForResult();
      lastCalculationTime.value = new Date();
      return;
    }
    void calculateContent();
  },
  30,
  false,
  true,
);

/** Markdown 变化 → 回写 v-model */
function onMarkdownUpdated(md: string): void {
  const text = normalize(md);
  if (text !== modelValue) emit('update:modelValue', text);
  scheduleCalculate();
}

/** 组件已卸载：Editor.create 是异步的，创建完成时组件可能已销毁，销毁标志让晚到的实例立即自毁 */
let disposed = false;

/** 初始化编辑器 */
async function initEditor(): Promise<void> {
  const el = rootEl.value;
  if (!el) return;
  const instance = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, el);
      ctx.set(defaultValueCtx, modelValue);
      ctx.set(editorViewOptionsCtx, {
        attributes: { class: 'nc-prose' },
        handleKeyDown,
        handleDOMEvents: { mousedown: onEditorMouseDown, click: onClickBlank },
      });
      ctx.update(listenerCtx, (manager) => {
        manager.markdownUpdated((_, md) => onMarkdownUpdated(md));
        return manager;
      });
    })
    .use(commonmark)
    .use(gfm)
    .use(namedTableSchema)
    .use(tableNameRemark)
    .use(history)
    .use(listener)
    /** 引用追踪必须排在结果插件之前：清空判定要在结果插件同步计算层之前读到改动前的依赖索引 */
    .use(refTracePlugin)
    .use(resultPlugin)
    .use(cyclePlugin)
    .use(tableOpsPlugin)
    .use(pickPlugin)
    .use(refHighlightPlugin)
    .use(suggestPlugin)
    .use(tableViewPlugin)
    .use(hardbreakViewPlugin)
    .create();
  if (disposed) {
    void instance.destroy();
    return;
  }
  editor.value = instance;
  /** 创建是异步的，期间 modelValue 已变化（如从分享链接加载）而 watch 因编辑器未就绪被跳过，这里补一次同步 */
  if (modelValue && modelValue !== getMarkdown()) setContent(modelValue);
  await calculateContent();
}

/** 切换自动计算 */
function toggleAutoCalculate(): void {
  emit('update:config', {
    ...config,
    isAutoCalculate: !config.isAutoCalculate,
  });
}

/** 监听内容变化 */
watch(
  () => modelValue,
  (text) => {
    if (!editor.value || text === getMarkdown()) return;
    setContent(text);
  },
);

/** 监听配置变化：精度变了重算，自动计算开关变了补一次调度 */
watch(
  () => [config.precision, config.showPrecision] as const,
  ([precision, showPrecision]) => {
    calculator.updateConfig({ precision, showPrecision });
    void calculateContent();
  },
);

watch(
  () => config.isAutoCalculate,
  () => scheduleCalculate(),
);

onMounted(initEditor);

/** 组件卸载时销毁编辑器实例与挂在 body 上的浮层，防止内存泄漏与残留 DOM */
onBeforeUnmount(() => {
  disposed = true;
  void editor.value?.destroy();
  editor.value = undefined;
  tableMenu?.hide();
  tableMenu = null;
  confirmBoxInstance?.dismiss();
  confirmBoxInstance = null;
  suggestPopup?.hide();
  suggestPopup = null;
  endPendingSelect?.();
  endPendingSelect = null;
});
</script>

<style scoped>
.milkdown-editor {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background-color: var(--color-primary-50);
  border-radius: 8px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
}

.dark .milkdown-editor {
  background-color: var(--color-primary-950);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
}

.editor-container {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px 20px;
}

/* 工具栏 */
.editor-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-slate-400);
  background-color: var(--color-primary-50);
}

.dark .editor-toolbar {
  border-bottom-color: var(--color-slate-400);
  background-color: var(--color-primary-950);
}

.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.toolbar-button {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border: 1px solid var(--color-slate-400);
  border-radius: 6px;
  background-color: var(--color-primary-50);
  color: inherit;
  font-size: 13px;
  cursor: pointer;
  transition: all 0.2s;
}

.dark .toolbar-button {
  background-color: var(--color-primary-950);
}

.toolbar-button:hover {
  border-color: var(--color-primary-500);
}

.toolbar-button--icon {
  padding: 6px 8px;
}

.toolbar-divider {
  width: 1px;
  height: 20px;
  background-color: var(--color-slate-400);
  opacity: 0.6;
}

.toolbar-button.active {
  background-color: var(--color-primary-100);
  border-color: var(--color-primary-500);
  color: var(--color-primary-800);
}

.dark .toolbar-button.active {
  background-color: var(--color-primary-900);
  color: var(--color-primary-300);
}

.calculation-status,
.calculation-time {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  opacity: 0.7;
}

/* 缩小加载动画，避免高度跳变 */
.compact-spinner {
  width: 14px;
  height: 14px;
}

/* 正文 */
:deep(.nc-prose) {
  min-height: 100%;
  outline: none;
  font-family: ui-monospace, sfmono-regular, menlo, monaco, consolas, monospace;
  font-size: 14px;
  line-height: 1.8;
  caret-color: var(--color-primary-500);
}

:deep(.nc-prose p) {
  margin: 0;
}

:deep(.nc-prose h1),
:deep(.nc-prose h2),
:deep(.nc-prose h3),
:deep(.nc-prose h4),
:deep(.nc-prose h5),
:deep(.nc-prose h6) {
  margin: 0.6em 0 0.2em;
  font-weight: 600;
  line-height: 1.4;
}

:deep(.nc-prose h1) {
  font-size: 1.7em;
}
:deep(.nc-prose h2) {
  font-size: 1.45em;
}
:deep(.nc-prose h3) {
  font-size: 1.25em;
}
:deep(.nc-prose h4),
:deep(.nc-prose h5),
:deep(.nc-prose h6) {
  font-size: 1.1em;
}

:deep(.nc-prose ul),
:deep(.nc-prose ol) {
  margin: 0.3em 0;
  padding-left: 1.6em;
}
:deep(.nc-prose ul) {
  list-style: disc;
}
:deep(.nc-prose ol) {
  list-style: decimal;
}
:deep(.nc-prose blockquote) {
  margin: 0.4em 0;
  padding-left: 0.9em;
  border-left: 3px solid var(--color-slate-400);
}
:deep(.nc-prose pre) {
  margin: 0.4em 0;
  padding: 8px 12px;
  border-radius: 6px;
  background-color: var(--color-primary-50);
}
:deep(.nc-prose code) {
  font-family: inherit;
}

/* 语法高亮（词法来自 note-calc-engine 的 tokenize） */
:deep(.nc-tok-number) {
  color: var(--color-info-700);
}
:global(.dark .nc-tok-number) {
  color: var(--color-info-300);
}
:deep(.nc-tok-var) {
  color: var(--color-primary-700);
}
:global(.dark .nc-tok-var) {
  color: var(--color-primary-300);
}
:deep(.nc-tok-op),
:deep(.nc-tok-assign) {
  color: var(--color-warning-700);
}
:global(.dark .nc-tok-op),
:global(.dark .nc-tok-assign) {
  color: var(--color-warning-300);
}
:deep(.nc-tok-kw) {
  color: var(--color-success-700);
}
:global(.dark .nc-tok-kw) {
  color: var(--color-success-300);
}
:deep(.nc-tok-unit) {
  color: var(--color-danger-600);
}
:global(.dark .nc-tok-unit) {
  color: var(--color-danger-300);
}
:deep(.nc-tok-paren) {
  color: var(--color-primary-500);
}
:global(.dark .nc-tok-paren) {
  color: var(--color-primary-400);
}
:deep(.nc-tok-comment) {
  color: var(--color-slate-500);
  font-style: italic;
}
:global(.dark .nc-tok-comment) {
  color: var(--color-slate-400);
}

/* 结果 chip */
:deep(.nc-chip) {
  display: inline-block;
  margin-left: 0;
  padding: 0 8px;
  border-radius: 4px;
  border-left-width: 2px;
  border-left-style: solid;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.6;
  white-space: nowrap;
  user-select: none;
}
:deep(.nc-chip--hidden) {
  display: none;
}
/**
 * 公式格编辑态的结果 chip（行尾 widget，data-kind=result）：右浮动到单元格内侧。
 * 留在行内时浏览器会把「文本末尾」的光标画到它后面（inline-block 行尾 widget 的原生偏好），光标就回不到公式末尾；
 * 浮动盒子仍参与单元格宽度计算（不会压在公式上），但不再是行内内容，末尾光标只停在公式最后一个字之后
 */
:deep(.nc-table-wrap .nc-chip[data-kind='result']) {
  float: right;
  margin-left: 16px;
}
/* 单元格展示态：只显示结果，值按普通正文呈现（Excel 式），公式原文隐藏 */
:deep(.nc-chip--value) {
  padding: 0;
  border-left-style: none;
  font-size: inherit;
  font-weight: inherit;
  color: inherit;
  user-select: text;
}
/** 公式格展示态：与普通值同一外观（Excel 式），只以等宽数字对齐列；不加角标、不加边线 */
:deep(.nc-chip--formula) {
  padding: 0;
  border-left-style: none;
  font-weight: inherit;
  font-variant-numeric: tabular-nums;
  color: inherit;
  user-select: text;
}
:deep(.nc-cell-source) {
  display: none;
}
:deep(.nc-chip--success) {
  background-color: var(--color-success-100);
  color: var(--color-success-800);
  border-left-color: var(--color-success-500);
}
:global(.dark .nc-chip--success) {
  background-color: var(--color-success-900);
  color: var(--color-success-200);
}
:deep(.nc-chip--error) {
  background-color: var(--color-danger-100);
  color: var(--color-danger-800);
  border-left-color: var(--color-danger-500);
}
:global(.dark .nc-chip--error) {
  background-color: var(--color-danger-900);
  color: var(--color-danger-200);
}
/* 结果变化着色：数值相对上次展示值变大绿、变小红，底色短促高亮后淡出（forwards 保持透明，无需定时器清理） */
:deep(.nc-chip--up) {
  animation: nc-flash-up 1.2s ease-out forwards;
}
:deep(.nc-chip--down) {
  animation: nc-flash-down 1.2s ease-out forwards;
}
@keyframes nc-flash-up {
  from {
    background-color: color-mix(in oklch, var(--color-success-500) 32%, transparent);
  }
  to {
    background-color: transparent;
  }
}
@keyframes nc-flash-down {
  from {
    background-color: color-mix(in oklch, var(--color-danger-500) 32%, transparent);
  }
  to {
    background-color: transparent;
  }
}
/* 循环引用 chip：红色描边 + ↻ 角标，hover 加深 */
:deep(.nc-chip--cycle) {
  border: 1px solid var(--color-danger-500);
  border-left-width: 2px;
  background-color: var(--color-danger-50);
  color: var(--color-danger-700);
  border-left-color: var(--color-danger-500);
  cursor: pointer;
  user-select: text;
}
:deep(.nc-chip--cycle::before) {
  content: '↻ ';
  font-weight: 700;
}
:deep(.nc-chip--cycle:hover) {
  background-color: var(--color-danger-100);
  color: var(--color-danger-800);
}
:global(.dark .nc-chip--cycle) {
  background-color: var(--color-danger-950);
  color: var(--color-danger-200);
  border-color: var(--color-danger-600);
  border-left-color: var(--color-danger-600);
}
:global(.dark .nc-chip--cycle:hover) {
  background-color: var(--color-danger-900);
}
/* 循环环上的单元格：hover / 锁定 chip 时警示色描边，当前格更深 */
:deep(.nc-table-wrap .nc-cycle-ring) {
  outline: 2px solid var(--color-warning-400);
  outline-offset: -2px;
  background-color: color-mix(in oklch, var(--color-warning-400) 14%, transparent);
}
:deep(.nc-table-wrap .nc-cycle-ring-source) {
  outline-color: var(--color-danger-500);
  background-color: color-mix(in oklch, var(--color-danger-500) 12%, transparent);
}
:global(.dark .nc-table-wrap .nc-cycle-ring) {
  outline-color: var(--color-warning-500);
  background-color: color-mix(in oklch, var(--color-warning-500) 20%, transparent);
}
:global(.dark .nc-table-wrap .nc-cycle-ring-source) {
  outline-color: var(--color-danger-500);
  background-color: color-mix(in oklch, var(--color-danger-500) 20%, transparent);
}
/* 循环链路提示（挂在 body，用全局选择器） */
:global(.nc-cycle-hint) {
  position: fixed;
  z-index: var(--z-index-popup);
  padding: 2px 10px;
  border: 1px solid var(--color-danger-300);
  border-radius: 6px;
  background-color: var(--color-danger-50);
  color: var(--color-danger-700);
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  pointer-events: none;
  box-shadow: 0 2px 8px color-mix(in oklch, var(--color-danger-500) 25%, transparent);
}
:global(.dark .nc-cycle-hint) {
  border-color: var(--color-danger-600);
  background-color: var(--color-danger-950);
  color: var(--color-danger-200);
}
/* 光标公式格引用的上游格：primary 左侧彩边 + 淡底，公式格自身更深 */
:deep(.nc-table-wrap .nc-ref-upstream) {
  border-left: 3px solid var(--color-primary-500);
  background-color: color-mix(in oklch, var(--color-primary-300) 22%, transparent);
}
:deep(.nc-table-wrap .nc-ref-upstream-source) {
  border-left-color: var(--color-primary-700);
  background-color: color-mix(in oklch, var(--color-primary-500) 14%, transparent);
}
:global(.dark .nc-table-wrap .nc-ref-upstream) {
  border-left-color: var(--color-primary-400);
  background-color: color-mix(in oklch, var(--color-primary-500) 22%, transparent);
}
:global(.dark .nc-table-wrap .nc-ref-upstream-source) {
  border-left-color: var(--color-primary-300);
}
/* 下游引用提示「被 C3、C5 引用」（挂在 body，用全局选择器） */
:global(.nc-ref-hint) {
  position: fixed;
  z-index: var(--z-index-popup);
  padding: 2px 10px;
  border: 1px solid var(--color-primary-300);
  border-radius: 6px;
  background-color: var(--color-primary-50);
  color: var(--color-primary-700);
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  pointer-events: none;
  box-shadow: 0 2px 8px color-mix(in oklch, var(--color-primary-500) 25%, transparent);
}
:global(.dark .nc-ref-hint) {
  border-color: var(--color-primary-600);
  background-color: var(--color-primary-950);
  color: var(--color-primary-200);
}
/* 删除行 / 列的二次确认浮层（挂在 body，用全局选择器） */
:global(.nc-confirm-box) {
  position: fixed;
  z-index: var(--z-index-overlay);
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: min(480px, calc(100vw - 16px));
  padding: 8px 12px;
  border: 1px solid var(--color-warning-300);
  border-radius: 8px;
  background-color: var(--color-secondary-50);
  color: var(--color-secondary-800);
  font-size: 0.8rem;
  line-height: 1.5;
  box-shadow: 0 4px 16px color-mix(in oklch, #000 18%, transparent);
}
:global(.nc-confirm-text) {
  flex: 1;
}
:global(.nc-confirm-btn) {
  flex: none;
  padding: 2px 12px;
  border-radius: 6px;
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
}
:global(.nc-confirm-cancel) {
  border: 1px solid var(--color-secondary-300);
  background-color: var(--color-secondary-50);
  color: var(--color-secondary-700);
}
:global(.nc-confirm-ok) {
  border: 1px solid var(--color-warning-600);
  background-color: var(--color-warning-500);
  color: var(--color-secondary-50);
}
:global(.dark .nc-confirm-box) {
  border-color: var(--color-warning-600);
  background-color: var(--color-secondary-900);
  color: var(--color-secondary-100);
}
:deep(.nc-chip--warning) {
  background-color: var(--color-warning-100);
  color: var(--color-warning-800);
  border-left-color: var(--color-warning-500);
}
:global(.dark .nc-chip--warning) {
  background-color: var(--color-warning-900);
  color: var(--color-warning-200);
}
:deep(.nc-chip--normal) {
  background-color: var(--color-info-100);
  color: var(--color-info-800);
  border-left-color: var(--color-info-500);
}
:global(.dark .nc-chip--normal) {
  background-color: var(--color-info-900);
  color: var(--color-info-200);
}

/* 隐藏的测宽 span，字体、字号、行高必须与正文完全一致，否则对齐会偏 */
:deep(.nc-measurer) {
  position: absolute;
  top: 0;
  left: 0;
  visibility: hidden;
  pointer-events: none;
  white-space: pre;
  font-family: ui-monospace, sfmono-regular, menlo, monaco, consolas, monospace;
  font-size: 14px;
  line-height: 1.8;
}

/* 表格：左侧留出行号的位置；prosemirror-tables 的单元格最小宽度变量默认为 0，这里统一覆盖 */
:deep(.nc-table-wrap) {
  --default-cell-min-width: 90px;
  position: relative;
  margin: 8px 0 8px 32px;
}
/** 整表选中（右键菜单「选中整表」）：外框高亮，此后 C/X 原生拷切、Ctrl+↑/↓ 整表移动 */
:deep(.ProseMirror-selectednode.nc-table-wrap) {
  outline: 2px solid var(--color-primary-500);
  outline-offset: 4px;
  border-radius: 4px;
}
:deep(.ProseMirror-selectednode.nc-table-wrap .nc-table-name) {
  opacity: 1;
  background-color: var(--color-primary-100);
}
:deep(.nc-table-wrap tbody) {
  counter-reset: nc-row;
}
:deep(.nc-table-wrap tbody tr) {
  counter-increment: nc-row;
}
:deep(.nc-table-wrap tbody tr > :first-child) {
  white-space: nowrap;
}
/* 行号：绝对定位在首列单元格左侧，不占用单元格宽度；编号与单元格引用的行号一致 */
:deep(.nc-table-wrap tbody tr > :first-child::before) {
  content: counter(nc-row);
  position: absolute;
  top: 4px;
  right: calc(100% + 8px);
  min-width: 20px;
  text-align: right;
  font-family: ui-monospace, sfmono-regular, menlo, monaco, consolas, monospace;
  font-size: 12px;
  line-height: 1.8;
  color: var(--color-slate-400);
  pointer-events: none;
  white-space: nowrap;
}
:deep(.nc-table-wrap tbody tr:hover > :first-child::before),
:deep(.nc-table-coord:hover) {
  color: var(--color-primary-600);
  font-weight: 600;
}
/* 列字母行：单元格宽度、内边距与数据列一致，保证上下对齐 */
:deep(.nc-table-coord) {
  min-width: 90px;
  padding: 0 10px 2px;
  border: none;
  background: transparent;
  text-align: center;
  font-family: ui-monospace, sfmono-regular, menlo, monaco, consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  font-weight: 500;
  color: var(--color-slate-400);
  user-select: none;
  white-space: nowrap;
}
:deep(.nc-table-wrap table) {
  border-collapse: collapse;
  border-spacing: 0;
  table-layout: auto;
  width: max-content;
  max-width: 100%;
  overflow: visible;
}
:deep(.nc-table-wrap td),
:deep(.nc-table-wrap tbody th) {
  min-width: 90px;
  padding: 4px 10px;
  border: 1px solid var(--color-slate-400);
  vertical-align: top;
  position: relative;
}
:deep(.nc-table-wrap tbody th) {
  background-color: var(--color-primary-50);
  font-weight: 600;
}
:global(.dark .nc-table-wrap tbody th) {
  background-color: var(--color-primary-950);
}
:deep(.nc-table-wrap .selectedCell) {
  background-color: var(--color-primary-100);
}
:global(.dark .nc-table-wrap .selectedCell) {
  background-color: var(--color-primary-900);
}
/** 公式引用到的单元格：Excel 式彩色描边（每个引用一种颜色，便于区分） */
:deep(.nc-table-wrap .nc-cell-ref) {
  outline: 2px solid var(--nc-ref-color, var(--color-blue-500));
  outline-offset: -2px;
  background-color: color-mix(in oklch, var(--nc-ref-color, var(--color-blue-500)) 12%, transparent);
}

/** 拾取态：被编辑格 primary 描边；表格内光标变十字 */
:deep(.nc-prose:has(.nc-cell-picking) .nc-table-wrap) {
  cursor: crosshair;
}
:deep(.nc-table-wrap .nc-cell-picking) {
  position: relative;
  outline: 2px solid var(--color-primary-500);
  outline-offset: -2px;
  background-color: color-mix(in oklch, var(--color-primary-500) 10%, transparent);
}
:global(.dark .nc-table-wrap .nc-cell-ref) {
  background-color: color-mix(in oklch, var(--nc-ref-color, var(--color-blue-500)) 20%, transparent);
}
/** 公式内引用 token 与被引用单元格同色，一眼对上 */
:deep(.nc-prose .nc-ref-token) {
  color: var(--nc-ref-color, var(--color-blue-500));
  font-weight: 600;
}

/* 表名标签：表格上方唯一一行，自动名（表N）为斜体占位样式，点击即可修改 */
:deep(.nc-table-name) {
  display: block;
  width: 10rem;
  padding: 0 4px;
  margin-left: -4px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  font-family: inherit;
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--color-primary-500);
  opacity: 0.8;
  cursor: text;
  outline: none;
  transition:
    width 0.15s,
    opacity 0.15s;
}
:deep(.nc-table-name--auto) {
  font-style: italic;
}
:deep(.nc-table-name::placeholder) {
  color: var(--color-slate-400);
  font-style: italic;
}
:deep(.nc-table-name:hover),
:deep(.nc-table-name:focus) {
  opacity: 1;
  border-color: var(--color-primary-500);
  background-color: var(--color-primary-100);
}
:deep(.nc-table-name:focus) {
  width: 14rem;
  color: var(--color-primary-700);
}
:global(.dark .nc-table-name:hover),
:global(.dark .nc-table-name:focus) {
  background-color: var(--color-primary-900);
}

/* 加行列入口：右侧竖条加一列、底部横条加一行，悬停表格时显示 */
:deep(.nc-table-frame) {
  display: flex;
  flex-direction: column;
  width: fit-content;
  max-width: 100%;
}
:deep(.nc-table-body) {
  display: flex;
  align-items: stretch;
  min-width: 0;
}
:deep(.nc-table-body table) {
  max-width: calc(100% - 28px);
}
:deep(.nc-table-add) {
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed var(--color-slate-400);
  border-radius: 6px;
  background-color: transparent;
  color: var(--color-primary-500);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
}
:deep(.nc-table-wrap:hover .nc-table-add),
:deep(.nc-table-add:focus-visible) {
  opacity: 1;
}
:deep(.nc-table-add-col) {
  flex: 0 0 22px;
  margin-left: 6px;
}
:deep(.nc-table-add-row) {
  /** 与表格主体等宽（主体含右侧加列条），不再缩成一个加号 */
  align-self: stretch;
  height: 20px;
  margin-top: 6px;
}
:deep(.nc-table-add:hover) {
  border-style: solid;
  border-color: var(--color-primary-500);
  background-color: var(--color-primary-100);
  color: var(--color-primary-600);
}
:global(.dark .nc-table-add:hover) {
  background-color: var(--color-primary-900);
}
/** 拾取态提示条：与工具栏同行靠左，默认隐藏，表格内有拾取格时显示 */
:deep(.nc-table-pick-hint) {
  position: absolute;
  top: -30px;
  left: 2.25rem;
  font-size: 0.75rem;
  color: var(--color-primary-500);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s;
}
:deep(.nc-prose:has(.nc-cell-picking) .nc-table-pick-hint) {
  opacity: 1;
}
/** 拾取态悬停格地址提示：贴在所悬停单元格上沿居中，以 translate 保证不撑开表格 */
:deep(.nc-cell-hint) {
  position: absolute;
  z-index: 2;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  color: var(--color-base-100);
  background-color: var(--color-primary-500);
  box-shadow: 0 2px 6px color-mix(in oklch, #000 20%, transparent);
  opacity: 0;
  transform: translate(-50%, -100%);
  transition: opacity 0.1s;
  pointer-events: none;
}
:deep(.nc-cell-hint[data-show='1']) {
  opacity: 1;
}
/* 表格右键菜单（挂在 body，用全局选择器） */
:global(.nc-table-menu) {
  position: fixed;
  z-index: var(--z-index-popup);
  min-width: 140px;
  padding: 4px;
  border: 1px solid var(--color-slate-400);
  border-radius: 8px;
  background-color: var(--color-surface);
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.12);
  font-size: 13px;
}
:global(.dark .nc-table-menu) {
  background-color: var(--color-slate-900);
}
:global(.nc-table-menu-item) {
  display: block;
  width: 100%;
  padding: 4px 10px;
  border-radius: 4px;
  text-align: left;
  color: inherit;
  background-color: transparent;
  cursor: pointer;
  white-space: nowrap;
}
:global(.nc-table-menu-item:hover) {
  background-color: var(--color-primary-100);
  color: var(--color-primary-600);
}
:global(.dark .nc-table-menu-item:hover) {
  background-color: var(--color-primary-900);
}

/* 联想浮层（挂在 body，不随作用域样式作用，故用全局选择器） */
:global(.nc-suggest) {
  position: fixed;
  z-index: 1000;
  min-width: 180px;
  max-height: 200px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--color-slate-400);
  border-radius: 8px;
  background-color: white;
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.12);
  font-family: ui-monospace, sfmono-regular, menlo, monaco, consolas, monospace;
  font-size: 13px;
}
:global(.dark .nc-suggest) {
  background-color: var(--color-slate-900);
}
:global(.nc-suggest-item) {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 3px 8px;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
}
:global(.nc-suggest-item--active) {
  background-color: var(--color-primary-100);
}
:global(.dark .nc-suggest-item--active) {
  background-color: var(--color-primary-900);
}
:global(.nc-suggest-detail) {
  color: var(--color-slate-500);
  font-family: inherit;
}
</style>
