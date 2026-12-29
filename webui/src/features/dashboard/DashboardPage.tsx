import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChartNoAxesCombined, Gauge, Layers, Shield, Waves, type LucideIcon } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge } from "../../components/ui/Badge";
import { Card } from "../../components/ui/Card";
import { LoadingSkeleton } from "../../components/ui/LoadingSkeleton";
import { Select } from "../../components/ui/Select";
import { useI18n } from "../../i18n";
import { getCurrentLocale, isEnglishLocale } from "../../i18n/locale";
import { formatApiErrorMessage } from "../../lib/error-message";
import {
  type DashboardGlobalHistoryData,
  type DashboardGlobalRealtimeData,
  getDashboardGlobalHistoryData,
  getDashboardGlobalRealtimeData,
  getDashboardGlobalSnapshotData,
} from "./api";
import type { DashboardGlobalData, LatencyBucket, TimeWindow } from "./types";
import { NodeMap } from "./NodeMap";

type RangeKey = "15m" | "1h" | "6h" | "24h";

type RangeOption = {
  key: RangeKey;
  label: string;
  ms: number;
};

type ChartSeries = {
  name: string;
  values: number[];
  color: string;
  fillColor?: string;
};

type TrendChartProps = {
  title: string;
  loading: boolean;
  labels: string[];
  series: ChartSeries[];
  formatYAxisLabel?: (value: number) => string;
};

type TrendSeries = ChartSeries & {
  key: string;
};

type TrendPoint = {


  sortKey: number;
  order: number;
  [key: string]: number | string;
};

type TrendTooltipEntry = {
  dataKey?: string | number;
  value?: number | string;
};

type TrendTooltipContentProps = {
  active?: boolean;
  payload?: TrendTooltipEntry[];
  label?: string;
  series: TrendSeries[];
  valueFormatter: (value: number) => string;
};

type HistogramPoint = {
  lower_ms: number;
  upper_ms: number;
  count: number;
  label: string;
};

type HistogramTooltipEntry = {
  value?: number | string;
  payload?: HistogramPoint;
};

type HistogramTooltipContentProps = {
  active?: boolean;
  payload?: HistogramTooltipEntry[];
};

const RANGE_OPTIONS: RangeOption[] = [
  { key: "1h", label: "最近 1 小时", ms: 60 * 60 * 1000 },
  { key: "6h", label: "最近 6 小时", ms: 6 * 60 * 60 * 1000 },
  { key: "24h", label: "最近 24 小时", ms: 24 * 60 * 60 * 1000 },
];

const DEFAULT_REALTIME_REFRESH_SECONDS = 15;
const MIN_REALTIME_REFRESH_MS = 1_000;
const DEFAULT_HISTORY_REFRESH_MS = 60_000;
const MIN_HISTORY_REFRESH_MS = 15_000;
const MAX_HISTORY_REFRESH_MS = 300_000;
const SNAPSHOT_REFRESH_MS = 5_000;
const MAX_TREND_POINTS = 480;
const MAX_HISTOGRAM_BUCKETS = 120;

function getTimeWindow(rangeKey: RangeKey): TimeWindow {
  const option = RANGE_OPTIONS.find((item) => item.key === rangeKey) ?? RANGE_OPTIONS[1];
  const to = new Date();
  const from = new Date(to.getTime() - option.ms);
  return {
    from: from.toISOString(),
    to: to.toISOString(),
  };
}

function latestValue(values: number[]): number {
  if (!values.length) {
    return 0;
  }
  return values[values.length - 1];
}

function numberLocale(): string {
  return isEnglishLocale(getCurrentLocale()) ? "en-US" : "zh-CN";
}

function formatCount(value: number): string {
  return new Intl.NumberFormat(numberLocale()).format(Math.round(value));
}

function rateParts(value: number): [string, string] {
  const units = ["bps", "Kbps", "Mbps", "Gbps", "Tbps"];
  let next = value;
  let unitIndex = 0;
  while (next >= 1000 && unitIndex < units.length - 1) {
    next /= 1000;
    unitIndex += 1;
  }
  return [next.toFixed(next >= 100 ? 0 : 1), units[unitIndex]];
}

function formatShortBps(value: number): string {
  return rateParts(value).join("");
}

function formatBytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let next = value;
  let unitIndex = 0;
  while (next >= 1024 && unitIndex < units.length - 1) {
    next /= 1024;
    unitIndex += 1;
  }
  return `${next.toFixed(next >= 100 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatShortBytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let next = value;
  let unitIndex = 0;
  while (next >= 1024 && unitIndex < units.length - 1) {
    next /= 1024;
    unitIndex += 1;
  }
  return `${next.toFixed(next >= 100 ? 0 : 1)}${units[unitIndex]}`;
}

function formatShortNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(1)}G`;
  }
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }
  return `${Math.round(value)}`;
}

function formatLatencyAxisTick(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return "0ms";
  }
  if (value >= 1000) {
    const seconds = value / 1000;
    return `${seconds >= 10 ? seconds.toFixed(0) : seconds.toFixed(1)}s`;
  }
  return `${Math.round(value)}ms`;
}

function formatClock(iso: string): string {
  if (!iso) {
    return "";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(numberLocale(), {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

function sanitizeSeries(series: ChartSeries[]): ChartSeries[] {
  return series.map((item) => ({
    ...item,
    values: item.values.map((value) => (Number.isFinite(value) ? value : 0)),
  }));
}

function parseTrendTimestamp(value: string, fallbackIndex: number): number {
  if (!value) {
    return fallbackIndex;
  }
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) {
    return fallbackIndex;
  }
  return ts;
}

function sortTimeSeriesByTimestamp<T>(items: T[], getTimestamp: (item: T) => string): T[] {
  return items
    .map((item, index) => ({
      item,
      index,
      sortKey: parseTrendTimestamp(getTimestamp(item), index),
    }))
    .sort((left, right) => {
      if (left.sortKey === right.sortKey) {
        return left.index - right.index;
      }
      return left.sortKey - right.sortKey;
    })
    .map((entry) => entry.item);
}

function normalizeTrendData(labels: string[], series: TrendSeries[]): TrendPoint[] {
  const pointCount = Math.max(labels.length, ...series.map((item) => item.values.length));

  const points = Array.from({ length: pointCount }, (_, index) => {
    const rawLabel = labels[index] ?? "";
    const point: TrendPoint = {

      sortKey: parseTrendTimestamp(rawLabel, index),
      order: index,
    };

    series.forEach((item) => {
      point[item.key] = item.values[index] ?? 0;
    });

    return point;
  });

  points.sort((left, right) => {
    if (left.sortKey === right.sortKey) {
      return left.order - right.order;
    }
    return left.sortKey - right.sortKey;
  });

  return points;
}

function buildUniformSampleIndices(pointCount: number, maxPoints: number): number[] {
  if (pointCount <= 0 || maxPoints <= 0) {
    return [];
  }

  const capped = Math.min(pointCount, maxPoints);
  if (capped === pointCount) {
    return Array.from({ length: pointCount }, (_, index) => index);
  }
  if (capped === 1) {
    return [0];
  }
  if (capped === 2) {
    return [0, pointCount - 1];
  }

  const middleCount = capped - 2;
  const span = pointCount - 2;
  const selected = new Set<number>([0, pointCount - 1]);
  for (let i = 0; i < middleCount; i += 1) {
    const idx = 1 + Math.floor((i * span) / middleCount);
    selected.add(Math.min(pointCount - 2, idx));
  }
  return Array.from(selected).sort((a, b) => a - b);
}

// M4 downsampling keeps first/min/max/last from each bucket.
function buildM4SampleIndices(pointCount: number, series: ChartSeries[], maxPoints: number): number[] {
  if (pointCount <= 0 || maxPoints <= 0) {
    return [];
  }
  if (pointCount <= maxPoints) {
    return Array.from({ length: pointCount }, (_, index) => index);
  }
  if (maxPoints < 4) {
    return buildUniformSampleIndices(pointCount, maxPoints);
  }

  const bucketCount = Math.max(1, Math.min(pointCount, Math.floor(maxPoints / 4)));
  if (bucketCount <= 1) {
    return buildUniformSampleIndices(pointCount, maxPoints);
  }

  const selected: number[] = [];
  let lastPushed = -1;
  const pushUnique = (index: number) => {
    if (index !== lastPushed) {
      selected.push(index);
      lastPushed = index;
    }
  };

  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = Math.floor((bucket * pointCount) / bucketCount);
    const endExclusive = Math.floor(((bucket + 1) * pointCount) / bucketCount);
    const end = Math.max(start, endExclusive - 1);

    let minIndex = start;
    let maxIndex = start;
    let minValue = Number.POSITIVE_INFINITY;
    let maxValue = Number.NEGATIVE_INFINITY;

    for (let index = start; index <= end; index += 1) {
      let pointMin = Number.POSITIVE_INFINITY;
      let pointMax = Number.NEGATIVE_INFINITY;

      if (!series.length) {
        pointMin = 0;
        pointMax = 0;
      } else {
        for (const item of series) {
          const value = item.values[index] ?? 0;
          if (value < pointMin) {
            pointMin = value;
          }
          if (value > pointMax) {
            pointMax = value;
          }
        }
      }

      if (pointMin < minValue || (pointMin === minValue && index < minIndex)) {
        minValue = pointMin;
        minIndex = index;
      }
      if (pointMax > maxValue || (pointMax === maxValue && index < maxIndex)) {
        maxValue = pointMax;
        maxIndex = index;
      }
    }

    const bucketIndices = [start, minIndex, maxIndex, end].sort((a, b) => a - b);
    let previousBucketIndex = -1;
    for (const index of bucketIndices) {
      if (index !== previousBucketIndex) {
        pushUnique(index);
        previousBucketIndex = index;
      }
    }
  }

  if (selected.length <= maxPoints) {
    return selected;
  }

  const sampledSelection = buildUniformSampleIndices(selected.length, maxPoints);
  return sampledSelection.map((index) => selected[index] ?? selected[selected.length - 1]);
}

function downsampleTrendInput(
  labels: string[],
  series: ChartSeries[],
  maxPoints: number,
): { labels: string[]; series: ChartSeries[] } {
  const pointCount = Math.max(labels.length, ...series.map((item) => item.values.length));
  if (pointCount <= 0) {
    return { labels, series };
  }

  const indices = buildM4SampleIndices(pointCount, series, maxPoints);
  if (!indices.length || indices.length === pointCount) {
    return { labels, series };
  }

  return {
    labels: indices.map((index) => labels[index] ?? ""),
    series: series.map((item) => ({
      ...item,
      values: indices.map((index) => item.values[index] ?? 0),
    })),
  };
}

function TrendTooltipContent({ active, payload, label, series, valueFormatter }: TrendTooltipContentProps) {
  if (!active || !payload?.length) {
    return null;
  }

  return (
    <div className="trend-tooltip">
      <p className="trend-tooltip-time">{label ? formatClock(new Date(Number(label)).toISOString()) : "--"}</p>
      <div className="trend-tooltip-list">
        {series.map((item) => {
          const entry = payload.find((payloadItem) => payloadItem.dataKey === item.key);
          const value = Number(entry?.value ?? 0);
          const safeValue = Number.isFinite(value) ? value : 0;

          return (
            <p key={item.key} className="trend-tooltip-row">
              <span>
                <i style={{ background: item.color }} />
                {item.name}
              </span>
              <b>{valueFormatter(safeValue)}</b>
            </p>
          );
        })}
      </div>
    </div>
  );
}

function Sparkline({ values }: { values: number[] }) {
  const gradientId = `spark-${useId()}`;
  const points = values.slice(-48).filter(Number.isFinite);
  if (points.length < 2) return null;

  const min = Math.min(...points);
  const range = Math.max(...points) - min;
  const line = points.map((value, i) => {
    const x = (i / (points.length - 1)) * 200;
    const y = range ? 25 - ((value - min) / range) * 22 : 14;
    return `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(" ");

  return (
    <svg className="kpi-sparkline" viewBox="0 0 200 30" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity={0.22} />
          <stop offset="1" stopColor="currentColor" stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={`${line} L200 30 H0 Z`} fill={`url(#${gradientId})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

type MetricProps = {
  label: string;
  icon: LucideIcon;
  tone: "waves" | "gauge" | "shield" | "lease";
  loading: boolean;
  value?: string;
  unit?: string;
  detail: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
};

function Metric({ label, icon: Icon, tone, loading, value, unit, detail, badge, children }: MetricProps) {
  return (
    <Card className={`dashboard-kpi-card ${tone}`}>
      <div className="dashboard-kpi-heading">
        <span className="dashboard-kpi-icon"><Icon size={17} /></span>
        <h3>{label}</h3>
      </div>
      {loading ? <LoadingSkeleton label={label} rows={2} /> : (
        <>
          <div className="dashboard-kpi-readout">
            <p className="dashboard-kpi-value">{value ?? "—"}{value && unit && <small>{unit}</small>}</p>
            {badge}
          </div>
          <p className="dashboard-kpi-sub">{detail}</p>
          <div className="dashboard-kpi-visual">{children}</div>
        </>
      )}
    </Card>
  );
}

function TrendChart({ title, loading, labels, series, formatYAxisLabel }: TrendChartProps) {
  const { t } = useI18n();
  const safeSeries = sanitizeSeries(series);
  const sampled = downsampleTrendInput(labels, safeSeries, MAX_TREND_POINTS);
  const yLabelFormatter = formatYAxisLabel ?? formatShortNumber;
  const trendSeries: TrendSeries[] = sampled.series.map((item, index) => ({
    ...item,
    key: `series_${index}`,
  }));
  const data = normalizeTrendData(sampled.labels, trendSeries);
  const valueCount = data.length;
  const tickCount = Math.min(valueCount, 5);
  const ticks = Array.from({ length: tickCount }, (_, i) =>
    data[Math.round(i * (valueCount - 1) / Math.max(tickCount - 1, 1))].sortKey,
  );
  const gradientSeed = useId().replace(/:/g, "");
  const leadingSeries = trendSeries[0];
  const gradientId = `trend-gradient-${gradientSeed}`;
  const chartMargin = {
    top: 6,
    right: 8,
    bottom: 4,
    left: 8,
  };

  const header = (
    <div className="dashboard-panel-header">
      <h3>{title}</h3>
      {trendSeries.length > 1 && (
        <div className="dashboard-legend">
          {trendSeries.map((item) => (
            <span key={item.key}>
              <i style={{ background: item.color }} />
              {item.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );

  if (loading || !valueCount || !trendSeries.length) {
    return (
      <>
        {header}
        {loading ? <LoadingSkeleton label={title} /> : (
          <div className="empty-box dashboard-empty">
            <ChartNoAxesCombined size={22} />
            <p>{t("无可视化数据")}</p>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      {header}
      <div className="trend-svg">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={data} margin={chartMargin}>
            {leadingSeries?.fillColor ? (
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={leadingSeries.fillColor} stopOpacity={0.92} />
                  <stop offset="100%" stopColor={leadingSeries.fillColor} stopOpacity={0.14} />
                </linearGradient>
              </defs>
            ) : null}

            <CartesianGrid stroke="var(--chart-grid)" strokeDasharray="2 4" vertical={false} />
            <XAxis
              dataKey="sortKey"
              type="number"
              scale="time"
              domain={["dataMin", "dataMax"]}
              ticks={ticks}
              interval="preserveStartEnd"
              minTickGap={12}
              axisLine={false}
              tickLine={false}
              tickMargin={7}
              height={26}
              tick={{ fill: "var(--text-muted)", fontSize: 11 }}
              tickFormatter={(value) => formatClock(new Date(Number(value)).toISOString()).slice(0, 5)}
            />
            <YAxis
              width="auto"
              tickMargin={4}
              axisLine={false}
              tickLine={false}
              tick={{ fill: "var(--text-muted)", fontSize: 11, fontWeight: 600 }}
              tickFormatter={(value) => yLabelFormatter(Number(value))}
              domain={[0, "auto"]}
            />
            <Tooltip
              cursor={{ stroke: "var(--primary-border)", strokeWidth: 1 }}
              wrapperStyle={{ outline: "none" }}
              content={<TrendTooltipContent series={trendSeries} valueFormatter={yLabelFormatter} />}
            />

            {leadingSeries?.fillColor ? (
              <Area
                type="monotone"
                dataKey={leadingSeries.key}
                name={leadingSeries.name}
                stroke={leadingSeries.color}
                fill={`url(#${gradientId})`}
                strokeWidth={1.8}
                dot={valueCount === 1 ? { r: 3 } : false}
                activeDot={{ r: 3, stroke: "var(--surface)", strokeWidth: 1, fill: leadingSeries.color }}
                isAnimationActive={false}
                connectNulls
              />
            ) : null}

            {trendSeries.slice(leadingSeries?.fillColor ? 1 : 0).map((item) => (
              <Line
                key={item.key}
                type="monotone"
                dataKey={item.key}
                name={item.name}
                stroke={item.color}
                strokeWidth={1.8}
                dot={valueCount === 1 ? { r: 3 } : false}
                activeDot={{ r: 3, stroke: "var(--surface)", strokeWidth: 1, fill: item.color }}
                isAnimationActive={false}
                connectNulls
              />
            ))}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}

function HistogramTooltipContent({ active, payload }: HistogramTooltipContentProps) {
  const { t } = useI18n();

  if (!active || !payload?.length) {
    return null;
  }

  const point = payload[0]?.payload;
  const count = Number(payload[0]?.value ?? point?.count ?? 0);
  const safeCount = Number.isFinite(count) ? count : 0;
  const lowerBound = typeof point?.lower_ms === "number" && Number.isFinite(point.lower_ms) ? point.lower_ms : 0;
  const upperBound = typeof point?.upper_ms === "number" && Number.isFinite(point.upper_ms) ? point.upper_ms : 0;

  return (
    <div className="histogram-tooltip">
      <p className="histogram-tooltip-title">{`${formatCount(lowerBound)}～${formatCount(upperBound)} ms`}</p>
      <p className="histogram-tooltip-value">{t("节点数 {{count}}", { count: formatCount(safeCount) })}</p>
    </div>
  );
}

function compressHistogram(buckets: LatencyBucket[], limit = MAX_HISTOGRAM_BUCKETS): LatencyBucket[] {
  if (buckets.length <= limit) {
    return buckets;
  }

  const chunkSize = Math.ceil(buckets.length / limit);
  const grouped: LatencyBucket[] = [];

  for (let index = 0; index < buckets.length; index += chunkSize) {
    const chunk = buckets.slice(index, index + chunkSize);
    const total = chunk.reduce((acc, item) => acc + item.count, 0);
    grouped.push({
      le_ms: chunk[chunk.length - 1]?.le_ms ?? 0,
      count: total,
    });
  }

  return grouped;
}

function Histogram({ buckets }: { buckets: LatencyBucket[] }) {
  const { t } = useI18n();
  const gradientId = `histogram-gradient-${useId().replace(/:/g, "")}`;

  if (!buckets.length) {
    return (
      <div className="empty-box dashboard-empty">
        <ChartNoAxesCombined size={22} />
        <p>{t("无分布数据")}</p>
      </div>
    );
  }

  const compact = compressHistogram(buckets);
  const inferredStep = compact.length >= 2 ? Math.max(1, compact[1].le_ms - compact[0].le_ms) : 0;
  const isLegacyUpperInclusive =
    compact.length > 0 && inferredStep > 0 && compact[0].le_ms === inferredStep;

  const data = compact.reduce<{ points: HistogramPoint[]; previousUpper: number }>(
    (acc, bucket) => {
      const lower = Math.max(0, acc.previousUpper + 1);
      const rawUpper = isLegacyUpperInclusive ? bucket.le_ms - 1 : bucket.le_ms;
      const upperInclusive = Math.max(lower, rawUpper);

      return {
        previousUpper: upperInclusive,
        points: [
          ...acc.points,
          {
            lower_ms: lower,
            upper_ms: upperInclusive,
            count: Math.max(0, bucket.count),
            label: `${lower}`,
          },
        ],
      };
    },
    { points: [], previousUpper: -1 },
  ).points;
  const chartMargin = {
    top: 6,
    right: 8,
    bottom: 4,
    left: 8,
  };

  return (
    <div className="histogram-chart">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={chartMargin}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-blue)" stopOpacity={0.94} />
              <stop offset="100%" stopColor="var(--action)" stopOpacity={0.88} />
            </linearGradient>
          </defs>

          <CartesianGrid stroke="var(--chart-grid)" strokeDasharray="2 4" vertical={false} />
          <XAxis
            dataKey="label"
            interval="preserveStartEnd"
            minTickGap={14}
            tickMargin={4}
            axisLine={false}
            tickLine={false}
            tick={{ fill: "var(--text-muted)", fontSize: 11, fontWeight: 600 }}
            tickFormatter={(value) => formatLatencyAxisTick(Number(value))}
          />
          <YAxis
            width="auto"
            allowDecimals={false}
            tickMargin={4}
            axisLine={false}
            tickLine={false}
            tick={{ fill: "var(--text-muted)", fontSize: 11, fontWeight: 600 }}
            tickFormatter={(value) => formatShortNumber(Number(value))}
          />
          <Tooltip
            cursor={{ fill: "var(--primary-soft)" }}
            wrapperStyle={{ outline: "none" }}
            content={<HistogramTooltipContent />}
          />
          <Bar
            dataKey="count"
            fill={`url(#${gradientId})`}
            radius={[5, 5, 0, 0]}
            maxBarSize={28}
            activeBar={{ fill: "var(--primary-strong)", stroke: "var(--surface)", strokeWidth: 1.2 }}
            isAnimationActive={false}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function sum(values: number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

function successRate(total: number, success: number): number {
  if (total <= 0) {
    return 0;
  }
  return success / total;
}

function normalizePositiveSeconds(seconds: number | undefined): number | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  return seconds;
}

function realtimeRefreshMsFromSteps(stepSeconds: Array<number | undefined>): number {
  const steps = stepSeconds.map(normalizePositiveSeconds).filter((value): value is number => value !== null);
  if (!steps.length) {
    return DEFAULT_REALTIME_REFRESH_SECONDS * 1000;
  }
  return Math.max(MIN_REALTIME_REFRESH_MS, Math.round(Math.min(...steps) * 1000));
}

function historyRefreshMsFromBuckets(bucketSeconds: Array<number | undefined>): number {
  const buckets = bucketSeconds.map(normalizePositiveSeconds).filter((value): value is number => value !== null);
  if (!buckets.length) {
    return DEFAULT_HISTORY_REFRESH_MS;
  }
  const intervalMs = Math.round(Math.min(...buckets) * 1000);
  return Math.min(MAX_HISTORY_REFRESH_MS, Math.max(MIN_HISTORY_REFRESH_MS, intervalMs));
}

export function DashboardPage() {
  const { t } = useI18n();
  const [rangeKey, setRangeKey] = useState<RangeKey>("6h");
  const queryClient = useQueryClient();

  const globalRealtimeQuery = useQuery({
    queryKey: ["dashboard-global-realtime", rangeKey],
    queryFn: async () => {
      const window = getTimeWindow(rangeKey);
      const previous = queryClient.getQueryData<DashboardGlobalRealtimeData>(["dashboard-global-realtime", rangeKey]);
      return getDashboardGlobalRealtimeData(window, previous);
    },
    refetchInterval: (query) => {
      const data = query.state.data as
        | Pick<DashboardGlobalData, "realtime_throughput" | "realtime_connections" | "realtime_leases">
        | undefined;
      return realtimeRefreshMsFromSteps([
        data?.realtime_throughput.step_seconds,
        data?.realtime_connections.step_seconds,
        data?.realtime_leases.step_seconds,
      ]);
    },
    placeholderData: (prev) => prev,
  });

  const globalHistoryQuery = useQuery({
    queryKey: ["dashboard-global-history", rangeKey],
    queryFn: async () => {
      const window = getTimeWindow(rangeKey);
      const previous = queryClient.getQueryData<DashboardGlobalHistoryData>(["dashboard-global-history", rangeKey]);
      return getDashboardGlobalHistoryData(window, previous);
    },
    refetchInterval: (query) => {
      const data = query.state.data as
        | Pick<
          DashboardGlobalData,
          "history_traffic" | "history_requests" | "history_access_latency" | "history_probes" | "history_node_pool"
        >
        | undefined;
      return historyRefreshMsFromBuckets([
        data?.history_traffic.bucket_seconds,
        data?.history_requests.bucket_seconds,
        data?.history_access_latency.bucket_seconds,
        data?.history_probes.bucket_seconds,
        data?.history_node_pool.bucket_seconds,
      ]);
    },
    placeholderData: (prev) => prev,
  });

  const globalSnapshotQuery = useQuery({
    queryKey: ["dashboard-global-snapshot"],
    queryFn: getDashboardGlobalSnapshotData,
    refetchInterval: SNAPSHOT_REFRESH_MS,
    placeholderData: (prev) => prev,
  });

  const globalError = globalRealtimeQuery.error ?? globalHistoryQuery.error ?? globalSnapshotQuery.error;
  const realtimeLoading = globalRealtimeQuery.isLoading;
  const historyLoading = globalHistoryQuery.isLoading;
  const updatedAt = globalRealtimeQuery.dataUpdatedAt;

  const realtimeThroughputItems = globalRealtimeQuery.data?.realtime_throughput.items;
  const throughputItems = useMemo(
    () => sortTimeSeriesByTimestamp(realtimeThroughputItems ?? [], (item) => item.ts),
    [realtimeThroughputItems],
  );
  const throughputIngress = throughputItems.map((item) => item.ingress_bps);
  const throughputEgress = throughputItems.map((item) => item.egress_bps);
  const throughputLabels = throughputItems.map((item) => item.ts);

  const realtimeConnectionItems = globalRealtimeQuery.data?.realtime_connections.items;
  const connectionItems = useMemo(
    () => sortTimeSeriesByTimestamp(realtimeConnectionItems ?? [], (item) => item.ts),
    [realtimeConnectionItems],
  );
  const connectionsInbound = connectionItems.map((item) => item.inbound_connections);
  const connectionsOutbound = connectionItems.map((item) => item.outbound_connections);
  const connectionsLabels = connectionItems.map((item) => item.ts);

  const realtimeLeaseItems = globalRealtimeQuery.data?.realtime_leases.items;
  const leaseRealtimeItems = useMemo(
    () => sortTimeSeriesByTimestamp(realtimeLeaseItems ?? [], (item) => item.ts),
    [realtimeLeaseItems],
  );
  const leasesValues = leaseRealtimeItems.map((item) => item.active_leases);

  const historyTrafficItems = globalHistoryQuery.data?.history_traffic.items;
  const trafficItems = useMemo(
    () => sortTimeSeriesByTimestamp(historyTrafficItems ?? [], (item) => item.bucket_start),
    [historyTrafficItems],
  );
  const trafficIngress = trafficItems.map((item) => item.ingress_bytes);
  const trafficEgress = trafficItems.map((item) => item.egress_bytes);
  const trafficLabels = trafficItems.map((item) => item.bucket_start);

  const historyRequestItems = globalHistoryQuery.data?.history_requests.items;
  const requestItems = useMemo(
    () => sortTimeSeriesByTimestamp(historyRequestItems ?? [], (item) => item.bucket_start),
    [historyRequestItems],
  );
  const requestTotals = requestItems.map((item) => item.total_requests);
  const requestSuccesses = requestItems.map((item) => item.success_requests);
  const requestLabels = requestItems.map((item) => item.bucket_start);

  const historyNodePoolItems = globalHistoryQuery.data?.history_node_pool.items;
  const nodePoolItems = useMemo(
    () => sortTimeSeriesByTimestamp(historyNodePoolItems ?? [], (item) => item.bucket_start),
    [historyNodePoolItems],
  );
  const nodeTotal = nodePoolItems.map((item) => item.total_nodes);
  const nodeHealthy = nodePoolItems.map((item) => item.healthy_nodes);
  const nodeLabels = nodePoolItems.map((item) => item.bucket_start);

  const historyProbeItems = globalHistoryQuery.data?.history_probes.items;
  const probeItems = useMemo(
    () => sortTimeSeriesByTimestamp(historyProbeItems ?? [], (item) => item.bucket_start),
    [historyProbeItems],
  );
  const probeCounts = probeItems.map((item) => item.total_count);
  const probeLabels = probeItems.map((item) => item.bucket_start);

  const latestIngress = latestValue(throughputIngress);
  const latestEgress = latestValue(throughputEgress);
  const latestConnections = latestValue(connectionsInbound) + latestValue(connectionsOutbound);
  const latestLeases = latestValue(leasesValues);

  const totalTrafficBytes = sum(trafficIngress) + sum(trafficEgress);
  const totalRequests = sum(requestTotals);
  const successRequests = requestItems.reduce((acc, item) => acc + item.success_requests, 0);

  const [throughput, throughputUnit] = rateParts(latestIngress + latestEgress);
  const snapshotNodePool = globalSnapshotQuery.data?.snapshot_node_pool;
  const uniqueHealthyEgressIPs = snapshotNodePool?.healthy_egress_ip_count ?? 0;
  const nodeHealthRate = snapshotNodePool ? successRate(snapshotNodePool.total_nodes, snapshotNodePool.healthy_nodes) : 0;

  const activeLatencyHistogram = globalSnapshotQuery.data?.snapshot_latency_global.buckets ?? [];

  return (
    <section className="dashboard-page">
      <header className="module-header">
        <div>
          <h2>{t("总览看板")}</h2>
        </div>
        <div className="dashboard-header-controls">
          {updatedAt > 0 && !globalRealtimeQuery.isError && (
            <time className="dashboard-updated" dateTime={new Date(updatedAt).toISOString()}>
              {t("更新于 {{time}}", { time: formatClock(new Date(updatedAt).toISOString()) })}
            </time>
          )}
          <label className="dashboard-control">
            <Select aria-label={t("时间范围")} value={rangeKey} onChange={(event) => setRangeKey(event.target.value as RangeKey)}>
              {RANGE_OPTIONS.map((item) => (
                <option key={item.key} value={item.key}>
                  {t(item.label)}
                </option>
              ))}
            </Select>
          </label>
        </div>
      </header>

      {globalError ? (
        <div className="callout callout-error">
          <AlertTriangle size={14} />
          <span>{formatApiErrorMessage(globalError, t)}</span>
        </div>
      ) : null}

      <div className="dashboard-kpi-grid">
        <Metric
          label={t("实时吞吐")} icon={Waves} tone="waves" loading={realtimeLoading}
          value={throughputItems.length ? throughput : undefined} unit={throughputUnit}
          detail={throughputItems.length ? (
            <>
              <span>{t("下载")} {rateParts(latestIngress).join(" ")}</span>
              <span>{t("上传")} {rateParts(latestEgress).join(" ")}</span>
            </>
          ) : t("无可视化数据")}
        >
          <Sparkline values={throughputItems.map((item) => item.ingress_bps + item.egress_bps)} />
        </Metric>
        <Metric
          label={t("实时连接数")} icon={Gauge} tone="gauge" loading={realtimeLoading}
          value={connectionItems.length ? formatCount(latestConnections) : undefined}
          detail={connectionItems.length ? (
            <>
              <span>{t("入站")} {formatCount(latestValue(connectionsInbound))}</span>
              <span>{t("出站")} {formatCount(latestValue(connectionsOutbound))}</span>
            </>
          ) : t("无可视化数据")}
        >
          <Sparkline values={connectionItems.map((item) => item.inbound_connections + item.outbound_connections)} />
        </Metric>
        <Metric
          label={t("节点健康率")} icon={Shield} tone="shield" loading={globalSnapshotQuery.isLoading}
          value={snapshotNodePool?.total_nodes ? (nodeHealthRate * 100).toFixed(1) : undefined} unit="%"
          detail={snapshotNodePool ? (
            <>
              <span>{t("健康")} {formatCount(snapshotNodePool.healthy_nodes)}</span>
              <span>{t("总计")} {formatCount(snapshotNodePool.total_nodes)}</span>
            </>
          ) : t("无可视化数据")}
          badge={snapshotNodePool && (
            <Badge className="dashboard-kpi-badge" variant={nodeHealthRate >= 0.75 ? "success" : "warning"}>
              {formatCount(uniqueHealthyEgressIPs)} IP
            </Badge>
          )}
        >
          {!!snapshotNodePool?.total_nodes && (
            <div className="health-track" aria-hidden="true">
              <span style={{ width: `${nodeHealthRate * 100}%`, background: nodeHealthRate >= 0.75 ? "var(--success)" : "var(--chart-orange)" }} />
            </div>
          )}
        </Metric>
        <Metric
          label={t("活跃租约数")} icon={Layers} tone="lease" loading={realtimeLoading}
          value={leasesValues.length ? formatCount(latestLeases) : undefined}
          detail={leasesValues.length ? t("所有平台合计") : t("无可视化数据")}
        >
          <Sparkline values={leasesValues} />
        </Metric>
      </div>

      <NodeMap />

      <div className="dashboard-main-grid">
        <Card className="dashboard-panel span-2">
          <TrendChart
            title={t("吞吐趋势")}
            loading={realtimeLoading}
            labels={throughputLabels}
            formatYAxisLabel={formatShortBps}
            series={[
              {
                name: t("下载速率"),
                values: throughputIngress,
                color: "var(--chart-blue)",
                fillColor: "var(--chart-fill)",
              },
              {
                name: t("上传速率"),
                values: throughputEgress,
                color: "var(--chart-teal)",
              },
            ]}
          />
        </Card>

        <Card className="dashboard-panel">
          <TrendChart
            title={t("连接趋势")}
            loading={realtimeLoading}
            labels={connectionsLabels}
            formatYAxisLabel={formatShortNumber}
            series={[
              {
                name: t("入站连接"),
                values: connectionsInbound,
                color: "var(--chart-blue)",
                fillColor: "var(--chart-fill)",
              },
              {
                name: t("出站连接"),
                values: connectionsOutbound,
                color: "var(--chart-orange)",
              },
            ]}
          />
        </Card>

        <Card className="dashboard-panel span-2">
          <div className="dashboard-panel-header">
            <h3>{t("节点延迟分布")}</h3>
          </div>

          {globalSnapshotQuery.isLoading
            ? <LoadingSkeleton label={t("节点延迟分布")} />
            : <Histogram buckets={activeLatencyHistogram} />}
        </Card>

        <Card className="dashboard-panel">
          <TrendChart
            title={t("节点池趋势")}
            loading={historyLoading}
            labels={nodeLabels}
            formatYAxisLabel={formatShortNumber}
            series={[
              {
                name: t("节点总数"),
                values: nodeTotal,
                color: "var(--chart-blue)",
                fillColor: "var(--chart-fill)",
              },
              {
                name: t("健康节点数"),
                values: nodeHealthy,
                color: "var(--chart-teal)",
              },
            ]}
          />
        </Card>

        <Card className="dashboard-panel">
          <TrendChart
            title={t("请求统计")}
            loading={historyLoading}
            labels={requestLabels}
            formatYAxisLabel={formatShortNumber}
            series={[
              {
                name: t("总请求数"),
                values: requestTotals,
                color: "var(--chart-blue)",
              },
              {
                name: t("成功请求数"),
                values: requestSuccesses,
                color: "var(--chart-teal)",
              },
            ]}
          />
          {requestItems.length > 0 && (
            <div className="dashboard-summary-inline">
              <span>{t("总请求")} {formatCount(totalRequests)}</span>
              <span>{t("成功请求")} {formatCount(successRequests)}</span>
            </div>
          )}
        </Card>

        <Card className="dashboard-panel">
          <TrendChart
            title={t("流量累计")}
            loading={historyLoading}
            labels={trafficLabels}
            formatYAxisLabel={formatShortBytes}
            series={[
              {
                name: t("下载流量"),
                values: trafficIngress,
                color: "var(--chart-blue)",
                fillColor: "var(--chart-fill)",
              },
              {
                name: t("上传流量"),
                values: trafficEgress,
                color: "var(--chart-teal)",
              },
            ]}
          />
          {trafficItems.length > 0 && (
            <div className="dashboard-summary-inline">
              <span>{t("总流量")} {formatBytes(totalTrafficBytes)}</span>
            </div>
          )}
        </Card>

        <Card className="dashboard-panel">
          <TrendChart
            title={t("探测任务量")}
            loading={historyLoading}
            labels={probeLabels}
            formatYAxisLabel={formatShortNumber}
            series={[
              {
                name: t("探测次数"),
                values: probeCounts,
                color: "var(--chart-orange)",
                fillColor: "var(--chart-orange-fill)",
              },
            ]}
          />
        </Card>
      </div>
    </section>
  );
}
