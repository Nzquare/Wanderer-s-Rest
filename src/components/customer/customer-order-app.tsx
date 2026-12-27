"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { trpc } from "@/lib/trpc/client";
import { cn } from "@/lib/cn";
import { LiveTimer } from "@/components/pos/live-timer";

type Lang = "th" | "en";
const LANG_STORAGE_KEY = "wr-customer-lang";

/** Every fixed on-screen label on this page, in both languages — menu
 * item/category/modifier names come from the database (see t() below)
 * and already carry their own nameTh/nameEn, but the surrounding chrome
 * (buttons, headings, empty states) doesn't, so it needs its own
 * translations here for the language switcher to actually cover the
 * whole page, not just the menu content. */
const UI = {
  th: {
    loadingMenu: "กำลังโหลดเมนู…",
    orderingUnavailable: "ขณะนี้ไม่สามารถสั่งอาหารจากโต๊ะนี้ได้ — กรุณาเรียกพนักงาน",
    tableNotOpened: "โต๊ะนี้ยังไม่ได้เปิดใช้งาน แจ้งพนักงานให้เริ่มโต๊ะ แล้วรีเฟรชหน้านี้อีกครั้ง",
    billLocked:
      "กำลังเตรียมบิลของคุณ — ขณะนี้ไม่สามารถสั่งเพิ่มได้ หากต้องการสั่งเพิ่มก่อนชำระเงิน กรุณาเรียกพนักงาน",
    menuTab: "เมนู",
    ordersTab: "ออเดอร์ของฉัน",
    orderSent: "ส่งออเดอร์เข้าครัวแล้ว! 🍗",
    notStarted: "ยังไม่เริ่มเล่น — แจ้งพนักงานให้เริ่มโต๊ะของคุณ",
    playtime: "เวลาเล่น",
    tableFeeSoFar: "ค่าโต๊ะตอนนี้",
    foodDrink: "อาหารและเครื่องดื่ม",
    totalSoFar: "ยอดรวมตอนนี้",
    noOrders: "ยังไม่มีออเดอร์",
    note: "หมายเหตุ",
    soldOut: "ของหมด",
    required: "(ต้องเลือก)",
    cancel: "ยกเลิก",
    addToCart: "ใส่ตะกร้า",
    items: "รายการ",
    viewBasket: "ดูตะกร้า",
    yourBasket: "ตะกร้าของคุณ",
    basketEmpty: "ตะกร้าว่าง — เลือกเมนูเพิ่มได้เลย",
    notePlaceholder: "เพิ่มหมายเหตุ (เช่น ไม่ใส่น้ำตาล)…",
    total: "ยอดรวม",
    submitOrder: "สั่งออเดอร์",
    sending: "กำลังส่ง…",
    memberPrefix: "เป็นสมาชิกอยู่แล้วใช่ไหม?",
    checkProfile: "ตรวจสอบโปรไฟล์ของคุณ",
  },
  en: {
    loadingMenu: "Loading menu…",
    orderingUnavailable:
      "Ordering from this table isn't available right now — please flag down a Tavern Keeper.",
    tableNotOpened:
      "This table hasn't been opened yet. Ask a Tavern Keeper to start your table, then refresh this page.",
    billLocked:
      "Your bill is being prepared — no new orders right now. Flag down a Tavern Keeper if you need something before paying.",
    menuTab: "Menu",
    ordersTab: "My Orders",
    orderSent: "Order sent to the kitchen! 🍗",
    notStarted: "Not playing yet — ask a Tavern Keeper to start your table.",
    playtime: "Playtime",
    tableFeeSoFar: "Table fee so far",
    foodDrink: "Food & drink",
    totalSoFar: "Total so far",
    noOrders: "No orders submitted yet.",
    note: "Note",
    soldOut: "Sold out",
    required: "(required)",
    cancel: "Cancel",
    addToCart: "Add to cart",
    items: "item",
    viewBasket: "View basket",
    yourBasket: "Your Basket",
    basketEmpty: "Your basket is empty — add something from the menu.",
    notePlaceholder: "Add a note (e.g. no sugar)…",
    total: "Total",
    submitOrder: "Submit Order",
    sending: "Sending…",
    memberPrefix: "Already a member?",
    checkProfile: "Check your profile",
  },
} as const;

interface ModifierOption {
  id: string;
  nameTh: string;
  nameEn: string;
  priceAdjustment: number;
  soldOut: boolean;
}
interface ModifierGroup {
  id: string;
  nameTh: string;
  nameEn: string;
  required: boolean;
  multiSelect: boolean;
  minSelect: number;
  maxSelect: number;
  options: ModifierOption[];
}
interface ComboSlot {
  id: string;
  nameTh: string;
  nameEn: string;
  extraCharge: number;
  eligibleItems: { id: string; nameTh: string; nameEn: string; basePrice: number }[];
}
interface MenuItem {
  id: string;
  nameTh: string;
  nameEn: string;
  descriptionEn: string | null;
  basePrice: number;
  soldOut: boolean;
  photoUrl: string | null;
  modifierGroups: ModifierGroup[];
  isCombo: boolean;
  comboSlots: ComboSlot[];
}

interface ComboSelectionLine {
  comboSlotId: string;
  selectedMenuItemId: string;
  label: string;
}
interface CartLine {
  key: string;
  menuItemId: string;
  nameTh: string;
  nameEn: string;
  quantity: number;
  unitPrice: number;
  modifierOptionIds: string[];
  modifierLabel: string;
  comboSelections: ComboSelectionLine[];
  /** Free-text note for this specific line (e.g. "no sugar", "extra
   * spicy") — typed in the basket after adding, so it applies to any
   * item regardless of whether it has modifiers/combos. */
  notes: string;
}

/** Picks whichever name matches the customer's own chosen language
 * (§customer order page language switcher) — every name in this page
 * (menu items, categories, modifiers, combos) carries both nameTh/
 * nameEn, and the customer decides which one they actually see via the
 * toggle at the top of the page, not a fixed bilingual format anymore. */
function t(nameTh: string, nameEn: string, lang: Lang): string {
  return lang === "th" ? nameTh : nameEn;
}

function ItemThumb({
  item,
  lang,
}: {
  item: Pick<MenuItem, "nameTh" | "nameEn" | "photoUrl">;
  lang: Lang;
}) {
  if (item.photoUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={item.photoUrl}
        alt={t(item.nameTh, item.nameEn, lang)}
        loading="lazy"
        className="aspect-square w-full rounded-xl object-cover"
      />
    );
  }
  return (
    <div className="flex aspect-square w-full items-center justify-center rounded-xl bg-white/10 text-3xl font-semibold text-teal-300">
      {t(item.nameTh, item.nameEn, lang).charAt(0).toUpperCase()}
    </div>
  );
}

export function CustomerOrderApp({ qrToken }: { qrToken: string }) {
  const { data, isLoading } = trpc.customer.getMenu.useQuery(
    { qrToken },
    { refetchInterval: 20_000 },
  );
  const [view, setView] = useState<"menu" | "orders">("menu");
  // Defaults to Thai on every device/render (server and first client
  // render always agree, avoiding a hydration mismatch) — then, once
  // mounted, picks up whatever this customer last chose on this phone,
  // if anything (§customer order page language switcher).
  const [lang, setLang] = useState<Lang>("th");
  useEffect(() => {
    try {
      const saved = localStorage.getItem(LANG_STORAGE_KEY);
      // One-time read of a persisted preference on mount, not a sync
      // with a live external store (nothing else changes it from
      // outside this component) — setLang here is deliberate.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (saved === "th" || saved === "en") setLang(saved);
    } catch {
      // Private browsing or storage disabled — just stays on the default.
    }
  }, []);
  function changeLang(next: Lang) {
    setLang(next);
    try {
      localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      // Not critical — the choice just won't survive a reload.
    }
  }
  const [activeCategoryId, setActiveCategoryId] = useState<string | null>(null);
  const [pickingItem, setPickingItem] = useState<MenuItem | null>(null);
  const [selection, setSelection] = useState<Record<string, string[]>>({});
  const [comboSelection, setComboSelection] = useState<Record<string, string>>({});
  const [cart, setCart] = useState<CartLine[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  // The basket used to be an always-visible block stacked under the menu
  // grid — easy to lose track of while scrolling a long menu. It's now a
  // floating bar + popup instead (§pop up basket), same cart state and
  // same single submitOrder call for the whole thing at once underneath.
  const [basketOpen, setBasketOpen] = useState(false);

  const submit = trpc.customer.submitOrder.useMutation({
    onSuccess: () => {
      setCart([]);
      setConfirmed(true);
      setBasketOpen(false);
      setView("orders");
    },
  });

  const { data: orderData } = trpc.customer.listMyOrders.useQuery(
    { qrToken },
    { refetchInterval: 8_000, enabled: view === "orders" },
  );
  const myOrders = orderData?.orders;
  const bill = orderData?.bill ?? null;

  const activeCategory =
    data?.categories.find((c) => c.id === activeCategoryId) ?? data?.categories[0];

  function startAdd(item: MenuItem) {
    if (item.soldOut) return;
    if (item.modifierGroups.length === 0 && item.comboSlots.length === 0) {
      addToCart(item, [], "", []);
      return;
    }
    setPickingItem(item);
    setSelection({});
    setComboSelection({});
  }

  function addToCart(
    item: MenuItem,
    modifierOptionIds: string[],
    modifierLabel: string,
    comboSelections: ComboSelectionLine[],
  ) {
    const modifierTotal = item.modifierGroups
      .flatMap((g) => g.options)
      .filter((o) => modifierOptionIds.includes(o.id))
      .reduce((s, o) => s + o.priceAdjustment, 0);
    const comboExtraTotal = item.comboSlots
      .filter((slot) => comboSelections.some((cs) => cs.comboSlotId === slot.id))
      .reduce((s, slot) => s + slot.extraCharge, 0);
    const unitPrice = item.basePrice + modifierTotal + comboExtraTotal;
    setCart((c) => [
      ...c,
      {
        key: `${item.id}-${Date.now()}-${Math.random()}`,
        menuItemId: item.id,
        nameTh: item.nameTh,
        nameEn: item.nameEn,
        quantity: 1,
        unitPrice,
        modifierOptionIds,
        modifierLabel,
        comboSelections,
        notes: "",
      },
    ]);
    setPickingItem(null);
  }

  function confirmPicker() {
    if (!pickingItem) return;
    const chosenIds = Object.values(selection).flat();
    const labels = pickingItem.modifierGroups
      .flatMap((g) => g.options)
      .filter((o) => chosenIds.includes(o.id))
      .map((o) => t(o.nameTh, o.nameEn, lang));
    const comboSelections: ComboSelectionLine[] = pickingItem.comboSlots
      .filter((slot) => comboSelection[slot.id])
      .map((slot) => {
        const chosenItem = slot.eligibleItems.find((i) => i.id === comboSelection[slot.id]);
        return {
          comboSlotId: slot.id,
          selectedMenuItemId: comboSelection[slot.id],
          label: `${t(slot.nameTh, slot.nameEn, lang)}: ${chosenItem ? t(chosenItem.nameTh, chosenItem.nameEn, lang) : "?"}`,
        };
      });
    addToCart(pickingItem, chosenIds, labels.join(", "), comboSelections);
  }

  const pickerValid = useMemo(() => {
    if (!pickingItem) return false;
    const modifiersOk = pickingItem.modifierGroups.every((g) => {
      const count = selection[g.id]?.length ?? 0;
      if (g.required && count < Math.max(1, g.minSelect)) return false;
      return true;
    });
    const comboOk = pickingItem.comboSlots.every((slot) => !!comboSelection[slot.id]);
    return modifiersOk && comboOk;
  }, [pickingItem, selection, comboSelection]);

  const cartTotal = cart.reduce((s, l) => s + l.unitPrice * l.quantity, 0);

  if (isLoading || !data) {
    return <p className="text-center text-white/70">{UI[lang].loadingMenu}</p>;
  }

  if (!data.qrEnabled) {
    return (
      <p className="rounded-2xl bg-white/10 p-6 text-center text-white/80">
        {UI[lang].orderingUnavailable}
      </p>
    );
  }

  if (!data.hasActiveSession) {
    return (
      <p className="rounded-2xl bg-white/10 p-6 text-center text-white/80">
        {UI[lang].tableNotOpened}
      </p>
    );
  }

  // A table sent to checkout still has an active session (hasActiveSession
  // above) but its bill is locked — no new orders until it's back on the
  // table (§Customer QR checkout-lock mismatch). Distinct message from
  // "not opened yet" since the table very much is open, just mid-payment.
  if (!data.canOrder) {
    return (
      <p className="rounded-2xl bg-white/10 p-6 text-center text-white/80">
        {UI[lang].billLocked}
      </p>
    );
  }

  const cartCount = cart.reduce((s, l) => s + l.quantity, 0);

  return (
    <div className={cn("space-y-4", cartCount > 0 && "pb-20")}>
      {/* Lets the customer pick their own display language instead of a
          fixed bilingual format (§customer order page language
          switcher) — remembered on this phone via localStorage, so it
          sticks across a page refresh too. */}
      <div className="flex justify-end">
        <div className="flex gap-1 rounded-full bg-white/10 p-1 text-xs">
          <button
            onClick={() => changeLang("th")}
            className={cn(
              "rounded-full px-3 py-1 font-medium",
              lang === "th" ? "bg-teal-500 text-brand-950" : "text-white/60",
            )}
          >
            ไทย
          </button>
          <button
            onClick={() => changeLang("en")}
            className={cn(
              "rounded-full px-3 py-1 font-medium",
              lang === "en" ? "bg-teal-500 text-brand-950" : "text-white/60",
            )}
          >
            EN
          </button>
        </div>
      </div>
      <div className="flex gap-2 rounded-full bg-white/10 p-1">
        <button
          onClick={() => setView("menu")}
          className={cn(
            "flex-1 rounded-full py-2 text-sm font-medium",
            view === "menu" ? "bg-teal-500 text-brand-950" : "text-white/70",
          )}
        >
          {UI[lang].menuTab}
        </button>
        <button
          onClick={() => setView("orders")}
          className={cn(
            "flex-1 rounded-full py-2 text-sm font-medium",
            view === "orders" ? "bg-teal-500 text-brand-950" : "text-white/70",
          )}
        >
          {UI[lang].ordersTab}
        </button>
      </div>

      {confirmed && (
        <div className="rounded-2xl bg-teal-500/20 p-4 text-center text-teal-200">
          {UI[lang].orderSent}
        </div>
      )}

      {view === "orders" ? (
        <div className="space-y-2">
          {bill && (
            <div className="space-y-2 rounded-2xl bg-white/10 p-4">
              {bill.notStarted ? (
                <p className="text-center text-sm text-white/70">{UI[lang].notStarted}</p>
              ) : (
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs uppercase tracking-wide text-white/50">
                      {UI[lang].playtime}{bill.pricingTypeName ? ` (${bill.pricingTypeName})` : ""}
                    </p>
                    <p className="text-xl font-semibold text-white">
                      {bill.timer ? <LiveTimer timer={bill.timer} /> : "00:00:00"}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs uppercase tracking-wide text-white/50">{UI[lang].tableFeeSoFar}</p>
                    <p className="text-xl font-semibold text-white">฿{bill.tableFee.toFixed(2)}</p>
                  </div>
                </div>
              )}
              <div className="flex items-center justify-between border-t border-white/10 pt-2">
                <span className="text-sm text-white/70">{UI[lang].foodDrink}</span>
                <span className="text-sm text-white">฿{bill.foodDrinkSubtotal.toFixed(2)}</span>
              </div>
              <div className="flex items-center justify-between font-semibold text-white">
                <span>{UI[lang].totalSoFar}</span>
                <span>฿{bill.grandTotal.toFixed(2)}</span>
              </div>
            </div>
          )}
          {(!myOrders || myOrders.length === 0) && (
            <p className="text-center text-white/60">{UI[lang].noOrders}</p>
          )}
          {myOrders?.map((order) => (
            <div key={order.id} className="rounded-2xl bg-white/10 p-4">
              <p className="text-xs uppercase tracking-wide text-white/50">
                {new Date(order.createdAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </p>
              {order.items.map((item) => (
                <div key={item.id} className="flex items-start justify-between gap-2 text-sm text-white/90">
                  <p>
                    {item.quantity} × {t(item.nameTh, item.nameEn, lang)}
                    {item.modifiers.length > 0 && (
                      <span className="text-white/60">
                        {" "}
                        ({item.modifiers.map((m) => t(m.nameTh, m.nameEn, lang)).join(", ")})
                      </span>
                    )}
                    {item.notes && (
                      <span className="block text-xs italic text-white/50">
                        {UI[lang].note}: {item.notes}
                      </span>
                    )}
                  </p>
                  <p className="shrink-0 text-white/90">
                    ฿{(item.unitPrice * item.quantity).toFixed(2)}
                  </p>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {data.categories.map((cat) => (
              <button
                key={cat.id}
                onClick={() => setActiveCategoryId(cat.id)}
                className={cn(
                  "shrink-0 rounded-full border px-4 py-2 text-sm font-medium",
                  activeCategory?.id === cat.id
                    ? "border-teal-400 bg-teal-500/20 text-teal-200"
                    : "border-white/20 text-white/70",
                )}
              >
                {t(cat.nameTh, cat.nameEn, lang)}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3">
            {activeCategory?.items.map((item) => (
              <button
                key={item.id}
                onClick={() => startAdd(item)}
                disabled={item.soldOut}
                className={cn(
                  "space-y-1.5 rounded-2xl bg-white/10 p-2 text-left disabled:opacity-40",
                )}
              >
                <div className="relative">
                  <ItemThumb item={item} lang={lang} />
                  {item.soldOut && (
                    <span className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/60 text-xs font-semibold text-white">
                      {UI[lang].soldOut}
                    </span>
                  )}
                </div>
                <p className="text-sm font-medium text-white">{t(item.nameTh, item.nameEn, lang)}</p>
                <p className="text-sm text-teal-300">฿{item.basePrice.toFixed(2)}</p>
              </button>
            ))}
          </div>

          {pickingItem && (
            // A popup overlay (same pattern as the basket below), not an
            // inline block — on a long menu, tapping an item far down the
            // page used to insert this picker below the whole grid, off
            // the bottom of a phone screen, with nothing scrolling it into
            // view. It looked like tapping the item did nothing at all
            // (§I cannot order the menu that have modifier group).
            <div
              className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center"
              onClick={() => setPickingItem(null)}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="max-h-[85vh] w-full max-w-md space-y-3 overflow-y-auto rounded-t-3xl border border-teal-400 bg-brand-900 p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:rounded-3xl"
              >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-semibold text-white">{t(pickingItem.nameTh, pickingItem.nameEn, lang)}</p>
                </div>
                <button
                  onClick={() => setPickingItem(null)}
                  aria-label="Close"
                  className="text-white/60 hover:text-white"
                >
                  ✕
                </button>
              </div>
              {pickingItem.comboSlots.map((slot) => (
                <div key={slot.id}>
                  <p className="text-xs text-white/60">
                    {t(slot.nameTh, slot.nameEn, lang)} {UI[lang].required}
                    {slot.extraCharge ? ` · +฿${slot.extraCharge.toFixed(2)}` : ""}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {slot.eligibleItems.map((opt) => {
                      const selected = comboSelection[slot.id] === opt.id;
                      return (
                        <button
                          key={opt.id}
                          onClick={() => setComboSelection((s) => ({ ...s, [slot.id]: opt.id }))}
                          className={cn(
                            "rounded-lg border px-3 py-2 text-sm text-white",
                            selected ? "border-teal-400 bg-teal-500/30" : "border-white/20",
                          )}
                        >
                          {t(opt.nameTh, opt.nameEn, lang)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              {pickingItem.modifierGroups.map((group) => (
                <div key={group.id}>
                  <p className="text-xs text-white/60">
                    {t(group.nameTh, group.nameEn, lang)} {group.required && UI[lang].required}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {group.options.map((opt) => {
                      const selected = selection[group.id]?.includes(opt.id);
                      return (
                        <button
                          key={opt.id}
                          disabled={opt.soldOut}
                          onClick={() =>
                            setSelection((s) => {
                              const current = s[group.id] ?? [];
                              if (group.multiSelect) {
                                return {
                                  ...s,
                                  [group.id]: current.includes(opt.id)
                                    ? current.filter((id) => id !== opt.id)
                                    : [...current, opt.id],
                                };
                              }
                              return { ...s, [group.id]: [opt.id] };
                            })
                          }
                          className={cn(
                            "rounded-lg border px-3 py-2 text-sm text-white disabled:opacity-40",
                            selected
                              ? "border-teal-400 bg-teal-500/30"
                              : "border-white/20",
                          )}
                        >
                          {t(opt.nameTh, opt.nameEn, lang)}
                          {opt.priceAdjustment ? ` +฿${opt.priceAdjustment.toFixed(2)}` : ""}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              <div className="flex gap-2">
                <button
                  onClick={() => setPickingItem(null)}
                  className="flex-1 rounded-xl border border-white/20 py-2.5 text-sm text-white"
                >
                  {UI[lang].cancel}
                </button>
                <button
                  disabled={!pickerValid}
                  onClick={confirmPicker}
                  className="flex-1 rounded-xl bg-teal-500 py-2.5 text-sm font-semibold text-brand-950 disabled:opacity-40"
                >
                  {UI[lang].addToCart}
                </button>
              </div>
              </div>
            </div>
          )}

        </>
      )}

      {/* Floating trigger — only while there's something to order and the
          popup itself isn't already covering it. */}
      {cartCount > 0 && !basketOpen && (
        <button
          onClick={() => setBasketOpen(true)}
          className="fixed inset-x-4 bottom-4 z-40 flex items-center justify-between rounded-2xl bg-teal-500 px-5 py-3.5 text-brand-950 shadow-lg shadow-black/30"
        >
          <span className="font-semibold">
            🧺 {cartCount} {lang === "th" ? UI.th.items : `${UI.en.items}${cartCount === 1 ? "" : "s"}`}
          </span>
          <span className="font-semibold">{UI[lang].viewBasket} · ฿{cartTotal.toFixed(2)} →</span>
        </button>
      )}

      {basketOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center"
          onClick={() => setBasketOpen(false)}
        >
          {/* Stop the backdrop's onClick from closing when tapping inside the sheet itself. */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-h-[85vh] w-full max-w-md space-y-3 overflow-y-auto rounded-t-3xl bg-brand-900 p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:rounded-3xl"
          >
            <div className="flex items-center justify-between">
              <p className="text-lg font-semibold text-white">{UI[lang].yourBasket}</p>
              <button
                onClick={() => setBasketOpen(false)}
                aria-label="Close basket"
                className="text-white/60 hover:text-white"
              >
                ✕
              </button>
            </div>
            {cart.length === 0 ? (
              <p className="py-6 text-center text-white/60">{UI[lang].basketEmpty}</p>
            ) : (
              <>
                {cart.map((line) => (
                  <div key={line.key} className="space-y-1.5 text-sm text-white">
                    <div className="flex items-center justify-between">
                      <div>
                        <span>{t(line.nameTh, line.nameEn, lang)}</span>
                        {(line.modifierLabel || line.comboSelections.length > 0) && (
                          <span className="text-white/60">
                            {" "}
                            (
                            {[line.modifierLabel, ...line.comboSelections.map((cs) => cs.label)]
                              .filter(Boolean)
                              .join(", ")}
                            )
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() =>
                            setCart((c) =>
                              c
                                .map((l) =>
                                  l.key === line.key ? { ...l, quantity: l.quantity - 1 } : l,
                                )
                                .filter((l) => l.quantity > 0),
                            )
                          }
                          className="h-7 w-7 rounded-full border border-white/20"
                        >
                          −
                        </button>
                        <span className="w-4 text-center">{line.quantity}</span>
                        <button
                          onClick={() =>
                            setCart((c) =>
                              c.map((l) =>
                                l.key === line.key ? { ...l, quantity: l.quantity + 1 } : l,
                              ),
                            )
                          }
                          className="h-7 w-7 rounded-full border border-white/20"
                        >
                          +
                        </button>
                        <span className="w-14 text-right">฿{(line.unitPrice * line.quantity).toFixed(2)}</span>
                      </div>
                    </div>
                    <input
                      value={line.notes}
                      onChange={(e) =>
                        setCart((c) =>
                          c.map((l) => (l.key === line.key ? { ...l, notes: e.target.value } : l)),
                        )
                      }
                      placeholder={UI[lang].notePlaceholder}
                      maxLength={200}
                      className="w-full rounded-lg border border-white/20 bg-white/5 px-2.5 py-1.5 text-xs text-white placeholder:text-white/40"
                    />
                  </div>
                ))}
                <div className="flex items-center justify-between border-t border-white/10 pt-2 font-semibold text-white">
                  <span>{UI[lang].total}</span>
                  <span>฿{cartTotal.toFixed(2)}</span>
                </div>
                {submit.error && (
                  <p className="text-sm text-red-300">{submit.error.message}</p>
                )}
                <button
                  disabled={submit.isPending}
                  onClick={() => {
                    setConfirmed(false);
                    submit.mutate({
                      qrToken,
                      items: cart.map((l) => ({
                        menuItemId: l.menuItemId,
                        quantity: l.quantity,
                        notes: l.notes.trim() || undefined,
                        modifierOptionIds: l.modifierOptionIds,
                        comboSelections: l.comboSelections.map((cs) => ({
                          comboSlotId: cs.comboSlotId,
                          selectedMenuItemId: cs.selectedMenuItemId,
                        })),
                      })),
                    });
                  }}
                  className="w-full rounded-xl bg-teal-500 py-3 font-semibold text-brand-950 disabled:opacity-50"
                >
                  {submit.isPending ? UI[lang].sending : UI[lang].submitOrder}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      <p className="pt-2 text-center text-xs text-white/50">
        {UI[lang].memberPrefix}{" "}
        <Link href="/member" className="text-teal-400 underline">
          {UI[lang].checkProfile}
        </Link>
      </p>
    </div>
  );
}
