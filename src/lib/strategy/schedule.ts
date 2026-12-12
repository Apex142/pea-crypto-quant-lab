export interface LogicalAppointment {
  title: string;
  dateLabel: string;
  isoDate: string;
  timeWindow: string;
  reason: string;
  badge: "SYNCHRO" | "ACHAT" | "CATALYSEUR";
}

export interface LogicalSchedule {
  todayStatus: string;
  isTodayFullCommonSession: boolean;
  nextSync: LogicalAppointment;
  nextBuyWindow: LogicalAppointment;
  nextMilestone: LogicalAppointment;
}

/**
 * Known Euronext Paris + NYSE full holidays & half-days (2026-2027).
 * Strictly deterministic: never invents random dates.
 */
const NON_FULL_COMMON_SESSIONS: Record<string, string> = {
  "2026-01-01": "Jour de l'An (Euronext & NYSE fermés)",
  "2026-01-19": "Martin Luther King Jr. Day (NYSE fermé)",
  "2026-02-16": "Presidents' Day (NYSE fermé)",
  "2026-04-03": "Vendredi Saint (Euronext & NYSE fermés)",
  "2026-04-06": "Lundi de Pâques (Euronext fermé)",
  "2026-05-01": "Fête du Travail (Euronext fermé)",
  "2026-05-25": "Memorial Day (NYSE fermé)",
  "2026-06-19": "Juneteenth (NYSE fermé)",
  "2026-07-03": "Independence Day observé (NYSE fermé)",
  "2026-09-07": "Labor Day (NYSE fermé)",
  "2026-11-26": "Thanksgiving US (NYSE fermé)",
  "2026-11-27": "Lendemain de Thanksgiving (demi-séance NYSE)",
  "2026-12-24": "Veille de Noël (demi-séance Euronext & NYSE)",
  "2026-12-25": "Noël (Euronext & NYSE fermés)",
  "2026-12-31": "Veille du Nouvel An (demi-séance Euronext)",
  "2027-01-01": "Jour de l'An (Euronext & NYSE fermés)",
  "2027-01-18": "Martin Luther King Jr. Day (NYSE fermé)",
  "2027-02-15": "Presidents' Day (NYSE fermé)",
  "2027-03-26": "Vendredi Saint (Euronext & NYSE fermés)",
  "2027-03-29": "Lundi de Pâques (Euronext fermé)",
  "2027-05-31": "Memorial Day (NYSE fermé)",
  "2027-06-18": "Juneteenth observé (NYSE fermé)",
  "2027-07-05": "Independence Day observé (NYSE fermé)",
  "2027-09-06": "Labor Day (NYSE fermé)",
  "2027-11-25": "Thanksgiving US (NYSE fermé)",
  "2027-11-26": "Lendemain de Thanksgiving (demi-séance NYSE)",
  "2027-12-24": "Veille de Noël (Euronext/NYSE fermé/demi-séance)",
  "2027-12-31": "Veille du Nouvel An (demi-séance Euronext)",
  "2028-01-17": "Martin Luther King Jr. Day (NYSE fermé)",
  "2028-02-21": "Presidents' Day (NYSE fermé)",
  "2028-04-14": "Vendredi Saint (Euronext & NYSE fermés)",
  "2028-04-17": "Lundi de Pâques (Euronext fermé)",
  "2028-05-01": "Fête du Travail (Euronext fermé)",
  "2028-05-29": "Memorial Day (NYSE fermé)",
  "2028-06-19": "Juneteenth (NYSE fermé)",
  "2028-07-04": "Independence Day (NYSE fermé)",
  "2028-09-04": "Labor Day (NYSE fermé)",
  "2028-11-23": "Thanksgiving US (NYSE fermé)",
  "2028-11-24": "Lendemain de Thanksgiving (demi-séance NYSE)",
  "2028-12-25": "Noël (Euronext & NYSE fermés)",
};

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function formatFrDate(iso: string): string {
  const [y, m, day] = iso.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, day));
  return new Intl.DateTimeFormat("fr-FR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);
}

export function isFullCommonSession(isoDate: string): { ok: boolean; reason?: string } {
  const [y, m, day] = isoDate.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, day));
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) {
    return { ok: false, reason: "Week-end (marchés fermés)" };
  }
  if (NON_FULL_COMMON_SESSIONS[isoDate]) {
    return { ok: false, reason: NON_FULL_COMMON_SESSIONS[isoDate] };
  }
  return { ok: true };
}

export function addFullCommonSessions(startIso: string, count: number): string {
  const [y, m, day] = startIso.split("-").map(Number);
  const cur = new Date(Date.UTC(y, m - 1, day));
  let added = 0;
  let guard = 0;
  while (added < count && guard < 60) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const iso = toIsoDate(cur);
    if (isFullCommonSession(iso).ok) {
      added++;
    }
    guard++;
  }
  return toIsoDate(cur);
}

export function computeLogicalSchedule(params: {
  todayIso: string;
  regime: "GREEN" | "RED";
  rv20Triggered: boolean;
  vixRatio: number | null;
  phase0GatePassed: boolean;
  upcomingEvents: Array<{ event_type: string; event_timestamp_utc: string; title: string }>;
}): LogicalSchedule {
  const todayCheck = isFullCommonSession(params.todayIso);
  const isStressed = params.rv20Triggered || (params.vixRatio !== null && params.vixRatio > 1.0);

  // 1. Next logical Sync & Codex Committee date
  let nextSyncIso: string;
  let nextSyncReason: string;
  if (!todayCheck.ok) {
    nextSyncIso = addFullCommonSessions(params.todayIso, 1);
    nextSyncReason = `Aujourd'hui bloqué (${todayCheck.reason}) : retour dès la 1re séance pleine commune Paris + New York.`;
  } else if (isStressed) {
    nextSyncIso = addFullCommonSessions(params.todayIso, 2);
    nextSyncReason =
      "Alerte volatilité encore active (hystérésis RV20 ou VIX/VIX3M > 1) : point de suivi rapproché toutes les 2 séances communes.";
  } else if (params.regime === "RED") {
    nextSyncIso = addFullCommonSessions(params.todayIso, 3);
    nextSyncReason =
      "Régime ROUGE : suivi toutes les 3 séances communes pour guetter les 3 clôtures de retour en VERT.";
  } else {
    nextSyncIso = addFullCommonSessions(params.todayIso, 5);
    nextSyncReason =
      "Régime VERT calme : contrôle hebdomadaire (toutes les 5 séances communes) + check-in émotionnel.";
  }

  // 2. Next logical BoursoBank Buy Window (strictly full common session, skipping back-to-back FOMC/CPI collisions)
  const nextCommon1 = todayCheck.ok ? params.todayIso : addFullCommonSessions(params.todayIso, 1);
  const futureBinaryEvent = params.upcomingEvents.find(
    (e) => (e.event_type === "FOMC" || e.event_type === "CPI_US") && e.event_timestamp_utc.slice(0, 10) >= params.todayIso
  );
  const binaryEventsByDate = new Map<string, string>();
  for (const e of params.upcomingEvents) {
    if (e.event_type === "FOMC" || e.event_type === "CPI_US") {
      const evDate = e.event_timestamp_utc.slice(0, 10);
      if (evDate >= params.todayIso) {
        binaryEventsByDate.set(evDate, e.event_type);
      }
    }
  }

  let nextBuyIso = nextCommon1;
  let nextBuyReason = todayCheck.ok
    ? "Séance pleine commune active : fenêtre optimale Paris + New York (spreads au plus bas)."
    : `Report automatique hors ${todayCheck.reason} : 1re séance pleine commune disponible pour passer ton ordre BoursoBank.`;

  const skippedEvents: string[] = [];
  let shiftGuard = 0;
  while (binaryEventsByDate.has(nextBuyIso) && shiftGuard < 5) {
    skippedEvents.push(`${binaryEventsByDate.get(nextBuyIso)} (${nextBuyIso})`);
    nextBuyIso = addFullCommonSessions(nextBuyIso, 1);
    shiftGuard++;
  }
  if (skippedEvents.length > 0) {
    nextBuyReason = `Événement(s) binaire(s) ${skippedEvents.join(" + ")} : fenêtre décalée au lendemain post-annonce.`;
  }

  const buyTargetNote = !params.phase0GatePassed
    ? "WPEA (x1) uniquement (Gate Phase 0 verrouillé)"
    : params.regime === "RED"
      ? "Part Core WPEA uniquement (part tactique en Lot Daté WAIT)"
      : isStressed
        ? "WPEA (x1) privilégié tant que RV20 ≥ 30 %"
        : "Plan complet WPEA + CL2 selon Palier Lifecycle";

  // 3. Hypothetical Milestone Date (either earliest RV20 calm reset +5 sessions, or next FOMC/CPI macro catalyst)
  let milestoneIso: string;
  let milestoneTitle: string;
  let milestoneReason: string;

  if (params.rv20Triggered) {
    // Mathematically impossible for RV20 cooldown (5 calm sessions) to finish before +5 full common sessions
    const minCalmIso = addFullCommonSessions(nextCommon1, 5);
    milestoneIso = minCalmIso;
    milestoneTitle = "Retour au calme volatilité (au plus tôt)";
    milestoneReason =
      "La règle RV20 exige 5 séances pleines communes consécutives ≤ 20 % : impossible mathématiquement avant cette date au plus tôt.";
  } else if (futureBinaryEvent) {
    milestoneIso = futureBinaryEvent.event_timestamp_utc.slice(0, 10);
    milestoneTitle = `Catalyseur Macro : ${futureBinaryEvent.event_type}`;
    milestoneReason = `${futureBinaryEvent.title} — événement officiel archivé susceptible de redéfinir la tendance des taux et du marché.`;
  } else {
    milestoneIso = addFullCommonSessions(params.todayIso, 20);
    milestoneTitle = "Prochain cycle mensuel canonique";
    milestoneReason = "Prochaine revue mensuelle complète (versement C_m + réévaluation du Palier Lifecycle).";
  }

  return {
    todayStatus: todayCheck.ok
      ? "Séance pleine commune Euronext + NYSE ouverte"
      : `Hors séance pleine commune : ${todayCheck.reason}`,
    isTodayFullCommonSession: todayCheck.ok,
    nextSync: {
      title: "Prochaine Synchro & Comité Codex",
      dateLabel: formatFrDate(nextSyncIso),
      isoDate: nextSyncIso,
      timeWindow: "15h30 ou après 17h40 (Europe/Paris)",
      reason: nextSyncReason,
      badge: "SYNCHRO",
    },
    nextBuyWindow: {
      title: "Prochaine Fenêtre d'Achat BoursoBank",
      dateLabel: formatFrDate(nextBuyIso),
      isoDate: nextBuyIso,
      timeWindow: "15h45 – 17h15 (Europe/Paris)",
      reason: `${nextBuyReason} Cible : ${buyTargetNote}.`,
      badge: "ACHAT",
    },
    nextMilestone: {
      title: milestoneTitle,
      dateLabel: formatFrDate(milestoneIso),
      isoDate: milestoneIso,
      timeWindow: "Date hypothétique minimale",
      reason: milestoneReason,
      badge: "CATALYSEUR",
    },
  };
}
