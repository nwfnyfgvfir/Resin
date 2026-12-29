import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, ChevronLeft, ChevronRight, Pause, Play, RotateCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Badge } from "../../components/ui/Badge";
import { Card } from "../../components/ui/Card";
import { useI18n } from "../../i18n";
import { RegionLabel } from "../nodes/RegionLabel";
import { getRegionName } from "../nodes/regions";
import { getNodeRegions } from "./api";
import { hasCoordinates, mountGlobe, type RegionMarker } from "./globe";
import "./NodeMap.css";

const pageSize = 5;
const motionPreference = "(prefers-reduced-motion: reduce)";

export function NodeMap() {
  const { t, locale } = useI18n();
  const canvas = useRef<HTMLCanvasElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const globe = useRef<ReturnType<typeof mountGlobe>>(undefined);
  const [paused, setPaused] = useState(() => window.matchMedia(motionPreference).matches);
  const [focus, setFocus] = useState<string>();
  const [page, setPage] = useState(0);
  const query = useQuery({
    queryKey: ["node-regions"],
    queryFn: getNodeRegions,
    refetchInterval: 30_000,
  });
  const { rows, located, unknown } = useMemo(() => {
    let unknown = query.data?.unknown ?? 0;
    let located = 0;
    const rows: RegionMarker[] = [];
    for (const [key, count] of Object.entries(query.data?.regions ?? {})) {
      const code = key.toUpperCase();
      if (!hasCoordinates(code)) {
        unknown += count;
        continue;
      }
      located += count;
      rows.push({ code, count, label: `${getRegionName(code) ?? code} · ${count.toLocaleString(locale)}` });
    }
    rows.sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
    return { rows, located, unknown };
  }, [query.data, locale]);
  const pages = Math.ceil(rows.length / pageSize);
  const current = Math.min(page, Math.max(0, pages - 1));
  const from = current * pageSize;
  const visibleRows = rows.slice(from, from + pageSize);
  const selected = visibleRows.some((row) => row.code === focus) ? focus : undefined;

  useEffect(() => {
    if (!canvas.current || !label.current) return;
    const motion = window.matchMedia(motionPreference);
    const onMotionChange = () => setPaused(motion.matches);
    motion.addEventListener("change", onMotionChange);
    const view = mountGlobe(canvas.current, label.current);
    globe.current = view;
    return () => {
      motion.removeEventListener("change", onMotionChange);
      view?.dispose();
    };
  }, []);

  useEffect(() => {
    globe.current?.update(rows, selected, paused);
  }, [rows, selected, paused]);

  const toggleTitle = paused ? t("继续旋转") : t("暂停旋转");
  return (
    <Card className="node-map" aria-label={t("节点地区分布")}>
      <div className="node-map-stage">
        <canvas ref={canvas} role="img" aria-label={t("节点地区分布地球，可拖动旋转")} />
        <div ref={label} className="node-map-callout" aria-hidden="true" hidden />
        <button type="button" className="node-map-motion" title={toggleTitle} aria-label={toggleTitle}
          onClick={() => setPaused((value) => !value)}>
          {paused ? <Play size={15} /> : <Pause size={15} />}
        </button>
      </div>

      <div className="node-map-info">
        <div className="node-map-header">
          <h3>{t("节点地区分布")}</h3>
          {query.data && <Badge variant="info">{t("{{count}} 个地区", { count: rows.length })}</Badge>}
          <Link to="/nodes">{t("节点池")} <ArrowUpRight size={14} /></Link>
        </div>
        {rows.length ? (
          <div className="node-map-list">
            {visibleRows.map(({ code, count }) => (
              <Link key={code} to={`/nodes?region=${code.toLowerCase()}`}
                onMouseEnter={() => setFocus(code)} onMouseLeave={() => setFocus(undefined)}
                onFocus={() => setFocus(code)} onBlur={() => setFocus(undefined)}>
                <RegionLabel region={code} />
                <span className="node-map-bar" aria-hidden="true">
                  <span style={{ width: `${100 * count / rows[0].count}%` }} />
                </span>
                <strong>{count.toLocaleString(locale)}</strong>
                <span className="node-map-share">{(100 * count / (located + unknown)).toFixed(1)}%</span>
              </Link>
            ))}
          </div>
        ) : (
          <div className="node-map-empty">
            {query.isLoading ? t("正在加载节点数据...") : query.isError
              ? t("地区数据加载失败") : unknown ? t("等待节点地区信息") : t("暂无节点")}
          </div>
        )}
        <div className="node-map-footer">
          {query.isError ? (
            <button type="button" onClick={() => void query.refetch()}><RotateCw size={13} />{t("重新加载地区")}</button>
          ) : query.data && (
            <span>{t("共 {{total}} 个节点", { total: (located + unknown).toLocaleString(locale) })}
              {unknown > 0 && ` · ${t("未定位 {{count}} 个", { count: unknown.toLocaleString(locale) })}`}
            </span>
          )}
          {pages > 1 && (
            <div>
              <button type="button" aria-label={t("上一页")} disabled={!current} onClick={() => setPage(current - 1)}>
                <ChevronLeft size={15} />
              </button>
              <span>{current + 1} / {pages}</span>
              <button type="button" aria-label={t("下一页")} disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>
                <ChevronRight size={15} />
              </button>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
