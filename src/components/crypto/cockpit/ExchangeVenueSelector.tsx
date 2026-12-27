"use client";

import { useState } from "react";
import { Building2, ChevronDown, ChevronUp, ShieldCheck } from "lucide-react";

/**
 * Single-Site Legal European Venue Badge (OKX Europe Spot USDC — MiCA France).
 * Keeps the cockpit clean (no 6-venue clutter) while making real costs, anti-dust checks,
 * and French regulatory/tax rules 100% transparent.
 */
export function ExchangeVenueSelector() {
  const [open, setOpen] = useState(false);

  return (
    <div className="mt-2 space-y-1.5 text-[11px] text-slate-300">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-semibold text-emerald-200">
          <Building2 className="h-3.5 w-3.5 text-emerald-400" />
          Site unique UE : OKX Europe Spot (USDC)
        </span>
        <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300">
          MiCA France • SEPA 0 € • API 0 €
        </span>
        <span className="rounded-full bg-sky-500/15 px-2 py-0.5 font-medium text-sky-300">
          0,20 % Taker • Spot-only • Vérif. frais & anti-poussière/crypto
        </span>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-0.5 text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline"
        >
          Détails réels {open ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
        </button>
      </div>

      {open && (
        <div className="rounded-lg border border-slate-700/80 bg-slate-950/80 p-2.5 text-[11px] leading-relaxed text-slate-300">
          <div className="mb-1 flex items-center gap-1.5 font-semibold text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5" /> Règles vérifiées avant chaque achat (fail-closed)
          </div>
          <ul className="list-disc space-y-0.5 pl-4 text-slate-400">
            <li><strong className="text-slate-200">Catalogue live UE :</strong> seules les paires actives en <code className="text-slate-200">USDC</code> sur <code className="text-slate-200">eea.okx.com</code> sont autorisées (aucune crypto hors OKX Europe).</li>
            <li><strong className="text-slate-200">Coût tout-compris VWAP :</strong> carnet OKX réel lu par crypto — rejet si coût aller-retour &gt; 0,85 % ou stop &lt; 4× le coût.</li>
            <li><strong className="text-slate-200">Anti-poussière :</strong> arrondi exact <code className="text-slate-200">lotSz</code>/<code className="text-slate-200">tickSz</code> et vérification que la quantité revendable après frais reste ≥ <code className="text-slate-200">minSz</code>.</li>
            <li><strong className="text-slate-200">Coûts & fiscalité France :</strong> virement SEPA gratuit (0 €), conversion initiale EUR↔USDC + risque de change USD/EUR, PFU 30 % au retrait EUR et déclaration compte étranger (3916-bis).</li>
            <li><strong className="text-amber-300">Simulation :</strong> 0 € réel engagé, 0 clé API, frais et fills estimés sur données publiques OKX/Binance. Le trading comporte un risque de perte en capital.</li>
          </ul>
        </div>
      )}
    </div>
  );
}
