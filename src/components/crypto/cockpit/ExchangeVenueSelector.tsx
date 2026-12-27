"use client";

import { useEffect, useState } from "react";
import { Building2 } from "lucide-react";

interface VenueItem {
  id: string;
  label: string;
  shortLabel: string;
  franceLegalMiCA: boolean;
  makerFeeBps: number;
  takerFeeBps: number;
  minOrderUsd: number;
  allowShort: boolean;
}

export function ExchangeVenueSelector() {
  const [venues, setVenues] = useState<VenueItem[]>([]);
  const [active, setActive] = useState<VenueItem | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let mounted = true;
    fetch("/api/crypto/state", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!mounted || !d) return;
        if (Array.isArray(d.availableVenues)) setVenues(d.availableVenues);
        if (d.exchangeVenue) setActive(d.exchangeVenue);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, []);

  async function onChangeVenue(venueId: string) {
    setSaving(true);
    try {
      const res = await fetch("/api/crypto/paper", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_venue", venueId }),
      });
      const json = await res.json();
      if (res.ok && json.venue) setActive(json.venue);
    } finally {
      setSaving(false);
    }
  }

  if (!active || !venues.length) return null;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
      <span className="inline-flex items-center gap-1 text-slate-400">
        <Building2 className="h-3.5 w-3.5 text-sky-400" /> Place réelle simulée :
      </span>
      <select
        value={active.id}
        disabled={saving}
        onChange={(e) => onChangeVenue(e.target.value)}
        className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] font-semibold text-slate-200 disabled:opacity-50"
      >
        {venues.map((v) => (
          <option key={v.id} value={v.id}>
            {v.label} ({(v.takerFeeBps / 100).toFixed(2)}% taker · min {v.minOrderUsd}$ · {v.allowShort ? "L/S" : "Spot"})
          </option>
        ))}
      </select>
      <span className={`rounded-full px-2 py-0.5 font-semibold ${active.franceLegalMiCA ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"}`}>
        {active.franceLegalMiCA ? "MiCA France OK · API gratuite" : "Référence Labo (hors France)"}
      </span>
    </div>
  );
}
