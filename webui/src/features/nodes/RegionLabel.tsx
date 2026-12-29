import { getRegionFlag, getRegionName } from "./regions";

export function RegionLabel({ region }: { region?: string }) {
  const code = region?.toUpperCase() ?? "";
  const name = code.length === 2 ? getRegionName(code) : undefined;
  const src = getRegionFlag(code);
  return (
    <span className="region-label" title={name ? `${code} · ${name}` : code}>
      {src && <img width={18} height={12} src={src} alt="" loading="lazy" />}
      <span>{name ?? (code || "—")}</span>
    </span>
  );
}
