"use client";

import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc/client";
import { printReceipt } from "@/lib/thermal-print";
/** Whole hours only, for the receipt's playtime display — more than 15
 * minutes past the hour mark rounds up to the next hour, matching how
 * staff think about it ("just over 2 hours, call it 3") rather than
 * showing the exact minutes. */
function formatPlaytimeHours(totalMinutes: number): string {
  const whole = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(whole / 60) + (whole % 60 > 15 ? 1 : 0);
  return `${h}h`;
}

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

interface ReceiptSnapshot {
  receiptNumber: string;
  table: { code: string; name: string };
  players: number;
  // Older receipts (printed before this field existed) won't have these —
  // always optional-chain/fallback rather than assuming they're present.
  // pricingTypeName is absent on receipts printed before per-player
  // pricing overrides existed (§Mixed pricing per table) — falls back to
  // not showing a type label for those, same as any other pre-existing
  // snapshot field.
  tableFeeLines?: {
    playerId: string;
    billableMinutes: number;
    fee: number;
    cappedAtDailyCap?: boolean;
    pricingTypeName?: string | null;
  }[];
  // Older receipts (printed before this field existed) default to HOURLY so
  // they keep rendering their per-player minutes breakdown as before.
  pricingModel?: string;
  foodDrinkItems?: { id: string; nameEn: string; quantity: number; lineTotal: number }[];
  foodDrinkSubtotal: number;
  // Receipts printed before this field existed only have the flat
  // foodDrinkItems list above, lumped under one "Food/drink" heading —
  // fall back to that rendering when itemsByCategory is missing so old
  // receipts still render (§45: never re-derive a stored snapshot).
  itemsByCategory?: {
    categoryId: string;
    categoryName: string;
    subtotal: number;
    items: { id: string; nameEn: string; quantity: number; lineTotal: number }[];
  }[];
  // isFreeItem/isExpBonus are absent on receipts printed before those
  // fields existed — falls back to falsy, same as any other pre-existing
  // snapshot field.
  discounts: { label: string; amount: number; isFreeItem?: boolean; isExpBonus?: boolean }[];
  bill: {
    subtotalTableFee: number;
    subtotalFoodDrink: number;
    discountTotal: number;
    serviceChargeAmount: number;
    taxAmount: number;
    total: number;
  };
  // cashReceived/change are absent on receipts printed before this field
  // existed, and on any non-cash payment — omit those lines when missing.
  payments: { method: string; amount: number; cashReceived?: number; change?: number }[];
  // memberCode/classNameEn/classIcon are absent on receipts printed before
  // this field existed — fall back to omitting that line, same as any
  // other pre-existing snapshot field.
  member: {
    adventurerName: string;
    memberCode?: string;
    classNameEn?: string | null;
    classIcon?: string | null;
  } | null;
  expAwarded: number;
  // Also absent on older receipts — the "Quest Complete" banner's total
  // EXP/level/rank line just doesn't render for those.
  lifetimeExpAfter?: number | null;
  levelAfter?: number | null;
  rankNameAfter?: string | null;
  rankIconAfter?: string | null;
  // Other members who shared in this bill's EXP (§shared EXP for many
  // members at a table) — absent on receipts printed before this
  // existed, same fallback as every other field here.
  sharedExpSummaries?: { adventurerName: string; expAwarded: number }[];
  unlockedAchievements?: { nameEn: string }[];
  staff: string;
  closedAt: string;
}

/**
 * The receipt's own content — factored out so it can be rendered twice
 * (see ReceiptView below): once as the always-visible on-screen
 * confirmation, once as a separate hidden print-only copy. Pure display,
 * no state/hooks of its own.
 */
function ReceiptBody({
  snapshot,
  cafeName,
  logoUrl,
  receiptFooter,
  isHourly,
  showAllDay,
}: {
  snapshot: ReceiptSnapshot;
  cafeName: string;
  logoUrl: string | null | undefined;
  receiptFooter: string;
  isHourly: boolean;
  showAllDay: boolean;
}) {
  // The table's overall playtime, shown next to the summary line itself
  // (not just in the per-player breakdown below, which only appears for
  // more than one player) — the common case of a single player used to
  // show a ฿ figure with no duration at all.
  const playtimeMinutes =
    snapshot.tableFeeLines && snapshot.tableFeeLines.length > 0
      ? Math.max(...snapshot.tableFeeLines.map((l) => l.billableMinutes))
      : null;
  // Which pricing type actually billed this (Regular, Student, D&D
  // Trial, ...) — only shown when every player agrees on one; mixed
  // pricing per table already gets disambiguated in the per-player
  // breakdown below instead.
  const pricingNames = new Set(
    (snapshot.tableFeeLines ?? []).map((l) => l.pricingTypeName).filter((n): n is string => !!n),
  );
  const pricingName = pricingNames.size === 1 ? [...pricingNames][0] : null;
  const playtimeBase = showAllDay ? "All day" : "Playtime";
  const playtimeWithName = pricingName ? `${playtimeBase} (${pricingName})` : playtimeBase;
  const playtimeLabel =
    !showAllDay && playtimeMinutes != null
      ? `${playtimeWithName} ${formatPlaytimeHours(playtimeMinutes)}`
      : playtimeWithName;
  // "Regular 1 · Student 1" next to the player count — only worth
  // showing once there's more than one player, same guard as the
  // per-player fee breakdown below.
  const pricingCountsLabel =
    snapshot.tableFeeLines && snapshot.tableFeeLines.length > 1
      ? pricingTypeCounts(snapshot.tableFeeLines)
      : null;

  return (
    <>
      <div className="text-center">
        {logoUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logoUrl} alt="" className="mx-auto mb-0 h-28 w-28 object-contain" />
        )}
        <p className="font-semibold">{cafeName}</p>
        <p className="text-xs text-foreground-muted">
          Receipt #{snapshot.receiptNumber}
        </p>
        <p className="text-xs text-foreground-muted">
          {new Date(snapshot.closedAt).toLocaleString()}
        </p>
      </div>
      <div className="border-t border-dashed border-border pt-2">
        <p>
          Table {snapshot.table.code} · {snapshot.players} player(s)
        </p>
        {pricingCountsLabel && (
          <p className="text-xs text-foreground-muted">{pricingCountsLabel}</p>
        )}
        <p className="text-xs text-foreground-muted">Staff: {snapshot.staff}</p>
        {snapshot.member && (
          <>
            <p>Member: {snapshot.member.adventurerName}</p>
            {snapshot.member.classNameEn && (
              <p className="text-xs text-foreground-muted">
                Class: {snapshot.member.classIcon ?? ""} {snapshot.member.classNameEn}
              </p>
            )}
            <p className="font-semibold text-foreground">+{snapshot.expAwarded} EXP</p>
            {snapshot.lifetimeExpAfter != null && snapshot.levelAfter != null && (
              <p className="text-xs text-foreground-muted">
                Total {snapshot.lifetimeExpAfter} EXP · Level {snapshot.levelAfter}
                {snapshot.rankNameAfter &&
                  ` · ${snapshot.rankIconAfter ?? "🎖️"} ${snapshot.rankNameAfter}`}
              </p>
            )}
            {snapshot.sharedExpSummaries?.map((m) => (
              <p key={m.adventurerName} className="text-xs text-foreground-muted">
                Shared with {m.adventurerName}: +{m.expAwarded} EXP
              </p>
            ))}
          </>
        )}
      </div>
      <div className="border-t border-dashed border-border pt-2 space-y-1">
        <div className="flex justify-between">
          <span>{playtimeLabel}</span>
          <span>฿{snapshot.bill.subtotalTableFee.toFixed(2)}</span>
        </div>
        {isHourly &&
          snapshot.tableFeeLines && snapshot.tableFeeLines.length > 1 &&
          snapshot.tableFeeLines.map((line, i) => (
            <div key={line.playerId} className="flex justify-between pl-2 text-[11px] text-foreground-muted">
              <span>
                P{i + 1}
                {line.pricingTypeName ? ` (${line.pricingTypeName})` : ""}{" "}
                {line.cappedAtDailyCap ? "All day" : formatPlaytimeHours(line.billableMinutes)}
              </span>
              <span>฿{line.fee.toFixed(2)}</span>
            </div>
          ))}
        {snapshot.itemsByCategory ? (
          snapshot.itemsByCategory.map((group) => (
            <div key={group.categoryId} className="space-y-1">
              <div className="flex justify-between">
                <span>{group.categoryName}</span>
                <span>฿{group.subtotal.toFixed(2)}</span>
              </div>
              {group.items.map((item) => (
                <div key={item.id} className="flex justify-between pl-2 text-[11px] text-foreground-muted">
                  <span>
                    {item.quantity}× {item.nameEn}
                  </span>
                  <span>฿{item.lineTotal.toFixed(2)}</span>
                </div>
              ))}
            </div>
          ))
        ) : (
          <>
            <div className="flex justify-between">
              <span>Food/drink</span>
              <span>฿{snapshot.bill.subtotalFoodDrink.toFixed(2)}</span>
            </div>
            {snapshot.foodDrinkItems?.map((item) => (
              <div key={item.id} className="flex justify-between pl-2 text-[11px] text-foreground-muted">
                <span>
                  {item.quantity}× {item.nameEn}
                </span>
                <span>฿{item.lineTotal.toFixed(2)}</span>
              </div>
            ))}
          </>
        )}
        <div className="flex justify-between border-t border-dashed border-border pt-1 font-semibold">
          <span>Subtotal</span>
          <span>฿{(snapshot.bill.subtotalTableFee + snapshot.bill.subtotalFoodDrink).toFixed(2)}</span>
        </div>
        {/* A redeemed free item is a separate gift (§Free item
            redemptions), and an EXP_BONUS grants EXP not money (§Award
            EXP as promotion) — neither is a discount, no ฿ figure for
            either, just what the guest received. */}
        {snapshot.discounts
          .filter((d) => d.isFreeItem)
          .map((d, i) => (
            <div key={i} className="flex justify-between">
              <span>🎁 {d.label}</span>
            </div>
          ))}
        {snapshot.discounts
          .filter((d) => d.isExpBonus)
          .map((d, i) => (
            <div key={i} className="flex justify-between">
              <span>⭐ {d.label}</span>
            </div>
          ))}
        {snapshot.discounts
          .filter((d) => !d.isFreeItem && !d.isExpBonus)
          .map((d, i) => (
            <div key={i} className="flex justify-between text-status-danger">
              <span>{d.label}</span>
              <span>-฿{d.amount.toFixed(2)}</span>
            </div>
          ))}
        {snapshot.bill.serviceChargeAmount > 0 && (
          <div className="flex justify-between">
            <span>Service charge</span>
            <span>฿{snapshot.bill.serviceChargeAmount.toFixed(2)}</span>
          </div>
        )}
        {snapshot.bill.taxAmount > 0 && (
          <div className="flex justify-between">
            <span>Tax</span>
            <span>฿{snapshot.bill.taxAmount.toFixed(2)}</span>
          </div>
        )}
      </div>
      <div className="border-t border-dashed border-border pt-2 flex justify-between font-semibold">
        <span>Total</span>
        <span>฿{snapshot.bill.total.toFixed(2)}</span>
      </div>
      <div className="border-t border-dashed border-border pt-2 space-y-1">
        {snapshot.payments.map((p, i) => (
          <div key={i}>
            <div className="flex justify-between">
              <span>{p.method}</span>
              <span>฿{p.amount.toFixed(2)}</span>
            </div>
            {p.cashReceived != null && (
              <div className="flex justify-between pl-2 text-[11px] text-foreground-muted">
                <span>Received</span>
                <span>฿{p.cashReceived.toFixed(2)}</span>
              </div>
            )}
            {p.change != null && p.change > 0 && (
              <div className="flex justify-between pl-2 text-[11px] text-foreground-muted">
                <span>Change</span>
                <span>฿{p.change.toFixed(2)}</span>
              </div>
            )}
          </div>
        ))}
      </div>
      {snapshot.member && (
        <div className="border-t border-dashed border-border pt-2 text-center text-xs">
          <p>EXP earned: +{snapshot.expAwarded}</p>
          {snapshot.sharedExpSummaries?.map((m) => (
            <p key={m.adventurerName}>
              Shared with {m.adventurerName}: +{m.expAwarded}
            </p>
          ))}
        </div>
      )}
      {/* Was only shown on the on-screen "Quest Complete" banner further
          up — that banner isn't part of ReceiptBody, so it never made it
          onto the actual printed/self-service copy of the receipt
          (§show achievement unlock in the receipt also). This is the
          compact, receipt-styled version of the same list. */}
      {snapshot.unlockedAchievements && snapshot.unlockedAchievements.length > 0 && (
        <div className="border-t border-dashed border-border pt-2 text-center text-xs">
          <p className="font-semibold">🏆 Achievement Unlocked</p>
          {snapshot.unlockedAchievements.map((a, i) => (
            <p key={i}>{a.nameEn}</p>
          ))}
        </div>
      )}
      <p className="pt-2 text-center text-xs text-foreground-muted">{receiptFooter}</p>
    </>
  );
}

export function ReceiptView({
  snapshot,
  progression,
  onDone,
}: {
  snapshot: ReceiptSnapshot;
  progression: {
    levelBefore: number;
    levelAfter: number;
    rankBefore: string;
    rankAfter: string;
  } | null;
  onDone: () => void;
}) {
  const leveledUp = progression && progression.levelAfter > progression.levelBefore;
  const rankedUp = progression && progression.rankAfter !== progression.rankBefore;

  const { data: checkoutSettings } = trpc.settings.getCheckout.useQuery();
  const { data: cafeSettings } = trpc.settings.getCafe.useQuery();
  const { data: notificationSettings } = trpc.settings.getNotifications.useQuery();
  const printerWidthMm = checkoutSettings?.printerWidthMm ?? 80;
  // Back Office → Settings has real inputs for both of these (café name,
  // receipt footer) — the printed receipt used to ignore them entirely and
  // print a hardcoded "Wanderer's Rest" / "Thank you for visiting..." no
  // matter what was saved there (§Receipt settings wiring). Falls back to
  // the same schema defaults those settings already default to, so a
  // brand-new install prints exactly what it did before this.
  const cafeName = cafeSettings?.nameEn ?? "Wanderer's Rest";
  const receiptFooter = checkoutSettings?.receiptFooterEn ?? "Thank you for visiting Wanderer's Rest!";
  // Optional logo (Back Office → Settings → Café, §Receipt/light-
  // background logo) — shown above the name instead of replacing it, so
  // the café name still prints even if the image fails to load/print.
  // Receipt paper is white, so this prefers the dedicated
  // dark/black-on-transparent receiptLogoUrl over the light-background
  // logoUrl (which is meant for the dark customer-facing pages, and would
  // print as a filled block rather than clean line art here); falls back
  // to logoUrl only if a receipt-specific one was never uploaded.
  const logoUrl = cafeSettings?.receiptLogoUrl ?? cafeSettings?.logoUrl;

  // Once every fee line hit the daily cap, the bill was pinned flat for the
  // rest of the day just like FIXED/PACKAGE pricing — show "All day"
  // instead of a duration that no longer means anything (mirrors the live
  // checkout bill, §7).
  const isHourly = (snapshot.pricingModel ?? "HOURLY") === "HOURLY";
  const allCapped =
    !!snapshot.tableFeeLines &&
    snapshot.tableFeeLines.length > 0 &&
    snapshot.tableFeeLines.every((l) => l.cappedAtDailyCap);
  const showAllDay = !isHourly || allCapped;

  // Gates a dedicated print-only copy of the receipt (see ReceiptBody
  // above), separate from the always-visible on-screen confirmation card.
  // Used to just toggle a `print-area` class directly on the on-screen
  // card instead of using a separate copy — but that meant the one thing
  // making the card print-eligible was a state flip on an element that's
  // already mounted and visible, landed via flushSync right before
  // window.print(). That's the same trick every other print area in this
  // app relies on too, but every one of those is otherwise-hidden markup
  // being mounted for the first time — here it was a class toggle on an
  // already-rendered, already-on-screen node, and in practice that
  // one-tick window didn't always survive to when the browser actually
  // captured the page: the print dialog would open but come back blank
  // (§confirm PromptPay payment, nothing prints). A dedicated hidden
  // print-only copy, gated the exact same `hidden` → `print-area hidden
  // print:block` way as the kitchen ticket and QR slip, doesn't depend on
  // that timing at all — it's just plain content sitting there the whole
  // time, already off-screen, waiting to be revealed.
  const [printArmed, setPrintArmed] = useState(false);

  // Fires once per checkout, right when this view mounts (§auto print) —
  // same idea as the kitchen ticket's autoPrintKitchenTicket, opening the
  // print dialog automatically instead of making the cashier click "Print
  // Receipt" every time. The ref guards against firing again if
  // notificationSettings refetches in the background (e.g. on window
  // focus) after already printing once. Routed through the shared
  // printOnce queue (see print-once.ts) so it can't land mid-print
  // alongside some other print job triggered elsewhere on the page.
  const autoPrinted = useRef(false);
  // The most recent printOnce call's own cancel handle — released the
  // moment "Done" navigates away (see the button below), so a print job
  // still sitting in the queue (its dialog left open on screen a moment
  // too long) doesn't delay whatever prints next on a completely
  // different page (§confirm payment, nothing prints).
  const cancelPrintRef = useRef<(() => void) | null>(null);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  useEffect(() => {
    if (autoPrinted.current || !notificationSettings) return;
    if (notificationSettings.autoPrintReceipt) {
      autoPrinted.current = true;
      cancelPrintRef.current = printReceipt(
        { ...snapshot, isHourly, showAllDay },
        { cafeName, receiptFooter, logoUrl },
        checkoutSettings,
        () => setPrintArmed(true),
        () => setPrintArmed(false),
        setBridgeError,
      );
    }
  }, [notificationSettings, snapshot, isHourly, showAllDay, cafeName, receiptFooter, logoUrl, checkoutSettings]);

  const bodyProps = { snapshot, cafeName, logoUrl, receiptFooter, isHourly, showAllDay };
  const sizeClasses =
    printerWidthMm === 58
      ? "mx-auto max-w-[240px] space-y-2 rounded-2xl border border-border bg-surface px-4 pb-4 pt-2 font-mono text-xs"
      : "mx-auto max-w-xs space-y-2 rounded-2xl border border-border bg-surface px-5 pb-5 pt-3 font-mono text-sm";

  return (
    <div className="space-y-4">
      {snapshot.member && (
        <div className="rounded-2xl border border-teal-500 bg-teal-500/10 p-5 text-center">
          <p className="text-sm font-medium text-teal-700 dark:text-teal-300">
            Quest Complete!
          </p>
          <p className="mt-1 text-3xl font-bold text-foreground">
            +{snapshot.expAwarded} EXP
          </p>
          {snapshot.lifetimeExpAfter != null && snapshot.levelAfter != null && (
            <p className="mt-1 text-sm text-foreground-muted">
              Total {snapshot.lifetimeExpAfter} EXP · Level {snapshot.levelAfter}
              {snapshot.rankNameAfter &&
                ` · ${snapshot.rankIconAfter ?? "🎖️"} ${snapshot.rankNameAfter}`}
            </p>
          )}
          {leveledUp && progression && (
            <p className="mt-2 text-sm font-medium text-foreground">
              Level Up! LV {progression.levelBefore} → LV {progression.levelAfter}
            </p>
          )}
          {rankedUp && progression && (
            <p className="mt-1 text-sm font-medium text-foreground">
              Rank Up: {progression.rankAfter}!
            </p>
          )}
          {snapshot.sharedExpSummaries && snapshot.sharedExpSummaries.length > 0 && (
            <div className="mt-3 space-y-0.5 border-t border-teal-500/30 pt-3 text-sm text-foreground-muted">
              {snapshot.sharedExpSummaries.map((m) => (
                <p key={m.adventurerName}>
                  Shared with {m.adventurerName}: +{m.expAwarded} EXP
                </p>
              ))}
            </div>
          )}
          {snapshot.unlockedAchievements && snapshot.unlockedAchievements.length > 0 && (
            <div className="mt-3 space-y-1 border-t border-teal-500/30 pt-3">
              <p className="text-xs font-medium uppercase tracking-wide text-teal-700 dark:text-teal-300">
                Achievement Unlocked
              </p>
              {snapshot.unlockedAchievements.map((a, i) => (
                <p key={i} className="font-semibold text-foreground">
                  {a.nameEn}
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      {/* On-screen confirmation — always visible, plain page content, no
          print classes of its own (print:hidden is belt-and-suspenders on
          top of the global @media print rule already hiding anything
          that isn't .print-area). The printed copy is the separate node
          below. */}
      <div className={`print:hidden ${sizeClasses}`}>
        <ReceiptBody {...bodyProps} />
      </div>

      {/* Print-only copy — hidden on screen, shown only by @media print
          and only while printArmed (see the comment on that state above).
          Same otherwise-hidden-markup pattern as the kitchen ticket and
          QR slip elsewhere in this app. */}
      <div
        id="receipt-print-area"
        style={{ "--receipt-print-width": `${printerWidthMm}mm` } as CSSProperties}
        className={printArmed ? "print-area hidden print:block" : "hidden"}
      >
        <div className={sizeClasses}>
          <ReceiptBody {...bodyProps} />
        </div>
      </div>

      {bridgeError && (
        <p className="text-sm text-status-danger print:hidden">
          Receipt print failed: {bridgeError}
        </p>
      )}
      <div className="flex gap-2 print:hidden">
        <Button
          variant="outline"
          className="flex-1"
          onClick={() => {
            cancelPrintRef.current = printReceipt(
              { ...snapshot, isHourly, showAllDay },
              { cafeName, receiptFooter, logoUrl },
              checkoutSettings,
              () => setPrintArmed(true),
              () => setPrintArmed(false),
              setBridgeError,
            );
          }}
        >
          Print Receipt
        </Button>
        <Button
          className="flex-1"
          onClick={() => {
            cancelPrintRef.current?.();
            onDone();
          }}
        >
          Done
        </Button>
      </div>
    </div>
  );
}
