"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";
import {
  headline,
  MONITA_STATUS_API,
  parseStatusPayload,
  STATUS_PAGE_URL,
  type StatusSummary,
} from "@/lib/status";

const POLL_MS = 60_000;

const dotTone: Record<StatusSummary["overall"], string> = {
  up: "bg-emerald-500",
  issue: "bg-amber-500",
  down: "bg-red-500",
  maintenance: "bg-neutral-400",
  unknown: "bg-neutral-400",
};

export function StatusBadge({ className }: { className?: string }) {
  const [summary, setSummary] = useState<StatusSummary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(MONITA_STATUS_API, { headers: { accept: "application/json" } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const next = parseStatusPayload(await res.json());
        if (!active) return;
        setSummary(next);
        setFailed(false);
      } catch {
        if (active) setFailed(true);
      }
    };
    void load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const state = failed ? "unknown" : (summary?.overall ?? "unknown");
  const uptime = summary?.monitors.find((monitor) => monitor.uptime90d !== null)?.uptime90d;

  return (
    <a
      href={STATUS_PAGE_URL}
      target="_blank"
      rel="noreferrer noopener"
      className={cn(
        "inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs text-fd-muted-foreground transition-colors hover:bg-fd-accent",
        className,
      )}
    >
      <span className={cn("size-2 rounded-full", dotTone[state])} aria-hidden />
      <span className="text-fd-foreground">{failed ? "状态服务不可达" : headline(state)}</span>
      {typeof uptime === "number" && (
        <span className="tabular-nums">{uptime.toFixed(2)}% / 90d</span>
      )}
    </a>
  );
}
