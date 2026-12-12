import Database from "better-sqlite3";
import { withImmediateTransaction } from "./client";

export interface PostingInput {
  accountCode: string;
  debitMicro: number;
  creditMicro: number;
  assetIsin?: string | null;
  qtyDelta?: number;
  unitPriceMicro?: number;
}

export interface LedgerEntryInput {
  clientRequestId: string;
  entryType:
    | "INITIAL_SEED"
    | "DEPOSIT"
    | "BUY_EXECUTION"
    | "SELL_EXECUTION"
    | "CASH_RESERVE"
    | "CASH_RELEASE"
    | "SETTLEMENT"
    | "REVERSAL"
    | "ADJUSTMENT";
  tradeDate: string;
  settlementDate: string;
  description: string;
  referenceId?: string | null;
  reversalOfId?: number | null;
  postings: PostingInput[];
}

export interface PortfolioProjection {
  accounts: Record<
    string,
    {
      balanceMicro: number;
      qty: number;
    }
  >;
  cashCoreSettledMicro: number;
  cashTacticalSettledMicro: number;
  cashReservedMicro: number;
  buyingPowerUnsettledMicro: number;
  totalDepositsMicro: number;
  totalFeesMicro: number;
  realizedPnlMicro: number;
  positions: Array<{
    accountCode: string;
    isin: string;
    ticker: string;
    pocket: "CORE" | "TACTICAL" | "LEGACY";
    qty: number;
    bookValueMicro: number;
  }>;
  invariantBalanced: boolean;
  totalDebitsMicro: number;
  totalCreditsMicro: number;
}

const ACCOUNT_META: Record<string, { isin: string; ticker: string; pocket: "CORE" | "TACTICAL" | "LEGACY" }> = {
  ASSET_WPEA_CORE: { isin: "IE0002XZSHO1", ticker: "WPEA", pocket: "CORE" },
  ASSET_WPEA_TACTICAL: { isin: "IE0002XZSHO1", ticker: "WPEA", pocket: "TACTICAL" },
  ASSET_CL2: { isin: "FR0010755611", ticker: "CL2", pocket: "TACTICAL" },
  ASSET_OPCVM_MONETAIRE: { isin: "FR0000447039", ticker: "AXA_PEA", pocket: "TACTICAL" },
  ASSET_PUST_LEGACY: { isin: "FR0011871110", ticker: "PUST", pocket: "LEGACY" },
  ASSET_ESEH_LEGACY: { isin: "FR0013041530", ticker: "ESEH", pocket: "LEGACY" },
};

/**
 * Append-only double-entry journal writer.
 * Enforces:
 * 1) Strict integer micro-EUR amounts
 * 2) SUM(debits) === SUM(credits) > 0
 * 3) Idempotency via UNIQUE(client_request_id)
 */
export function postJournalEntry(db: Database.Database, input: LedgerEntryInput): number {
  if (!input.postings.length) {
    throw new Error("Journal entry must have at least two postings.");
  }

  let totalDebits = 0;
  let totalCredits = 0;
  for (const p of input.postings) {
    if (!Number.isInteger(p.debitMicro) || !Number.isInteger(p.creditMicro)) {
      throw new Error("All amounts must be strict integer micro-EUR.");
    }
    if (p.debitMicro < 0 || p.creditMicro < 0) {
      throw new Error("Debit and credit amounts must be non-negative.");
    }
    if (p.debitMicro === 0 && p.creditMicro === 0) {
      throw new Error("Posting must have a positive debit or credit.");
    }
    totalDebits += p.debitMicro;
    totalCredits += p.creditMicro;
  }

  if (totalDebits !== totalCredits || totalDebits <= 0) {
    throw new Error(
      `Double-entry invariant violated: debits (${totalDebits}) !== credits (${totalCredits})`
    );
  }

  return withImmediateTransaction(db, () => {
    const existing = db
      .prepare("SELECT id FROM ledger_entries WHERE client_request_id = ?")
      .get(input.clientRequestId) as { id: number } | undefined;

    if (existing) {
      return existing.id;
    }

    const now = new Date().toISOString();
    const res = db
      .prepare(
        `INSERT INTO ledger_entries
         (client_request_id, entry_type, trade_date, settlement_date, description, reference_id, reversal_of_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.clientRequestId,
        input.entryType,
        input.tradeDate,
        input.settlementDate,
        input.description,
        input.referenceId ?? null,
        input.reversalOfId ?? null,
        now
      );

    const entryId = Number(res.lastInsertRowid);
    const stmt = db.prepare(
      `INSERT INTO ledger_postings
       (entry_id, account_code, debit_micro, credit_micro, asset_isin, qty_delta, unit_price_micro)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    for (const p of input.postings) {
      stmt.run(
        entryId,
        p.accountCode,
        p.debitMicro,
        p.creditMicro,
        p.assetIsin ?? null,
        p.qtyDelta ?? 0,
        p.unitPriceMicro ?? 0
      );
    }

    return entryId;
  });
}

/**
 * Reconstructs the entire portfolio projection deterministically from the append-only journal.
 */
export function getPortfolioProjection(db: Database.Database): PortfolioProjection {
  const rows = db
    .prepare(
      `SELECT account_code,
              SUM(debit_micro) AS total_debit,
              SUM(credit_micro) AS total_credit,
              SUM(qty_delta) AS total_qty
       FROM ledger_postings
       GROUP BY account_code`
    )
    .all() as Array<{
    account_code: string;
    total_debit: number;
    total_credit: number;
    total_qty: number;
  }>;

  const accounts: Record<string, { balanceMicro: number; qty: number }> = {};
  let totalDebitsMicro = 0;
  let totalCreditsMicro = 0;

  for (const r of rows) {
    totalDebitsMicro += r.total_debit;
    totalCreditsMicro += r.total_credit;
    accounts[r.account_code] = {
      balanceMicro: r.total_debit - r.total_credit,
      qty: r.total_qty,
    };
  }

  const getBal = (code: string) => accounts[code]?.balanceMicro ?? 0;

  const positions: PortfolioProjection["positions"] = [];
  for (const [code, meta] of Object.entries(ACCOUNT_META)) {
    const acc = accounts[code];
    if (acc && acc.qty > 0) {
      positions.push({
        accountCode: code,
        isin: meta.isin,
        ticker: meta.ticker,
        pocket: meta.pocket,
        qty: acc.qty,
        bookValueMicro: acc.balanceMicro,
      });
    }
  }

  return {
    accounts,
    cashCoreSettledMicro: getBal("CASH_CORE_SETTLED"),
    cashTacticalSettledMicro: getBal("CASH_TACTICAL_SETTLED"),
    cashReservedMicro: getBal("CASH_RESERVED"),
    buyingPowerUnsettledMicro: getBal("BUYING_POWER_UNSETTLED"),
    totalDepositsMicro: -getBal("EQUITY_DEPOSITS"), // Equity is credit-normal
    totalFeesMicro: getBal("EXPENSE_BROKERAGE_FEES"),
    realizedPnlMicro: -getBal("PNL_REALIZED"),
    positions,
    invariantBalanced: totalDebitsMicro === totalCreditsMicro,
    totalDebitsMicro,
    totalCreditsMicro,
  };
}

/**
 * Validates a checkbox execution (supports partial fills, idempotent by clientRequestId).
 * Runs atomically inside BEGIN IMMEDIATE.
 */
export interface ValidateExecutionInput {
  proposedOrderId: number;
  clientRequestId: string;
  actualQty: number;
  actualUnitPriceMicro: number;
  actualFeeMicro: number;
  tradeDate: string;
  settlementDate: string;
  emotionalTag: "CALME" | "PEUR" | "FOMO" | "IMPULSION";
  note?: string;
}

export function validateCheckboxExecution(
  db: Database.Database,
  input: ValidateExecutionInput
): { executionId: number; newStatus: string; adherenceStatus: "CONFORME" | "ECART_HUMAIN" } {
  if (!Number.isInteger(input.actualQty) || input.actualQty < 1) {
    throw new Error("La quantité exécutée doit être un entier >= 1.");
  }
  if (!Number.isInteger(input.actualUnitPriceMicro) || input.actualUnitPriceMicro <= 0) {
    throw new Error("Le prix unitaire réel doit être un entier positif (micro-EUR).");
  }
  if (!Number.isInteger(input.actualFeeMicro) || input.actualFeeMicro < 0) {
    throw new Error("Les frais réels doivent être un entier >= 0 (micro-EUR).");
  }

  return withImmediateTransaction(db, () => {
    // Idempotency check inside transaction
    const existingExec = db
      .prepare("SELECT id, adherence_status, proposed_order_id FROM executions WHERE client_request_id = ?")
      .get(input.clientRequestId) as
      | { id: number; adherence_status: "CONFORME" | "ECART_HUMAIN"; proposed_order_id: number }
      | undefined;

    if (existingExec) {
      const ord = db
        .prepare("SELECT status FROM proposed_orders WHERE id = ?")
        .get(existingExec.proposed_order_id) as { status: string };
      return {
        executionId: existingExec.id,
        newStatus: ord.status,
        adherenceStatus: existingExec.adherence_status,
      };
    }

    const order = db
      .prepare("SELECT * FROM proposed_orders WHERE id = ?")
      .get(input.proposedOrderId) as
      | {
          id: number;
          action: "BUY" | "SELL";
          isin: string;
          ticker: string;
          pocket: "CORE" | "TACTICAL" | "LEGACY";
          proposed_qty: number;
          filled_qty: number;
          limit_price_micro: number;
          status: string;
        }
      | undefined;

    if (!order) {
      throw new Error(`Ordre proposé #${input.proposedOrderId} introuvable.`);
    }

    if (["EXECUTED", "SKIPPED", "CANCELLED", "EXPIRED"].includes(order.status)) {
      throw new Error(`Impossible d'exécuter un ordre déjà dans l'état terminal ${order.status}.`);
    }

    const remainingQty = order.proposed_qty - order.filled_qty;
    if (input.actualQty > remainingQty) {
      throw new Error(
        `Sur-exécution interdite : demandé ${input.actualQty}, restant ${remainingQty} (SUM(qté) <= proposed_qty).`
      );
    }

    const assetAccount = resolveAssetAccount(order.isin, order.pocket);
    const cashAccount = order.pocket === "CORE" ? "CASH_CORE_SETTLED" : "CASH_TACTICAL_SETTLED";
    const siblingCashAccount = order.pocket === "CORE" ? "CASH_TACTICAL_SETTLED" : "CASH_CORE_SETTLED";
    const grossMicro = input.actualQty * input.actualUnitPriceMicro;
    const now = new Date().toISOString();

    const postings: PostingInput[] = [];
    if (order.action === "BUY") {
      const totalSpendMicro = grossMicro + input.actualFeeMicro;
      const getBal = (acc: string) => {
        const r = db
          .prepare(
            "SELECT COALESCE(SUM(debit_micro) - SUM(credit_micro), 0) AS bal FROM ledger_postings WHERE account_code = ?"
          )
          .get(acc) as { bal: number };
        return r.bal;
      };
      const primaryBal = getBal(cashAccount);
      const siblingBal = getBal(siblingCashAccount);
      const totalSettled = primaryBal + siblingBal;

      if (totalSettled < totalSpendMicro) {
        throw new Error(
          `Espèces PEA insuffisantes : disponible ${(totalSettled / 1e6).toFixed(2)} €, requis ${(totalSpendMicro / 1e6).toFixed(2)} € (frais inclus).`
        );
      }

      // Debit Asset (gross), Debit Fee Expense (fee), Credit Cash (drawing from primary pocket first, then sibling pocket so neither goes negative!)
      postings.push({
        accountCode: assetAccount,
        debitMicro: grossMicro,
        creditMicro: 0,
        assetIsin: order.isin,
        qtyDelta: input.actualQty,
        unitPriceMicro: input.actualUnitPriceMicro,
      });
      if (input.actualFeeMicro > 0) {
        postings.push({
          accountCode: "EXPENSE_BROKERAGE_FEES",
          debitMicro: input.actualFeeMicro,
          creditMicro: 0,
        });
      }
      const fromPrimary = Math.max(0, Math.min(primaryBal, totalSpendMicro));
      const fromSibling = totalSpendMicro - fromPrimary;
      if (fromPrimary > 0) {
        postings.push({
          accountCode: cashAccount,
          debitMicro: 0,
          creditMicro: fromPrimary,
        });
      }
      if (fromSibling > 0) {
        postings.push({
          accountCode: siblingCashAccount,
          debitMicro: 0,
          creditMicro: fromSibling,
        });
      }
    } else {
      // SELL: Verify sufficient virtual stock (never sell WPEA_Core via WPEA_Tactical!)
      const stockRow = db
        .prepare(
          `SELECT COALESCE(SUM(qty_delta), 0) AS qty,
                  COALESCE(SUM(debit_micro) - SUM(credit_micro), 0) AS book_micro
           FROM ledger_postings WHERE account_code = ?`
        )
        .get(assetAccount) as { qty: number; book_micro: number };

      if (stockRow.qty < input.actualQty) {
        throw new Error(
          `Stock virtuel insuffisant dans ${assetAccount} : disponible ${stockRow.qty}, vente demandée ${input.actualQty}.`
        );
      }

      const avgCostMicro = Math.round(stockRow.book_micro / stockRow.qty);
      const costBasisSoldMicro =
        input.actualQty === stockRow.qty ? stockRow.book_micro : avgCostMicro * input.actualQty;
      const netProceedsMicro = grossMicro - input.actualFeeMicro;
      if (netProceedsMicro <= 0) {
        throw new Error("Les frais réels ne peuvent pas être supérieurs ou égaux au montant brut de la vente.");
      }
      const realizedPnlMicro = grossMicro - costBasisSoldMicro;

      // Proceeds go to tactical cash (settled or unsettled if settlementDate > tradeDate)
      const targetCash =
        input.settlementDate > input.tradeDate ? "BUYING_POWER_UNSETTLED" : "CASH_TACTICAL_SETTLED";

      postings.push({
        accountCode: targetCash,
        debitMicro: netProceedsMicro,
        creditMicro: 0,
      });
      if (input.actualFeeMicro > 0) {
        postings.push({
          accountCode: "EXPENSE_BROKERAGE_FEES",
          debitMicro: input.actualFeeMicro,
          creditMicro: 0,
        });
      }
      postings.push({
        accountCode: assetAccount,
        debitMicro: 0,
        creditMicro: costBasisSoldMicro,
        assetIsin: order.isin,
        qtyDelta: -input.actualQty,
        unitPriceMicro: avgCostMicro,
      });
      if (realizedPnlMicro > 0) {
        postings.push({
          accountCode: "PNL_REALIZED",
          debitMicro: 0,
          creditMicro: realizedPnlMicro,
        });
      } else if (realizedPnlMicro < 0) {
        postings.push({
          accountCode: "PNL_REALIZED",
          debitMicro: -realizedPnlMicro,
          creditMicro: 0,
        });
      }
    }

    // Write ledger entry directly inside this BEGIN IMMEDIATE transaction
    const ledgerRes = db
      .prepare(
        `INSERT INTO ledger_entries
         (client_request_id, entry_type, trade_date, settlement_date, description, reference_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `LEDGER_${input.clientRequestId}`,
        order.action === "BUY" ? "BUY_EXECUTION" : "SELL_EXECUTION",
        input.tradeDate,
        input.settlementDate,
        `${order.action} ${input.actualQty} ${order.ticker} (${order.pocket})`,
        String(order.id),
        now
      );

    const ledgerEntryId = Number(ledgerRes.lastInsertRowid);
    const postStmt = db.prepare(
      `INSERT INTO ledger_postings
       (entry_id, account_code, debit_micro, credit_micro, asset_isin, qty_delta, unit_price_micro)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    let deb = 0;
    let cred = 0;
    for (const p of postings) {
      deb += p.debitMicro;
      cred += p.creditMicro;
      postStmt.run(
        ledgerEntryId,
        p.accountCode,
        p.debitMicro,
        p.creditMicro,
        p.assetIsin ?? null,
        p.qtyDelta ?? 0,
        p.unitPriceMicro ?? 0
      );
    }
    if (deb !== cred) {
      throw new Error(`Invariant partie double rompu dans exécution: ${deb} !== ${cred}`);
    }

    const newFilledQty = order.filled_qty + input.actualQty;
    const newStatus = newFilledQty === order.proposed_qty ? "EXECUTED" : "PARTIALLY_EXECUTED";
    db.prepare(
      `UPDATE proposed_orders SET filled_qty = ?, status = ?, updated_at = ? WHERE id = ?`
    ).run(newFilledQty, newStatus, now, order.id);

    const slippageBps =
      ((input.actualUnitPriceMicro - order.limit_price_micro) / order.limit_price_micro) * 10000;
    const adherenceStatus: "CONFORME" | "ECART_HUMAIN" =
      Math.abs(slippageBps) <= 100 && input.emotionalTag !== "FOMO" && input.emotionalTag !== "IMPULSION"
        ? "CONFORME"
        : "ECART_HUMAIN";

    const execRes = db
      .prepare(
        `INSERT INTO executions
         (proposed_order_id, client_request_id, ledger_entry_id, trade_date, settlement_date,
          actual_qty, actual_unit_price_micro, actual_fee_micro, slippage_bps, adherence_status, emotional_tag, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        order.id,
        input.clientRequestId,
        ledgerEntryId,
        input.tradeDate,
        input.settlementDate,
        input.actualQty,
        input.actualUnitPriceMicro,
        input.actualFeeMicro,
        slippageBps,
        adherenceStatus,
        input.emotionalTag,
        input.note ?? null,
        now
      );

    return {
      executionId: Number(execRes.lastInsertRowid),
      newStatus,
      adherenceStatus,
    };
  });
}

export function skipProposedOrder(
  db: Database.Database,
  proposedOrderId: number,
  reason: string
): { circuitBreakerTriggered: boolean } {
  if (!reason.trim()) {
    throw new Error("Un motif est obligatoire pour ignorer ou reporter un ordre.");
  }

  return withImmediateTransaction(db, () => {
    const order = db
      .prepare("SELECT * FROM proposed_orders WHERE id = ?")
      .get(proposedOrderId) as
      | { id: number; status: string; is_mandatory_risk_exit: number; ticker: string }
      | undefined;

    if (!order) throw new Error(`Ordre #${proposedOrderId} introuvable.`);
    if (["EXECUTED", "SKIPPED", "CANCELLED", "EXPIRED"].includes(order.status)) {
      throw new Error(`Ordre déjà dans l'état ${order.status}.`);
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE proposed_orders SET status = 'SKIPPED', skip_reason = ?, updated_at = ? WHERE id = ?`
    ).run(reason.trim(), now, proposedOrderId);

    let circuitBreakerTriggered = false;
    if (order.is_mandatory_risk_exit === 1) {
      circuitBreakerTriggered = true;
      const cooldownDate = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      db.prepare(
        `INSERT INTO circuit_breaker_events (trigger_type, severity, description, triggered_at, cooldown_until, resolved)
         VALUES ('MANDATORY_EXIT_SKIPPED', 'CRITICAL', ?, ?, ?, 0)`
      ).run(
        `Violation de protocole : sortie obligatoire ${order.ticker} ignorée (motif: ${reason.trim()}). Gel poche active 3 dates mensuelles.`,
        now,
        cooldownDate
      );
    }

    return { circuitBreakerTriggered };
  });
}

export function recordDeposit(
  db: Database.Database,
  params: {
    clientRequestId: string;
    amountMicro: number;
    tradeDate: string;
    pocket: "CORE" | "TACTICAL";
    description: string;
  }
): number {
  if (params.amountMicro <= 0) {
    throw new Error("Le montant du versement doit être > 0.");
  }
  const targetCash = params.pocket === "CORE" ? "CASH_CORE_SETTLED" : "CASH_TACTICAL_SETTLED";
  return postJournalEntry(db, {
    clientRequestId: params.clientRequestId,
    entryType: "DEPOSIT",
    tradeDate: params.tradeDate,
    settlementDate: params.tradeDate,
    description: params.description,
    postings: [
      { accountCode: targetCash, debitMicro: params.amountMicro, creditMicro: 0 },
      { accountCode: "EQUITY_DEPOSITS", debitMicro: 0, creditMicro: params.amountMicro },
    ],
  });
}

function resolveAssetAccount(isin: string, pocket: "CORE" | "TACTICAL" | "LEGACY"): string {
  if (isin === "IE0002XZSHO1") {
    return pocket === "CORE" ? "ASSET_WPEA_CORE" : "ASSET_WPEA_TACTICAL";
  }
  if (isin === "FR0010755611") return "ASSET_CL2";
  if (isin === "FR0000447039") return "ASSET_OPCVM_MONETAIRE";
  if (isin === "FR0011871110") return "ASSET_PUST_LEGACY";
  if (isin === "FR0013041530") return "ASSET_ESEH_LEGACY";
  throw new Error(`ISIN non autorisé par l'allowlist V6.2 : ${isin}`);
}
