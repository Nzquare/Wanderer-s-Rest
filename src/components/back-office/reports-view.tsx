"use client";

import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { trpc } from "@/lib/trpc/client";
import type { AppRouter } from "@/server/trpc/routers/_app";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { StaffAssignSelect } from "@/components/ui/staff-assign-select";

type RouterOutputs = inferRouterOutputs<AppRouter>;
type TransactionRowData = RouterOutputs["reports"]["transactions"][number];

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}
function daysAgoISO(n: number) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}
function startOfMonthISO() {
  const d = new Date();
  d.setDate(1);
  return d.toISOString().slice(0, 10);
}
function startOfQuarterISO() {
  const d = new Date();
  d.setMonth(Math.floor(d.getMonth() / 3) * 3, 1);
  return d.toISOString().slice(0, 10);
}

/** Daily/monthly/quarterly summary (§Back Office daily/monthly/quarterly
 * summary) — quick jumps to common ranges rather than a separate report;
 * every tab already reads whatever from/to these set, same as typing
 * dates in by hand. "This Month"/"This Quarter" are month-to-date/
 * quarter-to-date (today, not the period's end) — reviewing a specific
 * past month or quarter still works, just by typing the dates in. */
const DATE_PRESETS = [
  { label: "Today", from: todayISO, to: todayISO },
  { label: "This Month", from: startOfMonthISO, to: todayISO },
  { label: "This Quarter", from: startOfQuarterISO, to: todayISO },
] as const;

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-2xl font-semibold text-foreground">{value}</p>
      <p className="text-xs text-foreground-muted">{label}</p>
    </div>
  );
}

const STATUS_STYLES: Record<string, string> = {
  PAID: "bg-status-success/15 text-status-success",
  REFUNDED: "bg-status-warning/15 text-status-warning",
  VOIDED: "bg-status-danger/15 text-status-danger",
  UNPAID: "bg-status-neutral/15 text-status-neutral",
  PARTIAL: "bg-status-neutral/15 text-status-neutral",
};

type ExportType =
  | "summary"
  | "transactions"
  | "salesByCategory"
  | "salesByProduct"
  | "gamesPlayed"
  | "promotionUsage"
  | "shiftReconciliation"
  | "voidRefund"
  | "memberCrm"
  | "playtimeByPricingType"
  | "timeClock";

function ExcelDownloadLink({ type, from, to }: { type: ExportType; from: string; to: string }) {
  return (
    <a
      href={`/api/reports/export?type=${type}&from=${from}&to=${to}`}
      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-black/5 dark:hover:bg-white/5"
    >
      ⬇ Download Excel
    </a>
  );
}

/** One row in the Transactions detail table, with a Void/Refund action for paid bills. */
function TransactionRow({ tx }: { tx: TransactionRowData }) {
  const utils = trpc.useUtils();
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [staffId, setStaffId] = useState("");
  const [pin, setPin] = useState("");
  const refund = trpc.sessions.refundSession.useMutation({
    onSuccess: async () => {
      setConfirming(false);
      setReason("");
      setStaffId("");
      setPin("");
      await utils.reports.transactions.invalidate();
    },
  });

  return (
    <>
      <tr className="border-b border-border last:border-0">
        <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
          {tx.endTime ? new Date(tx.endTime).toLocaleString() : "—"}
        </td>
        <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
          {tx.receiptNumber ?? "—"}
        </td>
        <td className="whitespace-nowrap px-3 py-2 text-foreground">{tx.tableCode}</td>
        <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{tx.memberName ?? "—"}</td>
        <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{tx.staffName ?? "—"}</td>
        <td className="whitespace-nowrap px-3 py-2 text-right text-foreground">
          ฿{tx.totalAmount.toFixed(2)}
        </td>
        <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{tx.paymentMethods || "—"}</td>
        <td className="px-3 py-2">
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[tx.paymentStatus] ?? ""}`}>
            {tx.paymentStatus}
          </span>
          {/* Who actually did the void/refund and why (§Transactions:
              record void/refund by who and why) — distinct from the
              Staff column above, which is whoever originally checked
              the bill out and, for a REFUNDED one, isn't necessarily
              the same person. */}
          {(tx.voidedOrRefundedBy || tx.voidedOrRefundedReason) && (
            <p className="mt-0.5 max-w-[220px] text-[11px] text-foreground-muted">
              by {tx.voidedOrRefundedBy ?? "unknown"}
              {tx.voidedOrRefundedReason ? `: ${tx.voidedOrRefundedReason}` : ""}
            </p>
          )}
        </td>
        <td className="whitespace-nowrap px-3 py-2 text-right">
          {tx.paymentStatus === "PAID" &&
            (confirming ? (
              <button onClick={() => setConfirming(false)} className="text-xs text-foreground-muted underline">
                Cancel
              </button>
            ) : (
              <button
                onClick={() => setConfirming(true)}
                className="text-xs font-medium text-status-danger underline"
              >
                Void / refund
              </button>
            ))}
        </td>
      </tr>
      {confirming && (
        <tr className="border-b border-border bg-background">
          <td colSpan={9} className="px-3 py-3">
            <div className="flex flex-wrap items-end gap-2">
              <div className="w-48">
                <label className="text-xs text-foreground-muted">Assigned to</label>
                <StaffAssignSelect value={staffId} onChange={setStaffId} className="h-9 w-full rounded-lg border border-border bg-surface px-2 text-sm" />
              </div>
              <div className="w-28">
                <label className="text-xs text-foreground-muted">Passcode</label>
                <input
                  type="password"
                  inputMode="numeric"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Passcode"
                  className="h-9 w-full rounded-lg border border-border bg-surface px-2 text-sm"
                />
              </div>
              <div className="min-w-64 flex-1">
                <label className="text-xs text-foreground-muted">
                  Reason (required — this bill has already been paid and checked out)
                </label>
                <input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. customer disputed the charge, duplicate payment…"
                  className="h-9 w-full rounded-lg border border-border bg-surface px-2 text-sm"
                />
              </div>
              <Button
                size="md"
                variant="danger"
                disabled={!reason.trim() || !staffId || !pin || refund.isPending}
                onClick={() => refund.mutate({ sessionId: tx.id, staffId, pin, reason: reason.trim() })}
              >
                Confirm refund
              </Button>
            </div>
            <p className="mt-1 text-xs text-foreground-muted">
              This marks the bill Refunded and reverses the EXP/rank it earned — for the linked
              member&apos;s lifetime spending too, and for anyone else who shared in this bill&apos;s EXP —
              logged as its own history entry, not erased. Achievements already unlocked from it
              are left alone.
            </p>
            {refund.error && <p className="mt-1 text-xs text-status-danger">{refund.error.message}</p>}
          </td>
        </tr>
      )}
    </>
  );
}

function TransactionsTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.transactions.useQuery({ from, to });

  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Transactions ({data.length})</p>
        <ExcelDownloadLink type="transactions" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No checked-out bills in range.</p>
      ) : (
        <table className="w-full min-w-[900px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Date</th>
              <th className="px-3 py-2 font-medium">Receipt #</th>
              <th className="px-3 py-2 font-medium">Table</th>
              <th className="px-3 py-2 font-medium">Member</th>
              <th className="px-3 py-2 font-medium">Staff</th>
              <th className="px-3 py-2 text-right font-medium">Total</th>
              <th className="px-3 py-2 font-medium">Payment</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {data.map((tx) => (
              <TransactionRow key={tx.id} tx={tx} />
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function SalesByCategoryTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.salesByCategory.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Sales by Category ({data.length})</p>
        <ExcelDownloadLink type="salesByCategory" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No orders in range.</p>
      ) : (
        <table className="w-full min-w-[500px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 text-right font-medium">Qty sold</th>
              <th className="px-3 py-2 text-right font-medium">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.categoryId} className="border-b border-border last:border-0">
                <td className="px-3 py-2 text-foreground">{row.categoryName}</td>
                <td className="px-3 py-2 text-right text-foreground-muted">{row.quantity}</td>
                <td className="px-3 py-2 text-right text-foreground">฿{row.revenue.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function PlaytimeByPricingTypeTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.playtimeByPricingType.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Playtime by Pricing Type ({data.length})</p>
        <ExcelDownloadLink type="playtimeByPricingType" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No checked-out bills in range.</p>
      ) : (
        <table className="w-full min-w-[700px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Pricing type</th>
              <th className="px-3 py-2 font-medium">Code</th>
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 text-right font-medium">Sessions</th>
              <th className="px-3 py-2 text-right font-medium">Avg length</th>
              <th className="px-3 py-2 text-right font-medium">Playtime revenue</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr
                key={`${row.pricingTypeId ?? "none"}::${row.category}`}
                className="border-b border-border last:border-0"
              >
                <td className="px-3 py-2 text-foreground">{row.name}</td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{row.code}</td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{row.category}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
                  {row.sessionCount}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
                  {row.avgMinutes} min
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground">
                  ฿{row.revenue.toFixed(2)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function SalesByProductTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.salesByProduct.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Sales by Product ({data.length})</p>
        <ExcelDownloadLink type="salesByProduct" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No orders in range.</p>
      ) : (
        <table className="w-full min-w-[600px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Product</th>
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 text-right font-medium">Qty sold</th>
              <th className="px-3 py-2 text-right font-medium">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.id} className="border-b border-border last:border-0">
                <td className="px-3 py-2 text-foreground">{row.name}</td>
                <td className="px-3 py-2 text-foreground-muted">{row.categoryName}</td>
                <td className="px-3 py-2 text-right text-foreground-muted">{row.quantity}</td>
                <td className="px-3 py-2 text-right text-foreground">฿{row.revenue.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function GamesPlayedTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.gamesPlayed.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Games Played ({data.length})</p>
        <ExcelDownloadLink type="gamesPlayed" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No games recorded in range.</p>
      ) : (
        <table className="w-full min-w-[500px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Game</th>
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 text-right font-medium">Plays</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.id} className="border-b border-border last:border-0">
                <td className="px-3 py-2 text-foreground">{row.name}</td>
                <td className="px-3 py-2 text-foreground-muted">{row.categoryName}</td>
                <td className="px-3 py-2 text-right text-foreground-muted">{row.plays}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function PromotionUsageTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.promotionUsage.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Promotions ({data.length})</p>
        <ExcelDownloadLink type="promotionUsage" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No discounts applied in range.</p>
      ) : (
        <table className="w-full min-w-[500px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Promotion</th>
              <th className="px-3 py-2 text-right font-medium">Times used</th>
              <th className="px-3 py-2 text-right font-medium">Total discount</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.promotionId ?? "manual"} className="border-b border-border last:border-0">
                <td className="px-3 py-2 text-foreground">{row.name}</td>
                <td className="px-3 py-2 text-right text-foreground-muted">{row.usageCount}</td>
                {/* A row is always exactly one type — EXP_BONUS promotions
                    (§Award EXP as promotion) show what they awarded
                    instead of a ฿ figure, never both. */}
                <td className="px-3 py-2 text-right text-status-danger">
                  {row.totalExpAwarded > 0
                    ? <span className="text-teal-600">+{row.totalExpAwarded} EXP</span>
                    : `-฿${row.totalDiscount.toFixed(2)}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function ShiftReconciliationTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.shiftReconciliation.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Shift / Cash Reconciliation ({data.length})</p>
        <ExcelDownloadLink type="shiftReconciliation" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No shifts opened in range.</p>
      ) : (
        <table className="w-full min-w-[820px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Opened</th>
              <th className="px-3 py-2 font-medium">Closed</th>
              <th className="px-3 py-2 font-medium">Opened by</th>
              <th className="px-3 py-2 font-medium">Closed by</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 text-right font-medium">Starting cash</th>
              <th className="px-3 py-2 text-right font-medium">Expected</th>
              <th className="px-3 py-2 text-right font-medium">Actual</th>
              <th className="px-3 py-2 text-right font-medium">Difference</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.id} className="border-b border-border last:border-0">
                <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
                  {new Date(row.openedAt).toLocaleString()}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
                  {row.closedAt ? new Date(row.closedAt).toLocaleString() : "—"}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground">{row.openedByName}</td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">
                  {row.closedByName ?? "—"}
                </td>
                <td className="whitespace-nowrap px-3 py-2">
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      row.status === "OPEN"
                        ? "bg-status-success/15 text-status-success"
                        : "bg-status-neutral/15 text-status-neutral"
                    }`}
                  >
                    {row.status}
                  </span>
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
                  ฿{row.startingCash.toFixed(2)}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
                  {row.expectedCash != null ? `฿${row.expectedCash.toFixed(2)}` : "—"}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
                  {row.actualCashCounted != null ? `฿${row.actualCashCounted.toFixed(2)}` : "—"}
                </td>
                <td
                  className={`whitespace-nowrap px-3 py-2 text-right font-medium ${
                    row.cashDifference == null
                      ? "text-foreground-muted"
                      : row.cashDifference === 0
                        ? "text-status-success"
                        : "text-status-danger"
                  }`}
                >
                  {row.cashDifference != null
                    ? `${row.cashDifference > 0 ? "+" : ""}฿${row.cashDifference.toFixed(2)}`
                    : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function VoidRefundTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.voidRefund.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Void &amp; Refund Detail ({data.length})</p>
        <ExcelDownloadLink type="voidRefund" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No voids or refunds in range.</p>
      ) : (
        <table className="w-full min-w-[820px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Date</th>
              <th className="px-3 py-2 font-medium">Type</th>
              <th className="px-3 py-2 font-medium">Table</th>
              <th className="px-3 py-2 font-medium">Member</th>
              <th className="px-3 py-2 font-medium">Staff</th>
              <th className="px-3 py-2 text-right font-medium">Amount</th>
              <th className="px-3 py-2 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.id} className="border-b border-border last:border-0">
                <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
                  {new Date(row.createdAt).toLocaleString()}
                </td>
                <td className="whitespace-nowrap px-3 py-2">
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[row.type] ?? ""}`}>
                    {row.type}
                  </span>
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground">{row.tableCode}</td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">
                  {row.memberName ?? "—"}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{row.staffName}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground">
                  {row.amount != null ? `฿${row.amount.toFixed(2)}` : "—"}
                </td>
                <td className="px-3 py-2 text-foreground-muted">{row.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

type TimeClockRowData = RouterOutputs["reports"]["timeClock"][number];

/** HTML datetime-local wants "YYYY-MM-DDTHH:mm" in local time, not the raw ISO string (which is UTC). */
function toDatetimeLocalValue(date: string | Date) {
  const d = new Date(date);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function TimeClockRow({ row, onChanged }: { row: TimeClockRowData; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [clockIn, setClockIn] = useState(toDatetimeLocalValue(row.clockIn));
  const [clockOut, setClockOut] = useState(row.clockOut ? toDatetimeLocalValue(row.clockOut) : "");
  const [notes, setNotes] = useState(row.notes ?? "");

  const update = trpc.timeClock.update.useMutation({
    onSuccess: () => {
      setEditing(false);
      onChanged();
    },
  });
  const remove = trpc.timeClock.delete.useMutation({ onSuccess: onChanged });

  if (editing) {
    return (
      <tr className="border-b border-border last:border-0 bg-background">
        <td className="px-3 py-2" colSpan={6}>
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <label className="text-xs text-foreground-muted">Clock in</label>
              <input
                type="datetime-local"
                value={clockIn}
                onChange={(e) => setClockIn(e.target.value)}
                className="h-9 rounded-lg border border-border bg-surface px-2 text-xs"
              />
            </div>
            <div>
              <label className="text-xs text-foreground-muted">Clock out</label>
              <input
                type="datetime-local"
                value={clockOut}
                onChange={(e) => setClockOut(e.target.value)}
                className="h-9 rounded-lg border border-border bg-surface px-2 text-xs"
              />
            </div>
            <div className="min-w-40 flex-1">
              <label className="text-xs text-foreground-muted">Notes</label>
              <input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="h-9 w-full rounded-lg border border-border bg-surface px-2 text-xs"
              />
            </div>
            <Button
              size="md"
              disabled={update.isPending}
              onClick={() =>
                update.mutate({
                  id: row.id,
                  clockIn: new Date(clockIn).toISOString(),
                  clockOut: clockOut ? new Date(clockOut).toISOString() : null,
                  notes: notes.trim() || undefined,
                })
              }
            >
              Save
            </Button>
            <Button size="md" variant="outline" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
          {update.error && <p className="mt-1 text-xs text-status-danger">{update.error.message}</p>}
        </td>
      </tr>
    );
  }

  return (
    <tr className="border-b border-border last:border-0">
      <td className="whitespace-nowrap px-3 py-2 text-foreground">{row.staffName}</td>
      <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
        {new Date(row.clockIn).toLocaleString()}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
        {row.clockOut ? (
          new Date(row.clockOut).toLocaleString()
        ) : (
          <span className="rounded-full bg-status-success/15 px-2 py-0.5 font-medium text-status-success">
            Still clocked in
          </span>
        )}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
        {(row.durationMinutes / 60).toFixed(1)}h
      </td>
      <td className="px-3 py-2 text-foreground-muted">{row.notes ?? "—"}</td>
      <td className="whitespace-nowrap px-3 py-2 text-right text-xs">
        {confirmingDelete ? (
          <span className="flex items-center justify-end gap-1.5">
            <button
              disabled={remove.isPending}
              onClick={() => remove.mutate({ id: row.id })}
              className="font-medium text-status-danger underline"
            >
              Confirm
            </button>
            <button onClick={() => setConfirmingDelete(false)} className="text-foreground-muted underline">
              Cancel
            </button>
          </span>
        ) : (
          <span className="flex items-center justify-end gap-3">
            <button onClick={() => setEditing(true)} className="text-teal-600 underline">
              Edit
            </button>
            <button onClick={() => setConfirmingDelete(true)} className="text-status-danger underline">
              Delete
            </button>
          </span>
        )}
      </td>
    </tr>
  );
}

function TimeClockTable({ from, to }: { from: string; to: string }) {
  const utils = trpc.useUtils();
  const { data, isLoading } = trpc.reports.timeClock.useQuery({ from, to });
  const onChanged = () => utils.reports.timeClock.invalidate();
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">Time Clock ({data.length})</p>
        <ExcelDownloadLink type="timeClock" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No clock-ins in range.</p>
      ) : (
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Staff</th>
              <th className="px-3 py-2 font-medium">Clock in</th>
              <th className="px-3 py-2 font-medium">Clock out</th>
              <th className="px-3 py-2 text-right font-medium">Hours</th>
              <th className="px-3 py-2 font-medium">Notes</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <TimeClockRow key={row.id} row={row} onChanged={onChanged} />
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function MemberCrmTable({ from, to }: { from: string; to: string }) {
  const { data, isLoading } = trpc.reports.memberCrm.useQuery({ from, to });
  if (isLoading || !data) return <p className="text-sm text-foreground-muted">Loading…</p>;

  return (
    <Card className="overflow-x-auto p-0">
      <div className="flex items-center justify-between gap-2 border-b border-border p-4">
        <p className="font-medium text-foreground">
          Member / CRM ({data.length}) — sorted by lifetime spending
        </p>
        <ExcelDownloadLink type="memberCrm" from={from} to={to} />
      </div>
      {data.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No members yet.</p>
      ) : (
        <table className="w-full min-w-[820px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Adventurer</th>
              <th className="px-3 py-2 font-medium">Rank</th>
              <th className="px-3 py-2 text-right font-medium">Lifetime EXP</th>
              <th className="px-3 py-2 text-right font-medium">Lifetime spending</th>
              <th className="px-3 py-2 text-right font-medium">Visits</th>
              <th className="px-3 py-2 font-medium">Joined</th>
              <th className="px-3 py-2 font-medium">Last visit</th>
              <th className="px-3 py-2 font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.id} className="border-b border-border last:border-0">
                <td className="whitespace-nowrap px-3 py-2 text-foreground">
                  {row.adventurerName}
                  {row.newInPeriod && (
                    <span className="ml-2 rounded-full bg-teal-500/15 px-2 py-0.5 text-xs font-medium text-teal-700 dark:text-teal-300">
                      New
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{row.rankName}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
                  {row.lifetimeExp}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground">
                  ฿{row.lifetimeSpending.toFixed(2)}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-foreground-muted">
                  {row.visits}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
                  {new Date(row.joinDate).toLocaleDateString()}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
                  {row.lastVisit ? new Date(row.lastVisit).toLocaleDateString() : "—"}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{row.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function AuditLogTable() {
  const { data: auditLog } = trpc.reports.auditLog.useQuery();

  return (
    <Card className="overflow-x-auto p-0">
      {!auditLog || auditLog.length === 0 ? (
        <p className="p-4 text-sm text-foreground-muted">No audit entries yet.</p>
      ) : (
        <table className="w-full min-w-[700px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-foreground-muted">
              <th className="px-3 py-2 font-medium">Time</th>
              <th className="px-3 py-2 font-medium">Action</th>
              <th className="px-3 py-2 font-medium">Entity</th>
              <th className="px-3 py-2 font-medium">Staff</th>
              <th className="px-3 py-2 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody>
            {auditLog.map((entry) => (
              <tr key={entry.id} className="border-b border-border last:border-0">
                <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-muted">
                  {new Date(entry.createdAt).toLocaleString()}
                </td>
                <td className="whitespace-nowrap px-3 py-2 font-medium text-foreground">
                  {entry.action.replace(/_/g, " ")}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">{entry.entityType}</td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground-muted">
                  {entry.staff?.name ?? entry.actorNameSnapshot ?? "System"}
                </td>
                <td className="px-3 py-2 text-foreground-muted">{entry.reason ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

const REPORT_TABS = [
  { key: "overview", label: "Overview" },
  { key: "transactions", label: "Transactions" },
  { key: "salesByCategory", label: "Sales by Category" },
  { key: "salesByProduct", label: "Sales by Product" },
  { key: "playtimeByPricingType", label: "Playtime by Pricing Type" },
  { key: "gamesPlayed", label: "Games Played" },
  { key: "promotionUsage", label: "Promotions" },
  { key: "shiftReconciliation", label: "Shift Reconciliation" },
  { key: "voidRefund", label: "Void & Refund" },
  { key: "memberCrm", label: "Member / CRM" },
  { key: "timeClock", label: "Time Clock" },
  { key: "audit", label: "Audit Log" },
] as const;
type ReportTab = (typeof REPORT_TABS)[number]["key"];

export function ReportsView() {
  const [from, setFrom] = useState(daysAgoISO(7));
  const [to, setTo] = useState(todayISO());
  const [tab, setTab] = useState<ReportTab>("overview");
  const { data, isLoading } = trpc.reports.summary.useQuery({ from, to }, { enabled: tab === "overview" });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1 rounded-full bg-surface p-1">
          {REPORT_TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`rounded-full px-4 py-1.5 text-sm font-medium ${tab === t.key ? "bg-teal-500 text-brand-950" : "text-foreground-muted"}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {tab !== "audit" && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex gap-1">
              {DATE_PRESETS.map((p) => {
                const presetFrom = p.from();
                const presetTo = p.to();
                const active = from === presetFrom && to === presetTo;
                return (
                  <button
                    key={p.label}
                    onClick={() => {
                      setFrom(presetFrom);
                      setTo(presetTo);
                    }}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium ${
                      active
                        ? "border-teal-500 bg-teal-500/10 text-teal-700 dark:text-teal-300"
                        : "border-border text-foreground-muted hover:bg-black/5 dark:hover:bg-white/5"
                    }`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
            <input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="h-9 rounded-lg border border-border bg-background px-2 text-sm"
            />
            <span className="text-foreground-muted">to</span>
            <input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="h-9 rounded-lg border border-border bg-background px-2 text-sm"
            />
          </div>
        )}
        {tab === "overview" && <ExcelDownloadLink type="summary" from={from} to={to} />}
      </div>

      {tab === "overview" &&
        (isLoading || !data ? (
          <p className="text-sm text-foreground-muted">Loading…</p>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card className="space-y-3">
              <p className="font-medium text-foreground">Sales</p>
              <div className="grid grid-cols-2 gap-3">
                <Stat label="Total revenue" value={`฿${data.sales.totalRevenue.toFixed(2)}`} />
                <Stat label="Avg bill" value={`฿${data.sales.avgBill.toFixed(2)}`} />
                <Stat label="Table fee revenue" value={`฿${data.sales.tableFeeRevenue.toFixed(2)}`} />
                {/* Table fee split by category (§separate Hourly/All
                    day/D&D in reports) — Hourly vs capped-out All day
                    vs a D&D-named pricing type, same three buckets as
                    the Playtime by Pricing Type tab. Only shown when
                    nonzero so an unused category (e.g. no D&D tables)
                    doesn't clutter this grid with ฿0.00 tiles. */}
                {data.sales.tableFeeByCategory.Hourly > 0 && (
                  <Stat
                    label="Hourly revenue"
                    value={`฿${data.sales.tableFeeByCategory.Hourly.toFixed(2)}`}
                  />
                )}
                {data.sales.tableFeeByCategory["All day"] > 0 && (
                  <Stat
                    label="All day revenue"
                    value={`฿${data.sales.tableFeeByCategory["All day"].toFixed(2)}`}
                  />
                )}
                {data.sales.tableFeeByCategory["D&D"] > 0 && (
                  <Stat
                    label="D&D revenue"
                    value={`฿${data.sales.tableFeeByCategory["D&D"].toFixed(2)}`}
                  />
                )}
                {data.sales.tableFeeByCategory.Other > 0 && (
                  <Stat
                    label="Other playtime revenue"
                    value={`฿${data.sales.tableFeeByCategory.Other.toFixed(2)}`}
                  />
                )}
                {/* Everything that isn't the table fee — food, drinks,
                    and any other menu categories a café has (e.g. Goods),
                    same reasoning as the shift summary's "Menu sales"
                    (§not only food & drinks should be categorized). The
                    Sales by Category tab breaks this down further. */}
                <Stat label="Menu revenue" value={`฿${data.sales.foodDrinkRevenue.toFixed(2)}`} />
                <Stat label="Member revenue" value={`฿${data.sales.memberRevenue.toFixed(2)}`} />
                <Stat label="Non-member revenue" value={`฿${data.sales.nonMemberRevenue.toFixed(2)}`} />
              </div>
            </Card>

            <Card className="space-y-3">
              <p className="font-medium text-foreground">Payments</p>
              {/* Whichever payment methods actually got used in range
                  (§Payment methods — manage your own) — not a fixed
                  Cash/PromptPay/Card/Other set, since a café can add its
                  own (Line Man, Grab, ...) too. */}
              <div className="grid grid-cols-2 gap-3">
                {data.payments.map((m) => (
                  <Stat key={m.name} label={m.name} value={`฿${m.total.toFixed(2)}`} />
                ))}
                {data.payments.length === 0 && (
                  <p className="col-span-2 text-sm text-foreground-muted">No payments in range.</p>
                )}
              </div>
            </Card>

            <Card className="space-y-3">
              <p className="font-medium text-foreground">Tables</p>
              <div className="grid grid-cols-2 gap-3">
                <Stat label="Sessions" value={String(data.table.totalSessions)} />
                <Stat label="Total table hours" value={data.table.totalTableHours.toFixed(1)} />
                <Stat
                  label="Avg session length"
                  value={`${Math.round(data.table.avgSessionMinutes)} min`}
                />
                <Stat label="Voided" value={String(data.voidRefund.voidedCount)} />
                <Stat label="Refunded" value={String(data.voidRefund.refundedCount)} />
              </div>
            </Card>

            <Card className="space-y-3">
              <p className="font-medium text-foreground">Discounts</p>
              <div className="grid grid-cols-2 gap-3">
                <Stat label="Applied" value={String(data.discounts.count)} />
                <Stat label="Total value" value={`฿${data.discounts.total.toFixed(2)}`} />
              </div>
            </Card>

            <Card className="space-y-3">
              <p className="font-medium text-foreground">Membership</p>
              <div className="grid grid-cols-2 gap-3">
                <Stat label="Total members" value={String(data.membership.totalMembers)} />
                <Stat label="Active members" value={String(data.membership.activeMembers)} />
                <Stat label="New this period" value={String(data.membership.newMembers)} />
              </div>
            </Card>

            <Card className="space-y-2">
              <p className="font-medium text-foreground">Best-selling items</p>
              {data.topItems.length === 0 && (
                <p className="text-sm text-foreground-muted">No orders in range.</p>
              )}
              {data.topItems.map((i, idx) => (
                <div key={idx} className="flex justify-between text-sm">
                  <span className="text-foreground">{i.name}</span>
                  <span className="text-foreground-muted">{i.quantity} sold</span>
                </div>
              ))}
            </Card>

            <Card className="space-y-2">
              <p className="font-medium text-foreground">Most played games</p>
              {data.topGames.length === 0 && (
                <p className="text-sm text-foreground-muted">No games recorded in range.</p>
              )}
              {data.topGames.map((g, idx) => (
                <div key={idx} className="flex justify-between text-sm">
                  <span className="text-foreground">{g.name}</span>
                  <span className="text-foreground-muted">{g.plays} plays</span>
                </div>
              ))}
            </Card>

            <Card className="space-y-2">
              <p className="font-medium text-foreground">Most unlocked achievements</p>
              {data.topAchievements.length === 0 && (
                <p className="text-sm text-foreground-muted">None unlocked in range.</p>
              )}
              {data.topAchievements.map((a, idx) => (
                <div key={idx} className="flex justify-between text-sm">
                  <span className="text-foreground">{a.name}</span>
                  <span className="text-foreground-muted">{a.count}×</span>
                </div>
              ))}
            </Card>
          </div>
        ))}

      {tab === "transactions" && <TransactionsTable from={from} to={to} />}

      {tab === "salesByCategory" && <SalesByCategoryTable from={from} to={to} />}

      {tab === "salesByProduct" && <SalesByProductTable from={from} to={to} />}

      {tab === "playtimeByPricingType" && <PlaytimeByPricingTypeTable from={from} to={to} />}

      {tab === "gamesPlayed" && <GamesPlayedTable from={from} to={to} />}

      {tab === "promotionUsage" && <PromotionUsageTable from={from} to={to} />}

      {tab === "shiftReconciliation" && <ShiftReconciliationTable from={from} to={to} />}

      {tab === "voidRefund" && <VoidRefundTable from={from} to={to} />}

      {tab === "memberCrm" && <MemberCrmTable from={from} to={to} />}

      {tab === "timeClock" && <TimeClockTable from={from} to={to} />}

      {tab === "audit" && <AuditLogTable />}
    </div>
  );
}
