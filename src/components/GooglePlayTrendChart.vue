<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as echarts from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { AriaComponent, GridComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { EChartsOption } from 'echarts'
import type { GooglePlayDay } from '../../shared/types'

echarts.use([LineChart, GridComponent, TooltipComponent, AriaComponent, CanvasRenderer])

const props = defineProps<{
  days: GooglePlayDay[]
}>()

const host = ref<HTMLDivElement | null>(null)
let chart: echarts.ECharts | null = null
let resizeObserver: ResizeObserver | null = null

const hasAnyData = computed(() => props.days.length > 0)

const COLORS = {
  installs: '#1d5b45',
  updates: '#789a86',
  uninstalls: '#bb7b2d',
  ink: '#17251f',
  muted: '#748078',
  line: '#d9ded9',
}

function fullNumber(value: number): string {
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
  const day = props.days[index]
  if (day === undefined) return ''
  const head = `<div style="color:#c8d6cb;font-size:11px;margin-bottom:3px">${day.date} · PT</div>`
  return (
    head +
    tooltipRow(COLORS.installs, '安装事件', day.installs) +
    tooltipRow(COLORS.updates, '更新事件', day.updates) +
    tooltipRow(COLORS.uninstalls, '卸载事件', day.uninstalls)
  )
}

function buildOption(): EChartsOption {
  const common = {
    type: 'line' as const,
    connectNulls: false,
    smooth: false,
    symbol: 'circle',
    symbolSize: 4,
    showSymbol: props.days.length <= 45,
    animationDuration: 420,
  }
  return {
    animation: true,
    animationDuration: 420,
    animationDurationUpdate: 260,
    aria: {
      enabled: true,
      decal: { show: false },
      label: { description: `Google Play 每日安装趋势，共 ${props.days.length} 个日期点，太平洋时间` },
    },
    grid: { left: 10, right: 14, top: 18, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: COLORS.ink,
      borderWidth: 0,
      padding: [11, 13, 12, 13],
      textStyle: { color: '#f5f4ed', fontSize: 12 },
      extraCssText: 'border-radius:8px;box-shadow:0 12px 30px rgba(22,36,27,.17);min-width:170px;',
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
      data: props.days.map((day) => day.date.slice(5).replace('-', '.')),
      axisLine: { lineStyle: { color: COLORS.line } },
      axisTick: { show: false },
      axisLabel: { color: COLORS.muted, fontSize: 11, margin: 14, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      min: 0,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: COLORS.muted, fontSize: 11 },
      splitLine: { lineStyle: { color: COLORS.line, type: 'dashed' } },
    },
    series: [
      {
        ...common,
        name: '安装事件',
        data: props.days.map((day) => day.installs),
        z: 3,
        itemStyle: { color: COLORS.installs, borderWidth: 0 },
        lineStyle: { color: COLORS.installs, width: 2.5 },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(29, 91, 69, 0.15)' },
              { offset: 1, color: 'rgba(29, 91, 69, 0.015)' },
            ],
          },
        },
      },
      {
        ...common,
        name: '更新事件',
        data: props.days.map((day) => day.updates),
        z: 2,
        itemStyle: { color: COLORS.updates, borderWidth: 0 },
        lineStyle: { color: COLORS.updates, width: 1.6 },
      },
      {
        ...common,
        name: '卸载事件',
        data: props.days.map((day) => day.uninstalls),
        z: 2,
        itemStyle: { color: COLORS.uninstalls, borderWidth: 0 },
        lineStyle: { color: COLORS.uninstalls, width: 1.6, type: 'dashed' },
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

watch(() => props.days, render)

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  chart?.dispose()
  chart = null
})
</script>

<template>
  <div class="google-play-chart">
    <div class="gp-chart-legend" aria-hidden="true">
      <span><i class="gp-legend-line gp-legend-installs" />安装事件</span>
      <span><i class="gp-legend-line gp-legend-updates" />更新事件</span>
      <span><i class="gp-legend-line gp-legend-uninstalls" />卸载事件</span>
      <span class="gp-legend-note">按日 · 太平洋时间</span>
    </div>
    <div class="gp-chart-canvas">
      <div ref="host" class="gp-echarts-host" />
      <div v-if="!hasAnyData" class="gp-chart-empty">
        <span class="empty-glyph">∅</span>
        <strong>所选范围暂无 Google Play 数据</strong>
        <span>Google Play 月报更新有 3–7 天延迟。</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.google-play-chart { width: 100%; }
.gp-chart-legend { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; min-height: 24px; margin-bottom: 4px; color: var(--ink-soft); font-size: 12px; }
.gp-legend-line { display: inline-block; width: 20px; margin-right: 6px; vertical-align: middle; border-top: 2px solid; }
.gp-legend-installs { border-color: #1d5b45; }
.gp-legend-updates { border-color: #789a86; }
.gp-legend-uninstalls { border-color: #bb7b2d; border-top-style: dashed; }
.gp-legend-note { margin-left: auto; color: var(--muted); font-size: 10px; }
.gp-chart-canvas { position: relative; height: 300px; }
.gp-echarts-host { width: 100%; height: 100%; }
.gp-chart-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px; border: 1px dashed var(--line); border-radius: 12px; background: rgba(251, 250, 245, 0.5); color: var(--muted); font-size: 11px; }
.gp-chart-empty .empty-glyph { color: var(--line-strong); font-size: 27px; }
.gp-chart-empty strong { color: var(--ink-soft); font-size: 13px; font-weight: 600; }
@media (max-width: 640px) {
  .gp-chart-canvas { height: 260px; }
  .gp-legend-note { flex-basis: 100%; margin-left: 0; }
}
</style>
