"use client";

import { useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useRouter } from "next/navigation";
import type { inferRouterOutputs } from "@trpc/server";
import { trpc } from "@/lib/trpc/client";
import type { AppRouter } from "@/server/trpc/routers/_app";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ReceiptView } from "./receipt-view";
import { MemberLinkPanel } from "./member-link-panel";
import { PromotionPicker } from "./promotion-picker";
import { QrCodeImage } from "@/components/back-office/qr-code-image";
import { buildPromptPayPayload } from "@/lib/promptpay";
import { openCashDrawer, printInvoice } from "@/lib/thermal-print";
import { formatMinutesShort } from "./live-timer";

type RouterOutputs = inferRouterOutputs<AppRouter>;
type CheckoutResult = RouterOutputs["checkout"]["recordPayment"];
type CategoryGroup = RouterOutputs["checkout"]["getPreview"]["itemsByCategory"][number];

/** "Regular 1 · Student 1" — headcount per pricing type (§indicate how
 * many players per pricing type on the bill), not just the total player
 * count. Counts in first-seen order rather than alphabetically, so it
 * reads in the same order players were added to the table. */
function pricingTypeCounts(lines: { pricingTypeName?: string | null }[]): string {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const l of lines) {
    const name = l.pricingTypeName ?? "Other";
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return order.map((name) => `${name} ${counts.get(name)}`).join(" · ");
}

/**
 * Order items grouped by their menu category — Drinks, Snacks, Goods,
 * whatever categories exist — each its own subtotal line, instead of one
 * blanket "Food/drink" bucket that would mislabel non-food merchandise.
 *
 * Never touched by a Free Item promotion redemption (§Free item
 * redemptions) — what's ordered here is what was actually ordered and
 * priced at order time; a redeemed free item is a separate gift, shown of
 * its own accord below, not a change to any of these lines.
 */
function ItemsByCategoryLines({ groups, compact }: { groups: CategoryGroup[]; compact?: boolean }) {
  const headingCls = compact ? "flex justify-between" : "flex justify-between text-sm";
  const lineCls = compact
    ? "flex justify-between pl-2 text-xs"
    : "flex justify-between pl-3 text-xs text-foreground-muted";
  return (
    <>
      {groups.map((group) => (
        <div key={group.categoryId} className="space-y-1">
          <div className={headingCls}>
            <span>{group.categoryName}</span>
            <span>฿{group.subtotal.toFixed(2)}</span>
          </div>
          {group.items.map((item) => (
            <div key={item.id} className={lineCls}>
              <span>
                {item.quantity}× {item.nameEn}
              </span>
              <span>฿{item.lineTotal.toFixed(2)}</span>
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

interface PaymentRow {
  key: string;
  /** A PaymentMethod id (§Payment methods — manage your own), or "" while
   * the methods list is still loading. */
  methodId: string;
  amount: string;
  /** Cash-like methods only (countsAsCash) — what the customer actually
   * handed over, purely for the change-due calculator below. Never sent
   * to recordPayment; `amount` (locked to the remaining balance for a
   * single payment, same as any QR method) is what's recorded as paid. */
  cashReceived: string;
}

export function CheckoutClient({
  sessionId,
  tableId,
}: {
  sessionId: string;
  tableId: string;
}) {
  const router = useRouter();
  const utils = trpc.useUtils();
  const { data: preview, isLoading } = trpc.checkout.getPreview.useQuery({
    sessionId,
  });
  const { data: checkoutSettings } = trpc.settings.getCheckout.useQuery();
  const { data: cafeSettings } = trpc.settings.getCafe.useQuery();
  // Same fallback as receipt-view.tsx — matches what these settings
  // already default to, so an unconfigured install prints the same thing
  // it always did (§Receipt settings wiring).
  const cafeName = cafeSettings?.nameEn ?? "Wanderer's Rest";

  // Active payment methods (§Payment methods — manage your own) — Back
  // Office-managed now, not a fixed Cash/PromptPay/Card/Other set, so a
  // café can add its own (Line Man, Grab, ...). methodsById drives every
  // per-row behavior below (cash-received UI, QR code) instead of a
  // hardcoded string comparison against a specific method's code.
  const { data: paymentMethods } = trpc.paymentMethods.list.useQuery();
  const methodsById = new Map((paymentMethods ?? []).map((m) => [m.id, m]));

  // PromotionPicker (shared with the table page — §Table-page promotions)
  // owns the "Add promotion" popup itself: every active promotion,
  // one-tap Apply for eligible ones, inline reason-gated override for
  // ineligible ones. Custom (non-promotion) discount amounts stay their
  // own small collapsible section here since they aren't a promotion
  // pick at all.
  const [customOpen, setCustomOpen] = useState(false);
  const [discountType, setDiscountType] = useState<"PERCENTAGE" | "FIXED_AMOUNT">(
    "PERCENTAGE",
  );
  const [discountValue, setDiscountValue] = useState("");
  const [discountReason, setDiscountReason] = useState("");
  const [payments, setPayments] = useState<PaymentRow[]>([
    { key: "p1", methodId: "", amount: "", cashReceived: "" },
  ]);
  // Payment methods load async, so a row can start (or, for a new split
  // row added before they're in, briefly sit) at methodId: "" — resolved
  // to whichever one Back Office has first (§Payment methods — manage
  // your own; the same order the dropdown below lists them in), so the
  // default at checkout is whatever a café itself put first there —
  // PromptPay ahead of Cash by default, not a fixed preference for
  // whichever counts as cash. Never written back into state itself — the
  // cashier's own pick (via the select's onChange) is the only thing
  // that does that.
  const defaultMethodId = paymentMethods?.[0]?.id ?? "";
  const effectiveMethodId = (p: PaymentRow) => p.methodId || defaultMethodId;
  const [result, setResult] = useState<CheckoutResult | null>(null);
  // Whether the invoice print area is "armed" for the next window.print()
  // (see printAs below). Both "Print Invoice" and "Print QR for customer"
  // share this one area now (§Same bill format for both print triggers).
  // Starts at null, not true — this used to default straight to armed,
  // which meant the invoice area already carried print-area/print:block
  // the instant the page loaded, before the cashier ever clicked a print
  // button (§sometimes wrong thing printed) — any print triggered on this
  // page for any other reason (notably the Cashier shell's
  // OrderAlertBanner auto-printing an unrelated kitchen ticket) would
  // print the invoice right along with it. Routed through the shared
  // printOnce queue for the same reason — this page keeps that banner
  // mounted too, so without the shared queue an auto-print could still
  // land mid-print and swap which area actually goes to the printer.
  const [printMode, setPrintMode] = useState<"invoice" | null>(null);
  // Which amount the invoice's embedded PromptPay QR is for — the full
  // bill.total for the plain "Print Invoice" button, or one payment row's
  // own (possibly split) amount for "Print QR for customer", set right
  // before that print fires (see printInvoiceNow).
  const [invoiceQrAmount, setInvoiceQrAmount] = useState<number | null>(null);
  // Every printAs call's own cancel handle (see print-once.ts) — held onto
  // so recordPayment's onSuccess below can release them the instant
  // payment is confirmed. This page's invoice/QR print areas are about to
  // be unmounted right then (the return swaps to <ReceiptView>), so if
  // one of those prints is still sitting in the shared queue — printed,
  // but its own dialog left open on screen while the cashier collected
  // payment — there's nothing left worth waiting on, and leaving it
  // queued would just delay the receipt's own auto-print behind it
  // (§confirm payment, nothing prints).
  const pendingPrintCancels = useRef<(() => void)[]>([]);
  const [printBridgeError, setPrintBridgeError] = useState<string | null>(null);

  const applyDiscount = trpc.checkout.applyManualDiscount.useMutation({
    onSuccess: async () => {
      setDiscountValue("");
      setDiscountReason("");
      await Promise.all([
        utils.checkout.getPreview.invalidate({ sessionId }),
        utils.checkout.listEligiblePromotions.invalidate({ sessionId }),
      ]);
    },
  });
  const removeDiscount = trpc.checkout.removeDiscount.useMutation({
    onSuccess: () =>
      Promise.all([
        utils.checkout.getPreview.invalidate({ sessionId }),
        utils.checkout.listEligiblePromotions.invalidate({ sessionId }),
        // PromotionPicker below reads its own listAppliedDiscounts query to
        // decide what's already on the bill — without invalidating it too,
        // a promotion removed here still looked "applied" to the picker and
        // never came back as choosable.
        utils.checkout.listAppliedDiscounts.invalidate({ sessionId }),
      ]),
  });
  const recordPayment = trpc.checkout.recordPayment.useMutation({
    onSuccess: async (data) => {
      // Release any invoice/QR print job still sitting in the shared
      // queue (see pendingPrintCancels above) before switching to the
      // receipt — its print area is about to disappear from the page
      // entirely, so there's nothing left for the queue to wait on.
      pendingPrintCancels.current.forEach((cancel) => cancel());
      pendingPrintCancels.current = [];
      setResult(data);
      // Pop the till the instant a cash payment actually goes through —
      // not on every checkout, only when at least one of the payment
      // rows just submitted was a cash-like method (§automatic cash
      // drawer open). No-ops silently if no print bridge is configured,
      // same as the rest of the network-printer features. No error
      // surfaced on failure either — this page is about to be replaced
      // by <ReceiptView> below, so there'd be nowhere left to show one,
      // and a drawer that didn't pop is a minor hardware hiccup (staff
      // can just open it by hand), not a payment/data problem worth
      // interrupting the checkout flow over.
      if (payments.some((p) => methodsById.get(effectiveMethodId(p))?.countsAsCash)) {
        openCashDrawer(checkoutSettings);
      }
      await Promise.all([
        utils.sessions.listTables.invalidate(),
        utils.sessions.getTableDetail.invalidate({ tableId }),
      ]);
    },
  });
  const markAvailable = trpc.checkout.markTableAvailable.useMutation();
  const backToTable = trpc.sessions.backToTable.useMutation({
    onSuccess: () => {
      utils.sessions.listTables.invalidate();
      router.push(`/cashier/tables/${tableId}`);
    },
  });

  if (isLoading || !preview) {
    return <p className="text-sm text-foreground-muted">Loading bill…</p>;
  }
  // TS narrowing doesn't carry into a nested function body (printInvoiceNow
  // below closes over this), but a const's own inferred type does — so
  // this rebind, not `preview` directly, is what that uses.
  const previewData = preview;

  if (result) {
    return (
      <ReceiptView
        snapshot={result.snapshot}
        progression={result.expSummary}
        onDone={() => {
          markAvailable.mutate({ tableId });
          router.push("/cashier");
        }}
      />
    );
  }

  // PromptPay only auto-locks to the full total when it's the sole payment
  // row — nothing to split against, so there's no reason to make the
  // cashier type the number that's already on screen. The moment it's part
  // of a split, the lock comes off and it behaves like any other method
  // (typed, adjustable) since the cashier is the one who knows how the
  // split should actually divide.
  // Once every fee line has hit the daily cap, the bill is pinned flat for
  // the rest of the day just like FIXED/PACKAGE pricing — show "All day"
  // instead of a per-player minutes breakdown that no longer means anything.
  const allLinesCapped =
    preview.tableFeeLines.length > 0 &&
    preview.tableFeeLines.every((l) => l.cappedAtDailyCap);
  const isHourly = preview.pricingModel === "HOURLY";
  const showAllDay = !isHourly || allLinesCapped;

  // Also doubles as "Print QR for customer" (§Same bill format for both
  // print triggers) — passing a specific payment row's amount instead of
  // the full bill.total is the only difference, so both buttons print the
  // exact same itemized-bill-plus-QR slip rather than two different
  // formats (one itemized, one a bare QR).
  function printInvoiceNow(qrAmountOverride?: number) {
    const qrAmount = qrAmountOverride ?? previewData.bill.total;
    setInvoiceQrAmount(qrAmount);
    pendingPrintCancels.current.push(
      printInvoice(
        {
          table: previewData.table,
          isHourly,
          showAllDay,
          tableFeeLines: previewData.tableFeeLines,
          itemsByCategory: previewData.itemsByCategory,
          appliedDiscounts: previewData.appliedDiscounts,
          bill: previewData.bill,
          promptPay: checkoutSettings?.promptpayId
            ? {
                qrValue: buildPromptPayPayload(checkoutSettings.promptpayId, qrAmount),
                qrAmount,
              }
            : null,
        },
        { cafeName },
        checkoutSettings,
        () => setPrintMode("invoice"),
        () => {},
        setPrintBridgeError,
      ),
    );
  }

  const isSplitPayment = payments.length > 1;
  // A single payment — cash, PromptPay, card, or other — always covers
  // the whole bill, whatever the method, so it locks to the remaining
  // balance instead of asking the cashier to type an amount that can
  // only ever be right one way. The moment it's part of a split, the
  // lock comes off since each row then covers however much of the bill
  // the cashier decides it should (see the input fallback below).
  const effectiveAmounts: number[] = [];
  {
    let runningTotal = 0;
    for (const p of payments) {
      const amount = !isSplitPayment
        ? Math.max(0, Math.round((preview.bill.total - runningTotal) * 100) / 100)
        : Number(p.amount) || 0;
      effectiveAmounts.push(amount);
      runningTotal += amount;
    }
  }
  const paidTotal = effectiveAmounts.reduce((s, a) => s + a, 0);
  const remaining = preview.bill.total - paidTotal;

  // Cash received must actually be entered — and cover the row's own
  // amount — before Confirm Payment is allowed, so a cashier can't
  // finish a cash sale without ever recording what the customer handed
  // over (and the change owed). Only rows that'll actually be submitted
  // (effectiveAmount > 0) count, same filter recordPayment's own mutate
  // call below applies.
  const cashRowIssues = payments
    .map((p, i) => ({ ...p, effectiveAmount: effectiveAmounts[i] }))
    .filter((p) => methodsById.get(effectiveMethodId(p))?.countsAsCash && p.effectiveAmount > 0);
  const cashReceivedMissing = cashRowIssues.some((p) => !(Number(p.cashReceived) > 0));
  const cashReceivedShort = cashRowIssues.some(
    (p) => Number(p.cashReceived) > 0 && Number(p.cashReceived) < p.effectiveAmount,
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button onClick={() => router.back()} className="text-sm text-teal-600">
          ← Back to table
        </button>
        <Button
          size="md"
          variant="outline"
          disabled={backToTable.isPending}
          onClick={() => backToTable.mutate({ sessionId })}
        >
          {backToTable.isPending ? "Reopening…" : "Order more / Back to Table"}
        </Button>
      </div>
      <h1 className="text-2xl font-semibold text-foreground">
        Checkout — {preview.table.code}
      </h1>

      {printBridgeError && (
        <p className="text-sm text-status-danger">Print failed: {printBridgeError}</p>
      )}

      <Card className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-sm font-medium text-foreground-muted">Bill</p>
          <Button size="md" variant="outline" onClick={() => printInvoiceNow()}>
            Print Invoice
          </Button>
        </div>
        <div className="space-y-1">
          <div className="flex justify-between text-sm">
            <span>{showAllDay ? "All day" : "Playtime"}</span>
            <span>฿{preview.bill.subtotalTableFee.toFixed(2)}</span>
          </div>
          {preview.tableFeeLines.length > 1 && (
            <p className="pl-3 text-xs text-foreground-muted">
              {pricingTypeCounts(preview.tableFeeLines)}
            </p>
          )}
          {isHourly &&
            preview.tableFeeLines.length > 1 &&
            preview.tableFeeLines.map((line, i) => (
              <div key={line.playerId} className="flex justify-between pl-3 text-xs text-foreground-muted">
                <span>
                  Player {i + 1}
                  {line.pricingTypeName ? ` (${line.pricingTypeName})` : ""} ·{" "}
                  {line.cappedAtDailyCap ? "All day" : formatMinutesShort(line.billableMinutes)}
                </span>
                <span>฿{line.fee.toFixed(2)}</span>
              </div>
            ))}
        </div>
        <ItemsByCategoryLines groups={preview.itemsByCategory} />
        {/* A redeemed free item is a separate gift, unlinked from the
            order above (§Free item redemptions) — not a discount, so no ฿
            figure, just what got redeemed and a way to undo it. It never
            touches the total either. */}
        {preview.appliedDiscounts
          .filter((d) => d.isFreeItem)
          .map((d) => (
            <div key={d.id} className="flex justify-between text-xs text-teal-600">
              <span>🎁 {d.label}</span>
              <button
                onClick={() => removeDiscount.mutate({ discountId: d.id })}
                className="underline"
              >
                remove
              </button>
            </div>
          ))}
        {/* EXP_BONUS (§Award EXP as promotion) is bonus EXP, not a ฿
            discount — its label already reads "Name (+50 EXP)" (see
            checkout.ts's applyPromotion), so no ฿ figure here either,
            same reasoning as the free-item gift line above. */}
        {preview.appliedDiscounts
          .filter((d) => d.isExpBonus)
          .map((d) => (
            <div key={d.id} className="flex justify-between text-xs text-teal-600">
              <span>⭐ {d.label}</span>
              <button
                onClick={() => removeDiscount.mutate({ discountId: d.id })}
                className="underline"
              >
                remove
              </button>
            </div>
          ))}
        {preview.appliedDiscounts
          .filter((d) => !d.isFreeItem && !d.isExpBonus)
          .map((d) => (
            <div key={d.id} className="flex justify-between text-sm text-status-danger">
              <span>{d.label}</span>
              <div className="flex items-center gap-2">
                <span>-฿{d.amount.toFixed(2)}</span>
                {/* The rank discount (§Rank discount) isn't a real
                    AppliedDiscount row — it's computed automatically from
                    the member's current rank, so there's nothing here to
                    remove. */}
                {!d.isRankDiscount && (
                  <button
                    onClick={() => removeDiscount.mutate({ discountId: d.id })}
                    className="text-xs underline"
                  >
                    remove
                  </button>
                )}
              </div>
            </div>
          ))}
        {preview.bill.serviceChargeAmount > 0 && (
          <div className="flex justify-between text-sm">
            <span>Service charge</span>
            <span>฿{preview.bill.serviceChargeAmount.toFixed(2)}</span>
          </div>
        )}
        {preview.bill.taxAmount > 0 && (
          <div className="flex justify-between text-sm">
            <span>Tax</span>
            <span>฿{preview.bill.taxAmount.toFixed(2)}</span>
          </div>
        )}
        <div className="flex justify-between border-t border-border pt-2 text-lg font-semibold">
          <span>Total</span>
          <span>฿{preview.bill.total.toFixed(2)}</span>
        </div>
      </Card>

      {/* Printed invoice — hidden on screen, shown only by @media print
          (see globals.css #invoice-print-area). A guest reviewing/paying
          the bill gets a compact itemized slip, separate from the themed
          on-screen card above so print styling doesn't fight the app UI. */}
      <div
        id="invoice-print-area"
        style={
          {
            "--receipt-print-width": `${checkoutSettings?.printerWidthMm ?? 80}mm`,
          } as CSSProperties
        }
        className={printMode === "invoice" ? "print-area hidden print:block" : "hidden"}
      >
        <div className="mx-auto max-w-xs space-y-2 p-4 font-mono text-sm">
          <div className="text-center">
            <p className="font-semibold">{cafeName}</p>
            <p className="text-xs">Invoice — Table {preview.table.code}</p>
            <p className="text-xs">{new Date().toLocaleString()}</p>
          </div>
          <div className="border-t border-dashed border-border pt-2 space-y-1">
            <div className="flex justify-between">
              <span>{showAllDay ? "All day" : "Playtime"}</span>
              <span>฿{preview.bill.subtotalTableFee.toFixed(2)}</span>
            </div>
            {preview.tableFeeLines.length > 1 && (
              <p className="pl-2 text-xs">{pricingTypeCounts(preview.tableFeeLines)}</p>
            )}
            {isHourly &&
              preview.tableFeeLines.length > 1 &&
              preview.tableFeeLines.map((line, i) => (
                <div key={line.playerId} className="flex justify-between pl-2 text-xs">
                  <span>
                    P{i + 1}
                    {line.pricingTypeName ? ` (${line.pricingTypeName})` : ""}{" "}
                    {line.cappedAtDailyCap ? "All day" : formatMinutesShort(line.billableMinutes)}
                  </span>
                  <span>฿{line.fee.toFixed(2)}</span>
                </div>
              ))}
            <ItemsByCategoryLines groups={preview.itemsByCategory} compact />
            {/* A redeemed free item is a separate gift (§Free item
                redemptions), and an EXP_BONUS grants EXP not money
                (§Award EXP as promotion) — neither gets a ฿ figure. */}
            {preview.appliedDiscounts
              .filter((d) => d.isFreeItem)
              .map((d) => (
                <div key={d.id} className="flex justify-between">
                  <span>🎁 {d.label}</span>
                </div>
              ))}
            {preview.appliedDiscounts
              .filter((d) => d.isExpBonus)
              .map((d) => (
                <div key={d.id} className="flex justify-between">
                  <span>⭐ {d.label}</span>
                </div>
              ))}
            {preview.appliedDiscounts
              .filter((d) => !d.isFreeItem && !d.isExpBonus)
              .map((d) => (
                <div key={d.id} className="flex justify-between">
                  <span>{d.label}</span>
                  <span>-฿{d.amount.toFixed(2)}</span>
                </div>
              ))}
            {preview.bill.serviceChargeAmount > 0 && (
              <div className="flex justify-between">
                <span>Service charge</span>
                <span>฿{preview.bill.serviceChargeAmount.toFixed(2)}</span>
              </div>
            )}
            {preview.bill.taxAmount > 0 && (
              <div className="flex justify-between">
                <span>Tax</span>
                <span>฿{preview.bill.taxAmount.toFixed(2)}</span>
              </div>
            )}
          </div>
          <div className="border-t border-dashed border-border pt-2 flex justify-between font-semibold">
            <span>Total</span>
            <span>฿{preview.bill.total.toFixed(2)}</span>
          </div>
          {/* Same PromptPay QR whichever button triggered this print —
              "Print Invoice" for the full bill, "Print QR for customer"
              for one payment row's own amount (§Same bill format for both
              print triggers) — one slip to both review and pay from,
              printed or not. */}
          {checkoutSettings?.promptpayId && (
            <div className="flex flex-col items-center gap-1 border-t border-dashed border-border pt-2">
              <QrCodeImage
                value={buildPromptPayPayload(
                  checkoutSettings.promptpayId,
                  invoiceQrAmount ?? preview.bill.total,
                )}
                size={160}
              />
              <p className="text-center text-xs font-semibold">
                Scan to pay ฿{(invoiceQrAmount ?? preview.bill.total).toFixed(2)}
              </p>
              <p className="text-center text-xs">PromptPay — show staff once paid</p>
            </div>
          )}
          <p className="pt-2 text-center text-xs">This is not a receipt — pay at the counter.</p>
        </div>
      </div>

      <Card className="space-y-2">
        <p className="text-sm font-medium text-foreground-muted">Member</p>
        <MemberLinkPanel
          sessionId={sessionId}
          member={
            preview.memberPreview
              ? { id: preview.memberPreview.id, adventurerName: preview.memberPreview.adventurerName }
              : null
          }
          sharedMembers={preview.sharedMemberPreviews.map((m) => ({
            id: m.id,
            adventurerName: m.adventurerName,
          }))}
          onChanged={() =>
            Promise.all([
              utils.checkout.getPreview.invalidate({ sessionId }),
              utils.checkout.listEligiblePromotions.invalidate({ sessionId }),
              utils.sessions.listTables.invalidate(),
            ])
          }
        />
      </Card>

      {preview.memberPreview && (
        <Card className="space-y-2 text-sm">
          <div>
            <p className="font-medium text-foreground">
              {preview.memberPreview.adventurerName} will earn{" "}
              <span className="text-teal-600">+{preview.memberPreview.projectedExp} EXP</span>
            </p>
            {preview.memberPreview.levelAfter > preview.memberPreview.levelBefore && (
              <p className="text-foreground-muted">
                Level {preview.memberPreview.levelBefore} → {preview.memberPreview.levelAfter}
                {preview.memberPreview.rankAfter !== preview.memberPreview.rankBefore &&
                  ` · Rank up to ${preview.memberPreview.rankAfter}!`}
              </p>
            )}
          </div>
          {preview.sharedMemberPreviews.map((m) => (
            <div key={m.id} className="border-t border-border pt-2">
              <p className="font-medium text-foreground">
                {m.adventurerName} will earn{" "}
                <span className="text-teal-600">+{m.projectedExp} EXP</span>
              </p>
              {m.levelAfter > m.levelBefore && (
                <p className="text-foreground-muted">
                  Level {m.levelBefore} → {m.levelAfter}
                  {m.rankAfter !== m.rankBefore && ` · Rank up to ${m.rankAfter}!`}
                </p>
              )}
            </div>
          ))}
        </Card>
      )}

      {/* Deposits aren't auto-credited (§Reservation deposit reminder) —
          this just makes it hard to forget one's sitting there, and
          prefills the custom-discount box so applying it is still a
          deliberate click, not something that could silently double-up. */}
      {preview.depositReminder && (
        <Card className="flex flex-wrap items-center justify-between gap-2 border-status-warning/40 bg-status-warning/10">
          <p className="text-sm text-foreground">
            This table has a <strong>฿{preview.depositReminder.amount.toFixed(2)}</strong> reservation
            deposit already collected — remember to deduct it from the bill.
          </p>
          <Button
            size="md"
            variant="outline"
            onClick={() => {
              setDiscountType("FIXED_AMOUNT");
              setDiscountValue(String(preview.depositReminder!.amount));
              setDiscountReason("Reservation deposit already collected");
              setCustomOpen(true);
            }}
          >
            Deduct now
          </Button>
        </Card>
      )}

      <Card className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground-muted">Discounts</p>
        <div className="flex gap-2">
          <PromotionPicker
            sessionId={sessionId}
            onApplied={() => utils.checkout.getPreview.invalidate({ sessionId })}
          />
          <Button size="md" variant="outline" onClick={() => setCustomOpen((v) => !v)}>
            + Custom discount
          </Button>
        </div>
      </Card>

      {customOpen && (
        <Card className="space-y-2">
          <p className="text-sm font-medium text-foreground-muted">Custom discount</p>
          <div className="flex flex-wrap items-end gap-2">
            <select
              value={discountType}
              onChange={(e) => setDiscountType(e.target.value as typeof discountType)}
              className="h-10 rounded-lg border border-border bg-background px-2 text-sm"
            >
              <option value="PERCENTAGE">%</option>
              <option value="FIXED_AMOUNT">฿ fixed</option>
            </select>
            <input
              type="number"
              value={discountValue}
              onChange={(e) => setDiscountValue(e.target.value)}
              placeholder="Value"
              className="h-10 w-24 rounded-lg border border-border bg-background px-2 text-sm"
            />
            <input
              value={discountReason}
              onChange={(e) => setDiscountReason(e.target.value)}
              placeholder="Reason"
              className="h-10 flex-1 min-w-32 rounded-lg border border-border bg-background px-2 text-sm"
            />
            <Button
              size="md"
              variant="outline"
              disabled={!discountValue || !discountReason || applyDiscount.isPending}
              onClick={() =>
                applyDiscount.mutate({
                  sessionId,
                  type: discountType,
                  value: Number(discountValue),
                  reason: discountReason,
                })
              }
            >
              Apply
            </Button>
          </div>
          {applyDiscount.error && (
            <p className="text-sm text-status-danger">{applyDiscount.error.message}</p>
          )}
        </Card>
      )}

      <Card className="space-y-3">
        <p className="text-sm font-medium text-foreground-muted">Payment</p>
        {payments.map((p, i) => {
          const isCash = methodsById.get(effectiveMethodId(p))?.countsAsCash ?? false;
          const isLocked = !isSplitPayment;
          const received = Number(p.cashReceived) || 0;
          const change = received - effectiveAmounts[i];
          return (
          <div key={p.key} className="space-y-1">
          <div className="flex items-center gap-2">
            <select
              value={effectiveMethodId(p)}
              onChange={(e) =>
                setPayments((rows) =>
                  rows.map((r) =>
                    r.key === p.key ? { ...r, methodId: e.target.value } : r,
                  ),
                )
              }
              className="h-11 rounded-lg border border-border bg-background px-2 text-sm"
            >
              {(paymentMethods ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            {isLocked ? (
              <div className="flex h-11 flex-1 items-center rounded-lg border border-border bg-background px-2 text-sm text-foreground-muted">
                ฿{effectiveAmounts[i].toFixed(2)} — locked to remaining balance
              </div>
            ) : (
              <input
                type="number"
                value={p.amount}
                onChange={(e) =>
                  setPayments((rows) =>
                    rows.map((r) =>
                      r.key === p.key ? { ...r, amount: e.target.value } : r,
                    ),
                  )
                }
                placeholder={`Amount (e.g. ${remaining.toFixed(2)} left)`}
                className="h-11 flex-1 rounded-lg border border-border bg-background px-2 text-sm"
              />
            )}
            {payments.length > 1 && (
              <button
                onClick={() =>
                  setPayments((rows) => rows.filter((r) => r.key !== p.key))
                }
                className="text-sm text-status-danger"
              >
                ✕
              </button>
            )}
            {i === payments.length - 1 && (
              <button
                onClick={() =>
                  setPayments((rows) => [
                    ...rows,
                    {
                      key: `p${rows.length + 1}-${Date.now()}`,
                      methodId: defaultMethodId,
                      amount: "",
                      cashReceived: "",
                    },
                  ])
                }
                className="text-sm text-teal-600"
              >
                + Split
              </button>
            )}
          </div>
          {isCash && (
            <div className="flex items-center gap-2 pl-1">
              <label className="text-xs text-foreground-muted">Cash received</label>
              <input
                type="number"
                value={p.cashReceived}
                onChange={(e) =>
                  setPayments((rows) =>
                    rows.map((r) =>
                      r.key === p.key ? { ...r, cashReceived: e.target.value } : r,
                    ),
                  )
                }
                placeholder={`e.g. ${Math.ceil(effectiveAmounts[i] / 100) * 100}`}
                className="h-9 w-28 rounded-lg border border-border bg-background px-2 text-sm"
              />
              {p.cashReceived && (
                <span
                  className={
                    change >= 0 ? "text-xs font-medium text-status-success" : "text-xs text-status-warning"
                  }
                >
                  {change >= 0
                    ? `Change: ฿${change.toFixed(2)}`
                    : `Short by ฿${Math.abs(change).toFixed(2)}`}
                </span>
              )}
            </div>
          )}
          </div>
          );
        })}
        {(() => {
          const promptPayIndex = payments.findIndex(
            (p) => methodsById.get(effectiveMethodId(p))?.showQrCode,
          );
          if (promptPayIndex === -1) return null;
          const qrAmount = effectiveAmounts[promptPayIndex];
          if (!checkoutSettings?.promptpayId) {
            return (
              <p className="text-sm text-status-warning">
                No PromptPay ID set — add one in Settings → Checkout to show a scan-to-pay QR here.
              </p>
            );
          }
          if (qrAmount <= 0) return null;
          const qrValue = buildPromptPayPayload(checkoutSettings.promptpayId, qrAmount);
          return (
            <div className="flex flex-col items-center gap-3 rounded-xl bg-background p-4">
              <QrCodeImage value={qrValue} size={180} />
              <p className="text-sm text-foreground-muted">
                Scan to pay ฿{qrAmount.toFixed(2)} — confirm once the transfer lands in your banking app.
              </p>
              {/* Same itemized-bill-plus-QR slip as "Print Invoice" above
                  (§Same bill format for both print triggers), just for this
                  row's own amount instead of the full bill.total — reuses
                  the same invoice print area, not a separate bare-QR slip. */}
              <Button variant="outline" size="md" onClick={() => printInvoiceNow(qrAmount)}>
                Print QR for customer
              </Button>
            </div>
          );
        })()}
        <div className="flex justify-between text-sm text-foreground-muted">
          <span>Remaining</span>
          <span className={remaining !== 0 ? "text-status-warning" : "text-status-success"}>
            ฿{remaining.toFixed(2)}
          </span>
        </div>
        {cashReceivedMissing && (
          <p className="text-sm text-status-warning">
            Enter the cash received amount before confirming payment.
          </p>
        )}
        {!cashReceivedMissing && cashReceivedShort && (
          <p className="text-sm text-status-warning">
            Cash received doesn&apos;t cover the amount — check what was entered.
          </p>
        )}
        {recordPayment.error && (
          <p className="text-sm text-status-danger">{recordPayment.error.message}</p>
        )}
        <Button
          size="xl"
          className="w-full"
          disabled={
            Math.abs(remaining) > 0.5 ||
            recordPayment.isPending ||
            cashReceivedMissing ||
            cashReceivedShort ||
            // Payment methods still loading, or a row somehow ended up
            // without one selected — nothing to actually submit yet.
            payments.some((p, i) => effectiveAmounts[i] > 0 && !effectiveMethodId(p))
          }
          onClick={() =>
            recordPayment.mutate({
              sessionId,
              payments: payments
                .map((p, i) => ({
                  methodId: effectiveMethodId(p),
                  amount: effectiveAmounts[i],
                  // Only meaningful for a cash-like method, and only when
                  // the cashier actually typed one — the receipt shows
                  // what was tendered and the change given when present.
                  cashReceived:
                    methodsById.get(effectiveMethodId(p))?.countsAsCash && Number(p.cashReceived) > 0
                      ? Number(p.cashReceived)
                      : undefined,
                }))
                .filter((p) => p.amount > 0),
            })
          }
        >
          {recordPayment.isPending ? "Processing…" : "Confirm Payment"}
        </Button>
      </Card>
    </div>
  );
}
