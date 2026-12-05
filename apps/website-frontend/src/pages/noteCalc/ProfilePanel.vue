<template>
  <div class="nc-profile">
    <div class="nc-profile-summary">
      <span class="nc-profile-reason">{{ t(profile.reason) }}</span>
      <span
        >{{ t('重算') }} <b>{{ profile.evaluations }}</b></span
      >
      <span
        >{{ t('复用') }} <b>{{ profile.hits }}</b></span
      >
      <span
        >{{ t('变化') }} <b>{{ profile.changed }}</b></span
      >
      <span v-if="lines"
        >{{ t('行复用') }} <b>{{ lines.reused }}/{{ lines.total }}</b></span
      >
      <span :title="t('计时精度 0.1 ms')"
        ><b>{{ formatMs(profile.ms) }}</b></span
      >
      <button class="nc-profile-btn" :title="open ? t('收起调用树') : t('展开调用树')" @click="open = !open">
        <i class="pi" :class="open ? 'pi-chevron-down' : 'pi-chevron-right'" />
      </button>
      <button
        v-if="open && profile.evaluations"
        class="nc-profile-btn"
        :title="t('导出 speedscope')"
        @click="exportSpeedscope"
      >
        <i class="pi pi-download" />
      </button>
    </div>
    <div v-if="open" class="nc-profile-body">
      <div v-if="!profile.evaluations" class="nc-profile-empty">{{ t('本轮没有重算任何格') }}</div>
      <div v-else class="nc-profile-flame" :style="{ height: `${rows.length * 16}px` }">
        <div
          v-for="row in rows"
          :key="row.id"
          class="nc-profile-bar"
          :class="{ 'nc-profile-bar--lit': row.literal }"
          :style="{
            left: `${row.left}%`,
            width: `${Math.max(row.width, 0.4)}%`,
            top: `${row.depth * 16}px`,
            '--nc-tone': row.tone,
          }"
          :title="`${row.frame.key} · ${formatMs(row.frame.duration)}（自身 ${formatMs(row.frame.self)}）`"
        >
          <span>{{ row.label }}</span>
        </div>
      </div>
      <div class="nc-profile-legend">
        <span><i class="nc-profile-swatch nc-profile-swatch--lit" />{{ t('非公式格') }}</span>
        <span>{{ t('横轴为时间，宽度为含上游的耗时') }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import type { EvalFrame, PassProfile } from './tableCalculator';
import { useI18n } from '@/composables/useI18n';

const { t } = useI18n();

/** 展示中的帧数上限，超大调用树只取前面的帧 */
const MAX_ROWS = 2000;

/** 火焰图的一行：一个求值帧在时间轴上的位置 */
interface FlameRow {
  frame: EvalFrame;
  /** 帧在树里的序号，作 key */
  id: number;
  depth: number;
  left: number;
  width: number;
  label: string;
  literal: boolean;
  tone: number;
}

const props = defineProps<{
  /** 当前求值轮次的剖析数据 */
  profile: PassProfile;
  /** 最近一次全文计算的行级统计 */
  lines?: { total: number; reused: number };
}>();

const open = ref(false);

/**
 * 耗时展示：1 ms 以下用微秒。performance.now 在非跨源隔离页面只有 0.1 ms 分辨率，
 * 单格求值实际只有几十微秒，按毫秒显示会被时钟刻度放大成 0.1 / 0.2 ms
 */
function formatMs(ms: number): string {
  return ms < 1 ? `${Math.round(ms * 1000)} µs` : `${ms.toFixed(2)} ms`;
}

/** 时间轴归一化后的帧列表（深度优先，父帧在子帧上方） */
const rows = computed<FlameRow[]>(() => {
  const { children } = props.profile.root;
  const { origin } = props.profile;
  if (!children.length) return [];
  const span = Math.max(...children.map((frame) => frame.start + frame.duration)) - origin || 1;
  const out: FlameRow[] = [];
  const walk = (frame: EvalFrame, depth: number): void => {
    if (out.length >= MAX_ROWS) return;
    const table = frame.key.slice(0, Math.max(0, frame.key.lastIndexOf('!')));
    let hash = 0;
    for (let i = 0; i < table.length; i++) hash = (hash * 31 + table.charCodeAt(i)) >>> 0;
    out.push({
      frame,
      id: out.length,
      depth,
      left: ((frame.start - origin) / span) * 100,
      width: (frame.duration / span) * 100,
      label: frame.key.slice(frame.key.lastIndexOf('!') + 1),
      literal: frame.literal,
      tone: hash % 360,
    });
    for (const child of frame.children) walk(child, depth + 1);
  };
  for (const frame of children) walk(frame, 0);
  return out;
});

/** 导出为 speedscope 格式（可在 speedscope.dev 或 Chrome DevTools 里查看） */
function exportSpeedscope(): void {
  const frames: string[] = [];
  const samples: number[][] = [];
  const weights: number[] = [];
  const walk = (frame: EvalFrame, stack: number[]): void => {
    const index = frames.length;
    frames.push(frame.key);
    const path = [...stack, index];
    if (frame.self > 0) {
      samples.push(path);
      weights.push(frame.self);
    }
    for (const child of frame.children) walk(child, path);
  };
  for (const frame of props.profile.root.children) walk(frame, []);
  const { origin } = props.profile;
  const span = Math.max(...props.profile.root.children.map((frame) => frame.start + frame.duration)) - origin || 1;
  const file = {
    $schema: 'https://www.speedscope.app/file-format-schema.json',
    shared: { frames: frames.map((name) => ({ name })) },
    profiles: [
      {
        type: 'evented',
        name: `${props.profile.reason} #${props.profile.pass}`,
        unit: 'milliseconds',
        startValue: 0,
        endValue: span,
        samples,
        weights,
      },
    ],
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `notecalc-profile-${props.profile.pass}.speedscope.json`;
  link.click();
  /** 点击是异步消费的，下一轮再释放，避免部分浏览器拿到空 Blob */
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
</script>

<style scoped>
.nc-profile {
  margin: 0 12px 6px;
  border: 1px solid var(--color-slate-300);
  border-radius: 6px;
  background-color: var(--color-base-100);
  font-size: 12px;
  line-height: 1.5;
}
.nc-profile-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 14px;
  padding: 3px 8px;
  color: var(--color-slate-600);
  font-variant-numeric: tabular-nums;
}
.nc-profile-summary b {
  font-weight: 600;
  color: var(--color-slate-900);
}
.nc-profile-reason {
  font-weight: 600;
  color: var(--color-primary-600);
}
.nc-profile-btn {
  display: inline-flex;
  padding: 0 4px;
  border: none;
  background: transparent;
  color: var(--color-slate-500);
  cursor: pointer;
  font-size: 12px;
}
.nc-profile-btn:hover {
  color: var(--color-primary-600);
}
.nc-profile-body {
  padding: 6px 8px 6px;
  border-top: 1px solid var(--color-slate-200);
}
.nc-profile-empty {
  color: var(--color-slate-500);
}
.nc-profile-flame {
  position: relative;
  width: 100%;
  overflow-x: auto;
}
.nc-profile-bar {
  position: absolute;
  height: 15px;
  min-width: 2px;
  padding: 0 3px;
  border-radius: 2px;
  background-color: oklch(0.82 0.09 var(--nc-tone));
  color: var(--color-slate-900);
  font-family: ui-monospace, sfmono-regular, menlo, monaco, consolas, monospace;
  font-size: 11px;
  line-height: 15px;
  white-space: nowrap;
  overflow: hidden;
  cursor: default;
}
.nc-profile-bar--lit {
  background-color: var(--color-slate-200);
}
.nc-profile-bar:hover {
  filter: brightness(0.92);
}
.nc-profile-legend {
  display: flex;
  gap: 14px;
  margin-top: 4px;
  color: var(--color-slate-500);
}
.nc-profile-swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 4px;
  border-radius: 2px;
  vertical-align: -1px;
  background-color: var(--color-slate-200);
}
:global(.dark .nc-profile) {
  border-color: var(--color-slate-700);
  background-color: var(--color-secondary-900);
}
:global(.dark .nc-profile-summary) {
  color: var(--color-slate-300);
}
:global(.dark .nc-profile-summary b) {
  color: var(--color-secondary-50);
}
:global(.dark .nc-profile-reason) {
  color: var(--color-primary-400);
}
:global(.dark .nc-profile-bar) {
  background-color: oklch(0.55 0.12 var(--nc-tone));
  color: var(--color-secondary-50);
}
:global(.dark .nc-profile-bar--lit) {
  background-color: var(--color-slate-700);
}
</style>
