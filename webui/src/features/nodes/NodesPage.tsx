import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createColumnHelper } from "@tanstack/react-table";
import { AlertTriangle, ArrowDown, ArrowUp, ChevronDown, Copy, Eraser, Globe, Network, RefreshCw, RotateCcw, SlidersHorizontal, X, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { DataTable } from "../../components/ui/DataTable";
import { EmptyState } from "../../components/ui/EmptyState";
import { LoadingSkeleton } from "../../components/ui/LoadingSkeleton";
import { Card } from "../../components/ui/Card";
import { Input } from "../../components/ui/Input";
import { OffsetPagination } from "../../components/ui/OffsetPagination";
import { Select } from "../../components/ui/Select";
import { ToastContainer } from "../../components/ui/Toast";
import { useToast } from "../../hooks/useToast";
import { useI18n } from "../../i18n";
import { formatApiErrorMessage } from "../../lib/error-message";
import { formatDateTime, formatRelativeTime } from "../../lib/time";
import { listPlatforms } from "../platforms/api";
import type { Platform } from "../platforms/types";
import { listSubscriptions } from "../subscriptions/api";
import { exportNodes, getNode, listNodes, probeEgress, probeLatency } from "./api";
import type { NodeExportText, NodeSummary } from "./types";
import { getRegionName } from "./regions";
import { RegionSelect } from "./RegionSelect";
import { NodeCleanupPanel } from "./NodeCleanupPanel";
import type { NodeListFilters, NodeSortBy, SortOrder } from "./types";

type NodeStatusFilter = "all" | "healthy" | "circuit_open" | "error" | "disabled";
type NodeDisplayStatus = "healthy" | "circuit_open" | "pending_test" | "error" | "disabled";
type ProbeAction = "egress" | "latency";

type NodeFilterDraft = {
  platform_id: string;
  subscription_id: string;
  tag_keyword: string;
  region: string;
  egress_ip: string;
  as_category: NonNullable<NodeListFilters["as_category"]> | "";
  status: NodeStatusFilter;
};

const defaultFilterDraft: NodeFilterDraft = {
  platform_id: "",
  subscription_id: "",
  tag_keyword: "",
  region: "",
  egress_ip: "",
  as_category: "",
  status: "all",
};

const PAGE_SIZE_OPTIONS = [20, 50, 100, 200, 500, 1000, 2000, 5000] as const;
const EMPTY_PLATFORMS: Platform[] = [];

function parseBoolParam(value: string | null): boolean | undefined {
  if (value === null) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }

  return undefined;
}

function parseStatusParam(value: string | null): NodeStatusFilter | undefined {
  if (value === null) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "all" || normalized === "healthy" || normalized === "circuit_open" || normalized === "error" || normalized === "disabled") {
    return normalized;
  }

  return undefined;
}

function statusFromQuery(params: URLSearchParams): NodeStatusFilter {
  const explicitStatus = parseStatusParam(params.get("status"));
  if (explicitStatus) {
    return explicitStatus;
  }

  const hasOutbound = parseBoolParam(params.get("has_outbound"));
  const circuitOpen = parseBoolParam(params.get("circuit_open"));
  const enabled = parseBoolParam(params.get("enabled"));

  if (enabled === false) {
    return "disabled";
  }

  if (hasOutbound === false) {
    return "error";
  }
  if (hasOutbound === true && circuitOpen === true) {
    return "circuit_open";
  }
  if (hasOutbound === true && circuitOpen === false) {
    return "healthy";
  }

  return "all";
}

function trimQueryValue(params: URLSearchParams, key: string): string {
  return params.get(key)?.trim() ?? "";
}

function draftFromQuery(search: string): NodeFilterDraft {
  const params = new URLSearchParams(search);
  const tagKeyword = trimQueryValue(params, "tag_keyword") || trimQueryValue(params, "tag");
  const category = trimQueryValue(params, "as_category").toLowerCase();

  return {
    platform_id: trimQueryValue(params, "platform_id"),
    subscription_id: trimQueryValue(params, "subscription_id"),
    tag_keyword: tagKeyword,
    region: trimQueryValue(params, "region").toUpperCase(),
    egress_ip: trimQueryValue(params, "egress_ip"),
    as_category: category === "isp" || category === "hosting" ? category : "",
    status: statusFromQuery(params),
  };
}



function draftToActiveFilters(draft: NodeFilterDraft): NodeListFilters {
  let circuit_open: boolean | undefined = undefined;
  let has_outbound: boolean | undefined = undefined;
  let enabled: boolean | undefined = undefined;

  switch (draft.status) {
    case "healthy":
      enabled = true;
      has_outbound = true;
      circuit_open = false;
      break;
    case "circuit_open":
      enabled = true;
      has_outbound = true;
      circuit_open = true;
      break;
    case "error":
      enabled = true;
      has_outbound = false;
      break;
    case "disabled":
      enabled = false;
      break;
    case "all":
    default:
      break;
  }

  return {
    platform_id: draft.platform_id,
    subscription_id: draft.subscription_id,
    tag_keyword: draft.tag_keyword,
    region: draft.region,
    egress_ip: draft.egress_ip,
    as_category: draft.as_category || undefined,
    enabled,
    circuit_open,
    has_outbound,
  };
}

function firstTag(node: { display_tag?: string; tags: { tag: string }[] }): string {
  if (node.display_tag && node.display_tag.trim()) {
    return node.display_tag;
  }
  if (!node.tags.length) {
    return "-";
  }
  return node.tags[0].tag;
}

function hasReferenceLatency(node: NodeSummary): node is NodeSummary & { reference_latency_ms: number } {
  return typeof node.reference_latency_ms === "number";
}

function isPendingTestNode(node: NodeSummary): boolean {
  return Boolean(node.circuit_open_since) && node.failure_count === 0;
}

function getNodeDisplayStatus(node: NodeSummary): NodeDisplayStatus {
  if (!node.enabled) {
    return "disabled";
  }
  if (!node.has_outbound) {
    return "error";
  }
  if (isPendingTestNode(node)) {
    return "pending_test";
  }
  if (node.circuit_open_since) {
    return "circuit_open";
  }
  return "healthy";
}

function referenceLatencyColor(latencyMs: number): string {
  if (!Number.isFinite(latencyMs)) {
    return "var(--text-secondary)";
  }
  if (latencyMs <= 400) {
    return "var(--success-text)";
  }
  if (latencyMs <= 1000) {
    return "var(--warning)";
  }
  return "var(--danger)";
}

function displayableReferenceLatencyMs(node: NodeSummary): number | null {
  if (getNodeDisplayStatus(node) !== "healthy") {
    return null;
  }
  if (!hasReferenceLatency(node)) {
    return null;
  }
  return node.reference_latency_ms;
}


function formatLatency(value: number): string {
  if (!Number.isFinite(value)) {
    return "-";
  }
  return `${value.toFixed(0)} ms`;
}

function sortIndicator(active: boolean, order: SortOrder): string {
  if (!active) {
    return "↕";
  }
  return order === "asc" ? "▲" : "▼";
}

const flags = import.meta.glob<string>("/node_modules/country-flag-icons/3x2/*.svg", {
  eager: true,
  query: "?url&no-inline",
  import: "default",
});

function RegionLabel({ region }: { region?: string }) {
  const code = region?.toUpperCase() ?? "";
  const name = code.length === 2 ? getRegionName(code) : undefined;
  const src = flags[`/node_modules/country-flag-icons/3x2/${code}.svg`];
  return (
    <span className="region-label" title={name ? `${code} · ${name}` : code}>
      {src && <img width={18} height={12} src={src} alt="" loading="lazy" />}
      <span>{name ?? (code || "—")}</span>
    </span>
  );
}

function networkLabel(node: NodeSummary) {
  const asn = node.asn ? `AS${node.asn}` : "";
  return [node.as_organization, asn].filter(Boolean).join(" · ");
}

function NetworkTypeBadge({ category }: { category: NodeSummary["as_category"] }) {
  const { t } = useI18n();
  if (category === "isp") {
    return <Badge variant="info" title={t("互联网接入服务商，含固定宽带和移动网络")}>ISP</Badge>;
  }
  if (category === "hosting") {
    return <Badge variant="accent" title={t("托管、云服务或内容分发网络")}>{t("机房")}</Badge>;
  }
  if (category === "other") {
    return <Badge variant="muted" title={t("企业、教育科研或政府等网络")}>{t("其他")}</Badge>;
  }
  return <Badge variant="muted" title={t("暂无网络类型数据")}>{t("未知")}</Badge>;
}

type ShowToast = ReturnType<typeof useToast>["showToast"];

function CopyableIP({ ip, showToast }: { ip: string; showToast: ShowToast }) {
  const { t } = useI18n();
  const addressRef = useRef<HTMLSpanElement>(null);
  const label = t("复制出口 IP {{ip}}", { ip });

  return (
    <button
      className="node-ip-copy"
      type="button"
      title={label}
      aria-label={label}
      onClick={async (event) => {
        event.stopPropagation();
        const address = addressRef.current;
        if (!address) return;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(ip);
          } else {
            const selection = window.getSelection();
            if (!selection) throw new Error("Selection unavailable");
            selection.selectAllChildren(address);
            if (!document.execCommand("copy")) throw new Error("Copy failed");
            selection.removeAllRanges();
          }
          showToast("success", t("已复制出口 IP"));
        } catch {
          window.getSelection()?.selectAllChildren(address);
          showToast("error", t("复制失败，请手动复制 IP"));
        }
      }}
    >
      <span ref={addressRef}>{ip}</span>
      <Copy size={13} aria-hidden="true" />
    </button>
  );
}

function EgressCell({ node, showToast }: { node: NodeSummary; showToast: ShowToast }) {
  if (!node.egress_ip) return "—";
  const network = networkLabel(node);
  return (
    <div className="node-egress">
      <CopyableIP ip={node.egress_ip} showToast={showToast} />
      <div className="node-network-meta">
        <NetworkTypeBadge category={node.as_category} />
        {network && (
          <span className="node-egress-owner" title={network}>{node.as_organization || network}</span>
        )}
      </div>
    </div>
  );
}

function decodeNodeExportContent(content: NodeExportText): string {
  const compactContent = content.replace(/\s+/g, "");
  const padding = (4 - (compactContent.length % 4)) % 4;
  const paddedContent = compactContent + "=".repeat(padding);
  try {
    const binary = window.atob(paddedContent);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("节点导出内容不是有效的 Base64 文本");
  }
}

async function copyNodeExportToClipboard(content: NodeExportText) {
  if (!navigator.clipboard?.writeText) {
    throw new Error("当前浏览器不支持剪贴板写入");
  }
  await navigator.clipboard.writeText(decodeNodeExportContent(content));
}

export function NodesPage() {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const [cleanupExpanded, setCleanupExpanded] = useState(false);
  const [draftFilters, setDraftFilters] = useState<NodeFilterDraft>(() => draftFromQuery(location.search));
  const [activeFilters, setActiveFilters] = useState<NodeListFilters>(() =>
    draftToActiveFilters(draftFromQuery(location.search))
  );
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [sortBy, setSortBy] = useState<NodeSortBy>("tag");
  const [sortOrder, setSortOrder] = useState<SortOrder>("asc");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(() => window.matchMedia("(max-width: 760px)").matches ? 20 : 200);
  const [selectedNodeHash, setSelectedNodeHash] = useState("");
  const [selectedNodeHashes, setSelectedNodeHashes] = useState<Set<string>>(() => new Set());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pendingEgressHashes, setPendingEgressHashes] = useState<Set<string>>(() => new Set());
  const [pendingLatencyHashes, setPendingLatencyHashes] = useState<Set<string>>(() => new Set());
  const { toasts, showToast, dismissToast } = useToast();
  const pendingEgressHashesRef = useRef<Set<string>>(new Set());
  const pendingLatencyHashesRef = useRef<Set<string>>(new Set());

  const queryClient = useQueryClient();

  const platformsQuery = useQuery({
    queryKey: ["platforms", "all"],
    queryFn: async () => {
      const data = await listPlatforms({
        limit: 100000,
        offset: 0,
      });
      return data.items;
    },
    staleTime: 60_000,
  });
  const platforms = platformsQuery.data ?? EMPTY_PLATFORMS;

  const subscriptionsQuery = useQuery({
    queryKey: ["subscriptions", "all"],
    queryFn: async () => {
      const data = await listSubscriptions({
        limit: 100000,
        offset: 0,
      });
      return data.items;
    },
    staleTime: 60_000,
  });
  const subscriptions = subscriptionsQuery.data ?? [];

  const nodesQuery = useQuery({
    queryKey: ["nodes", activeFilters, sortBy, sortOrder, page, pageSize],
    queryFn: () =>
      listNodes({
        ...activeFilters,
        sort_by: sortBy,
        sort_order: sortOrder,
        limit: pageSize,
        offset: page * pageSize,
      }),
    refetchInterval: 30_000,
    placeholderData: (prev, previousQuery) => {
      const previousFilters = previousQuery?.queryKey[1] as NodeListFilters | undefined;
      return previousFilters?.as_category === activeFilters.as_category ? prev : undefined;
    },
  });

  const nodesPage = nodesQuery.data ?? {
    items: [],
    total: 0,
    limit: pageSize,
    offset: page * pageSize,
    unique_egress_ips: 0,
    unique_healthy_egress_ips: 0,
  };
  const nodes = nodesPage.items;

  const totalPages = Math.max(1, Math.ceil(nodesPage.total / pageSize));
  const selectedNodeCount = selectedNodeHashes.size;
  const allCurrentPageSelected = nodes.length > 0 && nodes.every((node) => selectedNodeHashes.has(node.node_hash));

  const selectedNode = useMemo(() => {
    if (!selectedNodeHash) {
      return null;
    }
    return nodes.find((item) => item.node_hash === selectedNodeHash) ?? null;
  }, [nodes, selectedNodeHash]);

  const selectedHash = selectedNode?.node_hash || "";

  const nodeDetailQuery = useQuery({
    queryKey: ["node", selectedHash],
    queryFn: () => getNode(selectedHash),
    enabled: Boolean(selectedHash) && drawerOpen,
    refetchInterval: 30_000,
  });

  const detailNode = nodeDetailQuery.data ?? selectedNode;
  const drawerVisible = drawerOpen && Boolean(detailNode);

  useEffect(() => {
    if (!drawerVisible) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      setDrawerOpen(false);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerVisible]);

  const openDrawer = (hash: string) => {
    setSelectedNodeHash(hash);
    setDrawerOpen(true);
  };

  const refreshNodes = async () => {
    await queryClient.invalidateQueries({ queryKey: ["nodes"] });
    if (selectedHash) {
      await queryClient.invalidateQueries({ queryKey: ["node", selectedHash] });
    }
  };

  const toggleNodeSelection = (nodeHash: string, checked: boolean) => {
    setSelectedNodeHashes((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(nodeHash);
      } else {
        next.delete(nodeHash);
      }
      return next;
    });
  };

  const toggleCurrentPageSelection = (checked: boolean) => {
    setSelectedNodeHashes((prev) => {
      const next = new Set(prev);
      for (const node of nodes) {
        if (checked) {
          next.add(node.node_hash);
        } else {
          next.delete(node.node_hash);
        }
      }
      return next;
    });
  };

  const handleExportSelectedNodes = async () => {
    const hashes = Array.from(selectedNodeHashes);
    if (!hashes.length) {
      return;
    }
    await exportNodesMutation.mutateAsync(hashes);
  };

  const probeEgressMutation = useMutation({
    mutationFn: async (hash: string) => probeEgress(hash),
    onSuccess: async (result) => {
      await refreshNodes();
      showToast(
        "success",
        t("出口探测完成：出口 IP={{ip}}，区域={{region}}，延迟={{latency}}", {
          ip: result.egress_ip || "-",
          region: result.region || "-",
          latency: formatLatency(result.latency_ewma_ms),
        })
      );
    },
    onError: async (error) => {
      await refreshNodes();
      showToast("error", formatApiErrorMessage(error, t));
    },
  });

  const probeLatencyMutation = useMutation({
    mutationFn: async (hash: string) => probeLatency(hash),
    onSuccess: async (result) => {
      await refreshNodes();
      showToast("success", t("延迟探测完成：延迟={{latency}}", { latency: formatLatency(result.latency_ewma_ms) }));
    },
    onError: async (error) => {
      await refreshNodes();
      showToast("error", formatApiErrorMessage(error, t));
    },
  });

  const exportNodesMutation = useMutation({
    mutationFn: async (hashes: string[]) => {
      const content = await exportNodes(hashes);
      await copyNodeExportToClipboard(content);
      return {
        count: hashes.length,
      };
    },
    onSuccess: ({ count }) => {
      showToast("success", t("已复制 {{count}} 个节点订阅链接到剪贴板", { count }));
    },
    onError: (error) => {
      showToast("error", formatApiErrorMessage(error, t));
    },
  });

  const markProbePending = (hash: string, action: ProbeAction): boolean => {
    if (action === "egress") {
      if (pendingEgressHashesRef.current.has(hash)) {
        return false;
      }
      const next = new Set(pendingEgressHashesRef.current);
      next.add(hash);
      pendingEgressHashesRef.current = next;
      setPendingEgressHashes(next);
      return true;
    }

    if (pendingLatencyHashesRef.current.has(hash)) {
      return false;
    }
    const next = new Set(pendingLatencyHashesRef.current);
    next.add(hash);
    pendingLatencyHashesRef.current = next;
    setPendingLatencyHashes(next);
    return true;
  };

  const clearProbePending = (hash: string, action: ProbeAction) => {
    if (action === "egress") {
      if (!pendingEgressHashesRef.current.has(hash)) {
        return;
      }
      const next = new Set(pendingEgressHashesRef.current);
      next.delete(hash);
      pendingEgressHashesRef.current = next;
      setPendingEgressHashes(next);
      return;
    }

    if (!pendingLatencyHashesRef.current.has(hash)) {
      return;
    }
    const next = new Set(pendingLatencyHashesRef.current);
    next.delete(hash);
    pendingLatencyHashesRef.current = next;
    setPendingLatencyHashes(next);
  };

  const isProbePending = (hash: string, action: ProbeAction): boolean =>
    action === "egress" ? pendingEgressHashes.has(hash) : pendingLatencyHashes.has(hash);

  const runProbeEgress = async (hash: string) => {
    if (!markProbePending(hash, "egress")) {
      return;
    }
    try {
      await probeEgressMutation.mutateAsync(hash);
    } catch {
      // Mutation callbacks already surface the failure to the user.
    } finally {
      clearProbePending(hash, "egress");
    }
  };

  const runProbeLatency = async (hash: string) => {
    if (!markProbePending(hash, "latency")) {
      return;
    }
    try {
      await probeLatencyMutation.mutateAsync(hash);
    } catch {
      // Mutation callbacks already surface the failure to the user.
    } finally {
      clearProbePending(hash, "latency");
    }
  };

  const handleFilterChange = (key: keyof NodeFilterDraft, value: string) => {
    setDraftFilters((prev) => {
      const next = { ...prev, [key]: value };
      setActiveFilters(draftToActiveFilters(next));
      setSelectedNodeHash("");
      setSelectedNodeHashes(new Set());
      setDrawerOpen(false);
      setPage(0);
      return next;
    });
  };

  const resetFilters = () => {
    setDraftFilters(defaultFilterDraft);
    setActiveFilters(draftToActiveFilters(defaultFilterDraft));
    setSelectedNodeHash("");
    setSelectedNodeHashes(new Set());
    setDrawerOpen(false);
    setPage(0);
  };

  const changeSort = (target: NodeSortBy) => {
    if (sortBy === target) {
      setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(target);
      setSortOrder("asc");
    }
    setPage(0);
  };

  const changePageSize = (next: number) => {
    setPageSize(next);
    setPage(0);
  };

  const col = createColumnHelper<NodeSummary>();
  const hasExtraFilters = Boolean(draftFilters.platform_id || draftFilters.subscription_id || draftFilters.egress_ip || draftFilters.status !== "all");
  const hasFilters = Boolean(hasExtraFilters || draftFilters.tag_keyword || draftFilters.region || draftFilters.as_category);

  const nodeColumns = [
    col.display({
      id: "select",
      header: () => (
        <div className="record-list-controls">
          <label className="table-row-selection">
            <input
              type="checkbox"
              aria-label={t("选择当前页全部节点")}
              checked={allCurrentPageSelected}
              onChange={(event) => toggleCurrentPageSelection(event.target.checked)}
            />
            <span className="mobile-only">{t("全选本页")}</span>
          </label>
          <div className="node-sort-controls mobile-only">
            <Select aria-label={t("排序字段")} value={sortBy} onChange={(event) => changeSort(event.target.value as NodeSortBy)}>
              <option value="tag">{t("节点名")}</option>
              <option value="region">{t("区域")}</option>
              <option value="failure_count">{t("连续失败")}</option>
              <option value="created_at">{t("创建时间")}</option>
            </Select>
            <Button
              size="sm"
              variant="secondary"
              aria-label={t(sortOrder === "asc" ? "切换为降序" : "切换为升序")}
              onClick={() => changeSort(sortBy)}
            >
              {sortOrder === "asc" ? <ArrowUp size={16} /> : <ArrowDown size={16} />}
            </Button>
          </div>
        </div>
      ),
      cell: (info) => {
        const node = info.row.original;
        return (
          <label className="table-row-selection" onClick={(event) => event.stopPropagation()}>
            <input
              type="checkbox"
              aria-label={t("选择节点 {{name}}", { name: firstTag(node) })}
              checked={selectedNodeHashes.has(node.node_hash)}
              onChange={(event) => toggleNodeSelection(node.node_hash, event.target.checked)}
            />
          </label>
        );
      },
    }),
    col.accessor((row) => firstTag(row), {
      id: "tag",
      header: () => (
        <button type="button" className="table-sort-btn" onClick={() => changeSort("tag")}>
          {t("节点名")}
          <span>{sortIndicator(sortBy === "tag", sortOrder)}</span>
        </button>
      ),
      cell: (info) => (
        <button
          type="button"
          className="table-record-title nodes-tag-cell"
          onClick={(event) => {
            event.stopPropagation();
            openDrawer(info.row.original.node_hash);
          }}
        >
          <span title={info.getValue()}>{info.getValue()}</span>
        </button>
      ),
    }),
    col.accessor("region", {
      header: () => (
        <button type="button" className="table-sort-btn" onClick={() => changeSort("region")}>
          {t("区域")}
          <span>{sortIndicator(sortBy === "region", sortOrder)}</span>
        </button>
      ),
      cell: (info) => <RegionLabel region={info.getValue()} />,
    }),
    col.accessor("egress_ip", {
      header: t("出口 IP / 网络归属"),
      cell: (info) => <EgressCell node={info.row.original} showToast={showToast} />,
    }),
    col.display({
      id: "reference_latency_ms",
      header: t("参考延迟"),
      cell: (info) => {
        const node = info.row.original;
        const latencyMs = displayableReferenceLatencyMs(node);
        if (latencyMs === null) {
          return "-";
        }
        return (
          <span style={{ color: referenceLatencyColor(latencyMs), fontWeight: 600 }}>
            {formatLatency(latencyMs)}
          </span>
        );
      },
    }),
    col.accessor("last_latency_probe_attempt", {
      header: t("上次探测"),
      cell: (info) => formatRelativeTime(info.getValue()),
    }),
    col.accessor("failure_count", {
      header: () => (
        <button type="button" className="table-sort-btn" onClick={() => changeSort("failure_count")}>
          {t("连续失败")}
          <span>{sortIndicator(sortBy === "failure_count", sortOrder)}</span>
        </button>
      ),
      cell: (info) => {
        const node = info.row.original;
        return !node.has_outbound ? "-" : node.failure_count;
      },
    }),
    col.display({
      id: "status",
      header: t("状态"),
      cell: (info) => {
        const node = info.row.original;
        const status = getNodeDisplayStatus(node);
        if (status === "disabled") return <Badge variant="neutral">{t("禁用")}</Badge>;
        if (status === "error") return <Badge variant="danger">{t("错误")}</Badge>;
        if (status === "pending_test") return <Badge variant="muted">{t("待测")}</Badge>;
        if (status === "circuit_open") return <Badge variant="warning">{t("熔断")}</Badge>;
        return <Badge variant="success">{t("健康")}</Badge>;
      },
    }),
    col.accessor("created_at", {
      header: () => (
        <button type="button" className="table-sort-btn" onClick={() => changeSort("created_at")}>
          {t("创建时间")}
          <span>{sortIndicator(sortBy === "created_at", sortOrder)}</span>
        </button>
      ),
      cell: (info) => {
        const val = formatDateTime(info.getValue());
        if (val === "-") return val;
        const parts = val.split(" ");
        if (parts.length >= 2) {
          return (
            <div className="logs-cell-stack">
              <span>{parts[0]}</span>
              <small>{parts.slice(1).join(" ")}</small>
            </div>
          );
        }
        return val;
      },
    }),
    col.display({
      id: "actions",
      header: t("操作"),
      cell: (info) => {
        const node = info.row.original;
        return (
          <div className="subscriptions-row-actions" onClick={(event) => event.stopPropagation()}>
            <Button
              size="sm"
              variant="ghost"
              title={t("触发出口探测")}
              aria-label={t("触发出口探测")}
              onClick={() => void runProbeEgress(node.node_hash)}
              disabled={isProbePending(node.node_hash, "egress")}
            >
              <Globe size={14} />
              <span className="mobile-only">{t("出口探测")}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              title={t("触发延迟探测")}
              aria-label={t("触发延迟探测")}
              onClick={() => void runProbeLatency(node.node_hash)}
              disabled={isProbePending(node.node_hash, "latency")}
            >
              <Zap size={14} />
              <span className="mobile-only">{t("延迟探测")}</span>
            </Button>
          </div>
        );
      },
    }),
  ];

  return (
    <section className="nodes-page">
      <header className="module-header">
        <div>
          <h2>{t("节点池")}</h2>
          <p className="module-description">{t("快速定位异常节点并进行探测处理。")}</p>
        </div>
      </header>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      <Card className="filter-card platform-list-card platform-directory-card">
        <div className="list-card-header">
          <div className="node-filter-heading">
            <div>
              <h3>{t("节点列表")}</h3>
              <p>{t("共 {{total}} 个节点，{{healthy}} 个健康 IP", { total: nodesPage.total, healthy: nodesPage.unique_healthy_egress_ips })}</p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="node-filter-toggle mobile-only"
              aria-controls="node-extra-filters"
              aria-expanded={filtersExpanded}
              data-active={hasExtraFilters}
              onClick={() => setFiltersExpanded((expanded) => !expanded)}
            >
              <SlidersHorizontal size={16} />
              {t("更多筛选")}
            </Button>
          </div>

          <div className="nodes-inline-filters">
            <div className="node-filter-field">
              <label htmlFor="node-tag-keyword">
                {t("节点名")}
              </label>
              <Input
                id="node-tag-keyword"
                value={draftFilters.tag_keyword}
                onChange={(event) => handleFilterChange("tag_keyword", event.target.value)}
                placeholder={t("模糊搜索")}
              />
            </div>

            <div className="node-filter-field">
              <label htmlFor="node-region">{t("区域")}</label>
              <RegionSelect id="node-region" value={draftFilters.region} onChange={(code) => handleFilterChange("region", code)} />
            </div>

            <div className="node-filter-field node-network-filter">
              <span id="node-network-label">{t("网络类型")}</span>
              <div role="group" aria-labelledby="node-network-label">
                {(["", "hosting", "isp"] as const).map((category) => (
                  <button
                    type="button"
                    key={category}
                    aria-pressed={draftFilters.as_category === category}
                    onClick={() => {
                      if (category !== draftFilters.as_category) handleFilterChange("as_category", category);
                    }}
                  >
                    {category === "hosting" ? t("机房") : category === "isp" ? "ISP" : t("全部")}
                  </button>
                ))}
              </div>
            </div>

            <div id="node-extra-filters" className="node-extra-filters" data-expanded={filtersExpanded}>
              <div className="node-filter-field">
                <label htmlFor="node-platform-id">{t("被此平台路由")}</label>
                <Select
                  id="node-platform-id"
                  value={draftFilters.platform_id}
                  onChange={(event) => handleFilterChange("platform_id", event.target.value)}
                >
                  <option value="">{t("无限制")}</option>
                  {platforms.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="node-filter-field">
                <label htmlFor="node-subscription-id">{t("来自此订阅")}</label>
                <Select
                  id="node-subscription-id"
                  value={draftFilters.subscription_id}
                  onChange={(event) => handleFilterChange("subscription_id", event.target.value)}
                >
                  <option value="">{t("全部")}</option>
                  {subscriptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="node-filter-field">
                <label htmlFor="node-egress-ip">{t("出口 IP")}</label>
                <Input
                  id="node-egress-ip"
                  value={draftFilters.egress_ip}
                  onChange={(event) => handleFilterChange("egress_ip", event.target.value)}
                  placeholder="IP / CIDR"
                />
              </div>

              <div className="node-filter-field">
                <label htmlFor="node-status">{t("状态")}</label>
                <Select
                  id="node-status"
                  value={draftFilters.status}
                  onChange={(event) => handleFilterChange("status", event.target.value)}
                >
                  <option value="all">{t("全部")}</option>
                  <option value="healthy">{t("健康")}</option>
                  <option value="circuit_open">{t("熔断 / 待测")}</option>
                  <option value="error">{t("错误")}</option>
                  <option value="disabled">{t("禁用")}</option>
                </Select>
              </div>
            </div>

            <div className="node-filter-actions">
              <Button size="sm" variant="secondary" onClick={() => void handleExportSelectedNodes()} disabled={!selectedNodeCount || exportNodesMutation.isPending}>
                <Copy size={16} />
                {selectedNodeCount ? t("复制选中（{{count}}）", { count: selectedNodeCount }) : t("复制节点")}
              </Button>
              <Button size="sm" variant="secondary" onClick={refreshNodes} disabled={nodesQuery.isFetching}>
                <RefreshCw size={16} className={nodesQuery.isFetching ? "spin" : undefined} />
                {t("刷新")}
              </Button>
              <Button size="sm" variant="secondary" onClick={resetFilters}>
                <RotateCcw size={16} />
                {t("重置")}
              </Button>
              <Button
                className="node-cleanup-toggle" variant="secondary" size="sm"
                aria-expanded={cleanupExpanded}
                aria-controls="node-cleanup-content"
                onClick={() => setCleanupExpanded((open) => !open)}
              >
                <Eraser size={16} />
                {t("节点清理")}
                <ChevronDown size={14} />
              </Button>
            </div>
          </div>
        </div>
        <NodeCleanupPanel
          expanded={cleanupExpanded}
          selectedHashes={selectedNodeHashes}
          onClearSelection={() => setSelectedNodeHashes(new Set())}
          showToast={showToast}
          onCleaned={(result) => {
            const cleaned = new Set(result.cleaned_node_hashes);
            setSelectedNodeHashes((previous) => new Set([...previous].filter((hash) => !cleaned.has(hash))));
            if (cleaned.has(selectedNodeHash)) setDrawerOpen(false);
            if (result.cleaned_count) setPage(0);
          }}
        />
      </Card>

      <Card className="nodes-table-card platform-cards-container subscriptions-table-card">
        {nodesQuery.isLoading ? <LoadingSkeleton label={t("正在加载节点数据...")} rows={4} /> : null}

        {nodesQuery.isError ? (
          <div className="callout callout-error">
            <AlertTriangle size={14} />
            <span>{formatApiErrorMessage(nodesQuery.error, t)}</span>
          </div>
        ) : null}

        {nodesQuery.isSuccess && !nodes.length ? (
          <EmptyState
            icon={Network}
            message={t("没有匹配的节点")}
            action={hasFilters ? t("重置筛选") : t("订阅管理")}
            onAction={hasFilters ? resetFilters : () => navigate("/subscriptions")}
          />
        ) : null}

        {nodes.length ? (
          <DataTable
            data={nodes}
            columns={nodeColumns}
            onRowClick={(node) => openDrawer(node.node_hash)}
            getRowId={(node) => node.node_hash}
            className="data-table-node-pool"
            compactLabels={{
              region: t("区域"),
              egress_ip: t("出口 IP / 网络归属"),
              reference_latency_ms: t("参考延迟"),
              failure_count: t("连续失败"),
            }}
          />
        ) : null}

        <OffsetPagination
          page={page}
          totalPages={totalPages}
          totalItems={nodesPage.total}
          pageSize={pageSize}
          pageSizeOptions={PAGE_SIZE_OPTIONS}
          onPageChange={setPage}
          onPageSizeChange={changePageSize}
        />
      </Card>

      {drawerVisible && detailNode ? (
        <div
          className="drawer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={t("节点详情 {{name}}", { name: firstTag(detailNode) })}
          onClick={() => setDrawerOpen(false)}
        >
          <Card className="drawer-panel" onClick={(event) => event.stopPropagation()}>
            <div className="drawer-header">
              <div>
                <h3>{firstTag(detailNode)}</h3>
                <p>{detailNode.node_hash}</p>
              </div>
              <div className="drawer-header-actions">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t("关闭详情面板")}
                  onClick={() => setDrawerOpen(false)}
                >
                  <X size={16} />
                </Button>
              </div>
            </div>

            <div className="platform-drawer-layout">
              <section className="platform-drawer-section">
                <div className="platform-drawer-section-head">
                  <h4>{t("节点状态")}</h4>
                  <p>{t("节点的网络出口、探测状态以及失败历史。")}</p>
                </div>

                <div className="stats-grid">
                  <div>
                    <span>{t("创建时间")}</span>
                    <p>{formatDateTime(detailNode.created_at)}</p>
                  </div>
                  <div>
                    <span>{t("连续失败")}</span>
                    <p>{!detailNode.has_outbound ? "-" : detailNode.failure_count}</p>
                  </div>
                  <div>
                    <span>{t("状态")}</span>
                    <div>
                      {(() => {
                        const status = getNodeDisplayStatus(detailNode);
                        return (
                          <div style={{ display: "flex", alignItems: "baseline", gap: "4px", flexWrap: "wrap" }}>
                            {status === "error" ? (
                              <Badge variant="danger">{t("错误")}</Badge>
                            ) : status === "disabled" ? (
                              <Badge variant="neutral">{t("禁用")}</Badge>
                            ) : status === "pending_test" ? (
                              <Badge variant="muted">{t("待测")}</Badge>
                            ) : status === "circuit_open" ? (
                              <Badge variant="warning">{t("熔断")}</Badge>
                            ) : (
                              <Badge variant="success">{t("健康")}</Badge>
                            )}
                            {(status === "circuit_open" || status === "pending_test") && detailNode.circuit_open_since ? (
                              <span
                                style={{
                                  fontSize: "11px",
                                  color: "var(--text-muted)",
                                  fontWeight: "normal",
                                }}
                              >
                                ({formatRelativeTime(detailNode.circuit_open_since)})
                              </span>
                            ) : null}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                  <div>
                    <span>{t("出口 / 区域")}</span>
                    <p className="node-detail-address">
                      {detailNode.egress_ip ? <CopyableIP ip={detailNode.egress_ip} showToast={showToast} /> : "-"}
                      <RegionLabel region={detailNode.region} />
                    </p>
                  </div>
                  <div>
                    <span>{t("参考延迟")}</span>
                    {(() => {
                      const latencyMs = displayableReferenceLatencyMs(detailNode);
                      if (latencyMs === null) {
                        return <p>-</p>;
                      }
                      return <p style={{ color: referenceLatencyColor(latencyMs) }}>{formatLatency(latencyMs)}</p>;
                    })()}
                  </div>
                  <div>
                    <span>{t("上次探测")}</span>
                    <p>{formatDateTime(detailNode.last_latency_probe_attempt || "")}</p>
                  </div>
                  {detailNode.egress_ip && (
                    <div className="node-network-detail">
                      <span>{t("网络归属 / ASN")}</span>
                      <p className="node-network-meta">
                        <NetworkTypeBadge category={detailNode.as_category} />
                        {networkLabel(detailNode)}
                      </p>
                      <small>{t("按自治系统的主营业务分类。机房包括云服务和内容分发网络。ISP 也包括移动网络，无法据此确认家宽。")}</small>
                    </div>
                  )}
                </div>

                {detailNode.last_error ? (
                  <div className="callout callout-error">{t("最近错误：{{message}}", { message: detailNode.last_error })}</div>
                ) : null}
              </section>

              <section className="platform-drawer-section">
                <div className="platform-drawer-section-head">
                  <h4>{t("节点别名")}</h4>
                </div>
                {!detailNode.tags.length ? (
                  <p className="muted">{t("无节点名信息")}</p>
                ) : (
                  <div className="tag-list">
                    {detailNode.tags.map((tag) => (
                      <div key={`${tag.subscription_id}:${tag.tag}`} className="tag-item">
                        <p>{tag.tag}</p>
                        <span>{tag.subscription_name}</span>
                        <code>{tag.subscription_id}</code>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="platform-drawer-section platform-ops-section">
                <div className="platform-drawer-section-head">
                  <h4>{t("运维操作")}</h4>
                </div>
                <div className="platform-ops-list">
                  <div className="platform-op-item">
                    <div className="platform-op-copy">
                      <h5>{t("出口探测")}</h5>
                      <p className="platform-op-hint">{t("检查节点当前出口 IP。")}</p>
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => void runProbeEgress(detailNode.node_hash)}
                      disabled={isProbePending(detailNode.node_hash, "egress")}
                    >
                      {isProbePending(detailNode.node_hash, "egress") ? t("探测中...") : t("触发出口探测")}
                    </Button>
                  </div>
                  <div className="platform-op-item">
                    <div className="platform-op-copy">
                      <h5>{t("延迟探测")}</h5>
                      <p className="platform-op-hint">{t("检测节点网络延迟。")}</p>
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => void runProbeLatency(detailNode.node_hash)}
                      disabled={isProbePending(detailNode.node_hash, "latency")}
                    >
                      {isProbePending(detailNode.node_hash, "latency") ? t("探测中...") : t("触发延迟探测")}
                    </Button>
                  </div>
                </div>
              </section>
            </div>
          </Card>
        </div>
      ) : null}
    </section>
  );
}
