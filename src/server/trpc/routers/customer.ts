import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, publicProcedure } from "../trpc";
import { toNum } from "@/lib/decimal";
import { createOrder, cartItemSchema, OPEN_ORDER_STATUSES } from "./orders";
import { toPlayerRecord, toPricingConfig } from "./sessions";
import { computeTableFee } from "@/server/domain/pricing";
import type { PrismaClient } from "@/generated/prisma/client";

const ACTIVE_SESSION_STATUSES = ["OPEN", "PAUSED", "READY_FOR_CHECKOUT"] as const;

async function findTableByToken(prisma: PrismaClient, qrToken: string) {
  const table = await prisma.restaurantTable.findUnique({ where: { qrToken } });
  if (!table || !table.active) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Table not found." });
  }
  return table;
}

/**
 * Fully public — a customer reaches these by scanning a table's QR code,
 * no staff login involved (§16). Every procedure is scoped by the table's
 * unguessable qrToken, and can only ever touch that one table's current
 * session; nothing here can see or affect any other table, membership,
 * pricing, or staff data.
 */
export const customerRouter = router({
  getMenu: publicProcedure
    .input(z.object({ qrToken: z.string() }))
    .query(async ({ ctx, input }) => {
      const table = await findTableByToken(ctx.prisma, input.qrToken);

      if (!table.qrEnabled) {
        return {
          tableName: table.name,
          tableCode: table.code,
          qrEnabled: false,
          hasActiveSession: false,
          canOrder: false,
          categories: [],
        };
      }

      const session = await ctx.prisma.tableSession.findFirst({
        where: { tableId: table.id, status: { in: [...ACTIVE_SESSION_STATUSES] } },
      });

      const categories = await ctx.prisma.menuCategory.findMany({
        where: { active: true },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        include: {
          items: {
            where: { active: true, customerVisible: true, staffOnly: false },
            orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
            include: {
              modifierGroups: {
                orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
                include: {
                  modifierGroup: { include: { options: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] } } },
                },
              },
              comboSlots: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
            },
          },
        },
      });

      // Eligible-item lookups for combo slots (§11) — same approach as the
      // staff menu.listForOrdering: a slot picks from one category, or from
      // every customer-visible active item if it has none set. Sold-out
      // items are excluded — a customer shouldn't be offered a pick that
      // can't actually be fulfilled.
      const itemsByCategory = new Map(
        categories.map((c) => [
          c.id,
          c.items
            .filter((i) => !i.soldOut)
            .map((i) => ({
              id: i.id,
              nameTh: i.nameTh,
              nameEn: i.nameEn,
              basePrice: toNum(i.basePrice),
            })),
        ]),
      );
      const allActiveItems = categories.flatMap((c) => itemsByCategory.get(c.id) ?? []);

      return {
        tableName: table.name,
        tableCode: table.code,
        qrEnabled: true,
        hasActiveSession: !!session,
        // Distinct from hasActiveSession — a table sent to checkout
        // (READY_FOR_CHECKOUT) still has an active session, but its bill
        // is locked (createOrder validates against this exact same
        // OPEN_ORDER_STATUSES constant, imported rather than duplicated
        // so the two can't drift apart again — §Customer QR checkout-lock
        // mismatch). Without this, the menu showed as fully orderable
        // right up until the customer tapped Submit and got rejected.
        canOrder: !!session && OPEN_ORDER_STATUSES.includes(session.status as (typeof OPEN_ORDER_STATUSES)[number]),
        categories: categories
          .filter((c) => c.items.length > 0)
          .map((cat) => ({
            id: cat.id,
            nameTh: cat.nameTh,
            nameEn: cat.nameEn,
            items: cat.items.map((item) => ({
              id: item.id,
              nameTh: item.nameTh,
              nameEn: item.nameEn,
              descriptionEn: item.descriptionEn,
              basePrice: toNum(item.basePrice),
              soldOut: item.soldOut,
              photoUrl: item.photoUrl,
              isCombo: item.isCombo,
              modifierGroups: item.modifierGroups.map((link) => ({
                id: link.modifierGroup.id,
                nameTh: link.modifierGroup.nameTh,
                nameEn: link.modifierGroup.nameEn,
                required: link.modifierGroup.required,
                multiSelect: link.modifierGroup.multiSelect,
                minSelect: link.modifierGroup.minSelect,
                maxSelect: link.modifierGroup.maxSelect,
                options: link.modifierGroup.options
                  .filter((o) => o.active)
                  .map((o) => ({
                    id: o.id,
                    nameTh: o.nameTh,
                    nameEn: o.nameEn,
                    priceAdjustment: toNum(o.priceAdjustment),
                    soldOut: o.soldOut,
                  })),
              })),
              comboSlots: item.isCombo
                ? item.comboSlots.map((slot) => ({
                    id: slot.id,
                    nameTh: slot.nameTh,
                    nameEn: slot.nameEn,
                    extraCharge: toNum(slot.extraCharge),
                    eligibleItems:
                      (slot.categoryId ? itemsByCategory.get(slot.categoryId) : null) ??
                      allActiveItems,
                  }))
                : [],
            })),
          })),
      };
    }),

  submitOrder: publicProcedure
    .input(
      z.object({
        qrToken: z.string(),
        items: z.array(cartItemSchema).min(1),
        notes: z.string().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const table = await findTableByToken(ctx.prisma, input.qrToken);
      if (!table.qrEnabled) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Ordering isn't available at this table right now.",
        });
      }
      const session = await ctx.prisma.tableSession.findFirst({
        where: { tableId: table.id, status: { in: [...ACTIVE_SESSION_STATUSES] } },
      });
      if (!session) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This table hasn't been opened yet — ask staff to start it first.",
        });
      }

      const order = await createOrder(ctx.prisma, {
        sessionId: session.id,
        source: "CUSTOMER_QR",
        orderedById: null,
        notes: input.notes,
        items: input.items,
      });
      return { orderId: order.id };
    }),

  /** Also doubles as the customer-facing bill summary (§Show customers
   * playtime + running total) — same computeTableFee used for the staff
   * side's live bill, just trimmed to what a customer should see: no
   * staff names, no per-player pricing overrides breakdown, no member/
   * EXP data. "My Orders" already showed every order on the table (not
   * just this device's own), so the bill fits naturally alongside it. */
  listMyOrders: publicProcedure
    .input(z.object({ qrToken: z.string() }))
    .query(async ({ ctx, input }) => {
      const table = await findTableByToken(ctx.prisma, input.qrToken);
      const session = await ctx.prisma.tableSession.findFirst({
        where: { tableId: table.id, status: { in: [...ACTIVE_SESSION_STATUSES] } },
        include: {
          players: { orderBy: { createdAt: "asc" }, include: { pricingType: true } },
          pricingType: true,
        },
      });
      if (!session) return { bill: null, orders: [] };

      const orders = await ctx.prisma.order.findMany({
        where: { sessionId: session.id, status: "SUBMITTED" },
        include: { items: { include: { modifiers: true, comboSelections: true } } },
        orderBy: { createdAt: "desc" },
      });
      const foodDrinkSubtotal = orders.reduce(
        (sum, order) =>
          sum +
          order.items.reduce((s, item) => s + toNum(item.unitPriceSnapshot) * item.quantity, 0),
        0,
      );
      // Same "hasn't started playing yet" check as the staff side
      // (sessions.ts's getTableDetail) — every player sits PAUSED at
      // zero elapsed with no pricing type chosen until staff hits Start
      // Playing, so there's no meaningful playtime/table-fee to show yet.
      const notStarted = session.status === "PAUSED" && !session.pricingType;
      const tableFee = notStarted
        ? 0
        : computeTableFee({
            pricingType: toPricingConfig(session.pricingType),
            players: session.players.map(toPlayerRecord),
          }).total;
      const firstPlayer = session.players[0] ?? null;

      return {
        bill: {
          notStarted,
          pricingTypeName: session.pricingType?.name ?? null,
          isHourly: session.pricingType?.model === "HOURLY",
          // Live-ticking inputs for the same clock math as the staff
          // side's LiveTimer (src/components/pos/live-timer.tsx) — the
          // first-seated player stands in for "how long the table's
          // been going", same as everyone else at a table that started
          // together, rather than summing/averaging every player.
          timer: firstPlayer
            ? {
                startTime: firstPlayer.startTime,
                pausedAt: firstPlayer.pausedAt,
                accumulatedPausedMs: Number(firstPlayer.accumulatedPausedMs),
                endTime: firstPlayer.endTime,
                status: firstPlayer.status,
              }
            : null,
          tableFee,
          foodDrinkSubtotal,
          grandTotal: tableFee + foodDrinkSubtotal,
        },
        orders: orders.map((o) => ({
          id: o.id,
          source: o.source,
          createdAt: o.createdAt,
          items: o.items.map((i) => ({
            id: i.id,
            nameTh: i.nameSnapshotTh,
            nameEn: i.nameSnapshotEn,
            quantity: i.quantity,
            unitPrice: toNum(i.unitPriceSnapshot),
            notes: i.notes,
            // Raw Th/En pairs rather than a pre-joined "Th (En)" string —
            // the customer page picks which language to actually show
            // (§customer order page language switcher), so formatting
            // has to stay on the client, not get baked in here.
            modifiers: [
              ...i.modifiers.map((m) => ({ nameTh: m.nameSnapshotTh, nameEn: m.nameSnapshotEn })),
              ...i.comboSelections.map((cs) => ({
                nameTh: `${cs.slotNameSnapshotTh}: ${cs.nameSnapshotTh}`,
                nameEn: `${cs.slotNameSnapshotEn}: ${cs.nameSnapshotEn}`,
              })),
            ],
          })),
        })),
      };
    }),
});
