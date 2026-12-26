<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as echarts from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { AriaComponent, GridComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { EChartsOption } from 'echarts'
import type { ChartGranularity, ChartPoint } from '../lib/stats'

echarts.use([LineChart, GridComponent, TooltipComponent, AriaComponent, CanvasRenderer])

const props = defineProps<{
  points: ChartPoint[]
  granularity: ChartGranularity
  totalLabel?: string
  newLabel?: string
  updateLabel?: string
  timezoneLabel?: string
  chartTitle?: string
}>()

const totalLabel = computed(() => props.totalLabel ?? '总下载')
const newLabel = computed(() => props.newLabel ?? '新下载')
const updateLabel = computed(() => props.updateLabel ?? '更新下载')
const timezoneLabel = computed(() => props.timezoneLabel ?? 'UTC')
const chartTitle = computed(() => props.chartTitle ?? '下载趋势')

const host = ref<HTMLDivElement | null>(null)
let chart: echarts.ECharts | null = null
let resizeObserver: ResizeObserver | null = null

const hasAnyData = computed(() => props.points.some((point) => point.hasData))

const COLORS = {
  total: '#1d5b45',
  new: '#bb7b2d',
  update: '#789a86',
  ink: '#17251f',
  muted: '#748078',
  line: '#d9ded9',
}

function fullNumber(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value)
}

function compact(value: number): string {
  if (value >= 10_000) {
    const wan = value / 10_000
    return `${Number.isInteger(wan) ? wan : wan.toFixed(1)}万`
  }
  return new Intl.NumberFormat('zh-CN').format(value)
}

function tooltipRow(color: string, label: string, value: number): string {
  return (
    '<div style="display:flex;justify-content:space-between;gap:20px;margin-top:5px">' +
    `<span style="display:inline-flex;align-items:center;gap:6px;color:#e2eae4"><i style="width:7px;height:7px;border-radius:50%;background:${color};display:inline-block"></i>${label}</span>` +
    `<strong style="font-weight:600;font-variant-numeric:tabular-nums">${fullNumber(value)}</strong></div>`
  )
}

function tooltipHtml(index: number): string {
  const point = props.points[index]
  if (point === undefined) return ''
  const head = `<div style="color:#c8d6cb;font-size:11px;margin-bottom:3px">${point.longLabel}</div>`
  if (!point.hasData) {
    return `${head}<div style="color:#e7bb7a;font-size:11px">无数据，未按 0 计入</div>`
  }
  const warning = point.missingDays > 0
    ? `<div style="color:#e7bb7a;font-size:11px;margin-top:8px;line-height:1.45">另有 ${point.missingDays} 天无数据，<br>未按 0 计入</div>`
    : ''
  return (
    head +
    tooltipRow(COLORS.total, totalLabel.value, point.totalDownloads) +
    tooltipRow(COLORS.new, newLabel.value, point.newDownloads) +
    tooltipRow(COLORS.update, updateLabel.value, point.updateDownloads) +
    warning
  )
}

function buildOption(): EChartsOption {
  const total = props.points.map((point) => (point.hasData ? point.totalDownloads : null))
  const fresh = props.points.map((point) => (point.hasData ? point.newDownloads : null))
  const update = props.points.map((point) => (point.hasData ? point.updateDownloads : null))
  const showSymbol = props.points.length <= 45
  const commonLine = {
    type: 'line' as const,
    connectNulls: false,
    smooth: false,
    symbol: 'circle',
    symbolSize: 5,
    showSymbol,
    animationDuration: 420,
    emphasis: { focus: 'series' as const },
  }
  return {
    animation: true,
    animationDuration: 420,
    animationDurationUpdate: 260,
    aria: {
      enabled: true,
      decal: { show: false },
      label: { description: `${chartTitle.value}折线图，共 ${props.points.length} 个时间点，${timezoneLabel.value} 日期` },
    },
    grid: { left: 10, right: 14, top: 18, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: COLORS.ink,
      borderWidth: 0,
      padding: [11, 13, 12, 13],
      textStyle: { color: '#f5f4ed', fontSize: 12 },
      extraCssText: 'border-radius:8px;box-shadow:0 12px 30px rgba(22,36,27,.17);min-width:176px;',
      axisPointer: {
        type: 'line',
        lineStyle: { color: '#9ca9a0', width: 1, type: 'dashed' },
      },
      formatter: (params: unknown) => {
        const first = Array.isArray(params) ? params[0] as { dataIndex?: number } : null
        return typeof first?.dataIndex === 'number' ? tooltipHtml(first.dataIndex) : ''
      },
    },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: props.points.map((point) => point.label),
      axisLine: { lineStyle: { color: COLORS.line } },
      axisTick: { show: false },
      axisLabel: { color: COLORS.muted, fontSize: 11, margin: 14, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      min: 0,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: COLORS.muted, fontSize: 11, formatter: (value: number) => compact(value) },
      splitLine: { lineStyle: { color: COLORS.line, type: 'dashed' } },
    },
    series: [
      {
        ...commonLine,
        name: totalLabel.value,
        data: total,
        z: 3,
        itemStyle: { color: COLORS.total, borderWidth: 0 },
        lineStyle: { color: COLORS.total, width: 2.6 },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(29, 91, 69, 0.16)' },
              { offset: 1, color: 'rgba(29, 91, 69, 0.015)' },
            ],
          },
        },
      },
      {
        ...commonLine,
        name: newLabel.value,
        data: fresh,
        z: 2,
        itemStyle: { color: COLORS.new, borderWidth: 0 },
        lineStyle: { color: COLORS.new, width: 1.6 },
      },
      {
        ...commonLine,
        name: updateLabel.value,
        data: update,
        z: 2,
        itemStyle: { color: COLORS.update, borderWidth: 0 },
        lineStyle: { color: COLORS.update, width: 1.6, type: 'dashed' },
      },
    ],
  }
}

function render(): void {
  if (chart === null) return
  chart.setOption(buildOption(), { notMerge: true })
}

onMounted(() => {
  if (host.value === null) return
  chart = echarts.init(host.value, undefined, { renderer: 'canvas' })
  render()
  resizeObserver = new ResizeObserver(() => chart?.resize())
  resizeObserver.observe(host.value)
})

watch(() => props.points, render)

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  chart?.dispose()
  chart = null
})
</script>

<template>
  <div class="chart-host">
    <div class="chart-legend" aria-hidden="true">
      <span><i class="legend-line legend-line-total" />{{ totalLabel }}</span>
      <span><i class="legend-line legend-line-new" />{{ newLabel }}</span>
      <span><i class="legend-line legend-line-update" />{{ updateLabel }}</span>
      <span class="legend-note">{{ granularity === 'day' ? '按日' : granularity === 'week' ? '按周汇总' : '按月汇总' }} · {{ timezoneLabel }}</span>
    </div>
    <div class="chart-canvas">
      <div ref="host" class="echarts-host" />
      <div v-if="!hasAnyData" class="chart-empty">
        <span class="empty-glyph">∅</span>
        <strong>所选范围暂无数据</strong>
        <span>日期保持空白，不会用 0 填充无数据日。</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.chart-host { width: 100%; }
.chart-legend {
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  min-height: 24px;
  margin-bottom: 4px;
  color: var(--ink-soft);
  font-size: 12px;
}
.chart-legend > span { display: inline-flex; align-items: center; gap: 7px; }
.chart-legend .legend-note { margin-left: auto; color: var(--muted); font-variant-numeric: tabular-nums; }
.legend-line { width: 16px; height: 0; border-top: 2px solid currentColor; display: inline-block; }
.legend-line-total { color: var(--forest); border-top-width: 3px; }
.legend-line-new { color: #bb7b2d; }
.legend-line-update { color: #789a86; border-top-style: dashed; }
.chart-canvas { position: relative; width: 100%; min-height: 300px; }
.echarts-host { width: 100%; height: 300px; }
.chart-empty {
  position: absolute;
  inset: 20px 0 36px 46px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
  pointer-events: none;
  background: color-mix(in srgb, var(--paper-elev) 84%, transparent);
}
.chart-empty .empty-glyph { font-size: 26px; line-height: 1; color: var(--line-strong); }
.chart-empty strong { color: var(--ink-soft); font-size: 13px; }
@media (max-width: 640px) {
  .chart-legend { gap: 12px; }
  .chart-legend .legend-note { width: 100%; margin-left: 0; }
  .chart-canvas, .echarts-host { min-height: 280px; height: 280px; }
}
</style>
