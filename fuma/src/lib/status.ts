export const STATUS_PAGE_URL = "https://status.mdark.org";
export const MONITA_STATUS_API = "https://monita.oc.koft.dev/api/v1/public/status/mdark-skv6gu";

export type StatusState = "up" | "issue" | "down" | "maintenance" | "unknown";

export type StatusMonitor = {
  name: string;
  state: StatusState;
  uptime90d: number | null;
};

export type StatusSummary = {
  overall: StatusState;
  monitors: StatusMonitor[];
};

type MonitaDay = { uptime: number | null };
type MonitaItem = { name: string; state: string; uptime_90d: number | null };
type UptimeInput = { uptime_90d: number | null; days?: MonitaDay[] };
type MonitaResponse = {
  data?: { overall?: string; items?: MonitaItem[]; incidents?: unknown[] };
};

const STATES: readonly StatusState[] = ["up", "issue", "down", "maintenance", "unknown"];

export function normalizeState(value: unknown): StatusState {
  return STATES.includes(value as StatusState) ? (value as StatusState) : "unknown";
}

export function headline(state: StatusState): string {
  switch (state) {
    case "up":
      return "所有系统正常";
    case "issue":
      return "部分系统异常";
    case "down":
      return "部分系统故障";
    case "maintenance":
      return "维护中";
    default:
      return "暂无数据";
  }
}

// The public API reports uptime_90d as the authoritative 90-day figure; the
// per-day array only fills in while that value is absent.
export function averageUptime(item: UptimeInput): number | null {
  if (typeof item.uptime_90d === "number") return item.uptime_90d;
  const values = (item.days ?? [])
    .map((day) => day.uptime)
    .filter((value): value is number => typeof value === "number");
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function parseStatusPayload(payload: unknown): StatusSummary {
  const { data } = (payload ?? {}) as MonitaResponse;
  const monitors = (data?.items ?? []).map((item) => ({
    name: item.name,
    state: normalizeState(item.state),
    uptime90d: averageUptime(item),
  }));
  return { overall: normalizeState(data?.overall), monitors };
}
