import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { Prisma } from "@/generated/prisma/client";
import { router, staffProcedure, permissionProcedure } from "../trpc";
import { Permission } from "@/server/rbac/permissions";
import { toNum, toNumOrNull } from "@/lib/decimal";
import { logAudit } from "@/server/audit";

/** Prisma's nullable Json columns want Prisma.JsonNull to clear, not a bare `null`. */
function jsonOrNull<T>(v: T[] | null | undefined) {
  if (v === undefined) return undefined;
  return v === null ? Prisma.JsonNull : v;
}

const manage = () => permissionProcedure(Permission.MANAGE_PROMOTIONS);

/**
 * V1 keeps promotion types to the ones checkout understands how to apply:
 * PERCENTAGE / FIXED_AMOUNT (off the whole bill, same pair manual discounts
 * use), FREE_ITEM (redeems one specific menu item the guest actually
 * ordered — see checkout.ts's toPromotionConfig, which resolves the
 * discount live from that item's current price), EXP_BONUS (grants the
 * member flat bonus EXP instead of discounting the bill — §Award EXP as
 * promotion), and FREE_PLAYTIME (§Free playtime promotion — `value` here
 * is a number of hours (hourly-billed table) or whole sessions (flat-
 * priced, e.g. D&D), resolved live to a ฿ amount from the table's current
 * rate, scaled by playtimePlayerCount, and clamped to the table-fee
 * portion of the bill only, same reasoning as FREE_ITEM's live price
 * resolution). The schema/
 * domain layer supports a few more (MENU_ITEM_DISCOUNT, TABLE_FEE_DISCOUNT,
 * ...) but those need item/table-fee-level targeting checkout doesn't
 * compute yet; adding them here would create promotions the bill can't
 * actually apply.
 */
const typeEnum = z.enum(["PERCENTAGE", "FIXED_AMOUNT", "FREE_ITEM", "EXP_BONUS", "FREE_PLAYTIME"]);

/** Base shape shared by create (fully validated) and update (partial, no cross-field checks — see below). */
const promotionShape = z.object({
  name: z.string().min(1),
  type: typeEnum,
  // FREE_ITEM ignores this (the discount is resolved live from the
  // reward item's price) — 0 is fine there; every other type needs a real
  // positive value: PERCENTAGE/FIXED_AMOUNT is money, EXP_BONUS is a raw
  // EXP amount, FREE_PLAYTIME is a number of hours (see typeEnum above).
  value: z.number().min(0),
  rewardMenuItemId: z.string().optional().nullable(),
  // FREE_PLAYTIME only (§Free playtime for a specific player count) — how
  // many players' worth this covers. Null/omitted = the whole table,
  // whatever its actual headcount is that day.
  playtimePlayerCount: z.number().int().min(1).optional().nullable(),
  startDate: z.string().datetime().optional().nullable(),
  endDate: z.string().datetime().optional().nullable(),
  activeDays: z.array(z.number().int().min(0).max(6)).optional().nullable(),
  startTime: z.string().optional().nullable(),
  endTime: z.string().optional().nullable(),
  minimumSpend: z.number().min(0).optional().nullable(),
  memberOnly: z.boolean().default(false),
  stackable: z.boolean().default(false),
});

// Create requires the full shape, so the FREE_ITEM/value cross-field checks
// can run against a complete picture. Update takes a partial patch (e.g.
// just `{ id, active }` to toggle a promotion) where those checks don't
// make sense against a partial object — the `create` mutation is the only
// place a promotion's type is first chosen anyway.
const promotionInput = promotionShape
  .refine((v) => v.type !== "FREE_ITEM" || !!v.rewardMenuItemId, {
    message: "Pick a menu item for this promotion to give away for free.",
    path: ["rewardMenuItemId"],
  })
  .refine((v) => v.type === "FREE_ITEM" || v.value > 0, {
    message: "Value must be greater than 0.",
    path: ["value"],
  });

function serialize(p: {
  id: string;
  name: string;
  type: string;
  value: unknown;
  rewardMenuItemId: string | null;
  rewardMenuItem: { nameEn: string; basePrice: unknown } | null;
  playtimePlayerCount: number | null;
  startDate: Date | null;
  endDate: Date | null;
  activeDays: unknown;
  startTime: string | null;
  endTime: string | null;
  minimumSpend: unknown;
  memberOnly: boolean;
  stackable: boolean;
  active: boolean;
}) {
  return {
    id: p.id,
    name: p.name,
    // V1 promotions are only ever created as one of these (see typeEnum
    // above) — narrowing here just reflects that at the type level.
    type: p.type as "PERCENTAGE" | "FIXED_AMOUNT" | "FREE_ITEM" | "EXP_BONUS" | "FREE_PLAYTIME",
    value: toNum(p.value),
    rewardMenuItemId: p.rewardMenuItemId,
    rewardMenuItemName: p.rewardMenuItem?.nameEn ?? null,
    rewardMenuItemPrice: p.rewardMenuItem ? toNum(p.rewardMenuItem.basePrice) : null,
    playtimePlayerCount: p.playtimePlayerCount,
    startDate: p.startDate,
    endDate: p.endDate,
    activeDays: (p.activeDays as number[] | null) ?? null,
    startTime: p.startTime,
    endTime: p.endTime,
    minimumSpend: toNumOrNull(p.minimumSpend),
    memberOnly: p.memberOnly,
    stackable: p.stackable,
    active: p.active,
  };
}

export const promotionsRouter = router({
  /**
   * Active-only, for the Achievement editor's "which promotion does this
   * grant" picker (§Benefits) — any staff who can reach that editor can
   * read this, same open-list-vs-gated-CRUD split as pricingTypes.list/
   * ranks.list.
   */
  listActive: staffProcedure.query(async ({ ctx }) => {
    const promotions = await ctx.prisma.promotion.findMany({
      where: { active: true },
      orderBy: { name: "asc" },
      include: { rewardMenuItem: { select: { nameEn: true } } },
    });
    return promotions.map((p) => ({
      id: p.id,
      name: p.name,
      type: p.type,
      value: toNum(p.value),
      rewardMenuItemName: p.rewardMenuItem?.nameEn ?? null,
    }));
  }),

  listAll: manage().query(async ({ ctx }) => {
    const promotions = await ctx.prisma.promotion.findMany({
      orderBy: { createdAt: "desc" },
      include: { rewardMenuItem: { select: { nameEn: true, basePrice: true } } },
    });
    return promotions.map(serialize);
  }),

  create: manage()
    .input(promotionInput)
    .mutation(async ({ ctx, input }) => {
      const { startDate, endDate, activeDays, ...rest } = input;
      const promotion = await ctx.prisma.promotion.create({
        data: {
          ...rest,
          activeDays: jsonOrNull(activeDays),
          startDate: startDate ? new Date(startDate) : undefined,
          endDate: endDate ? new Date(endDate) : undefined,
        },
        include: { rewardMenuItem: { select: { nameEn: true, basePrice: true } } },
      });
      await logAudit(ctx.prisma, {
        staffId: ctx.staff.id,
        action: "PROMOTION_CREATED",
        entityType: "Promotion",
        entityId: promotion.id,
        newValue: { name: promotion.name, type: promotion.type, value: toNum(promotion.value) },
      });
      return serialize(promotion);
    }),

  update: manage()
    .input(promotionShape.partial().extend({ id: z.string(), active: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      const { id, startDate, endDate, activeDays, ...rest } = input;
      const promotion = await ctx.prisma.promotion.update({
        where: { id },
        data: {
          ...rest,
          activeDays: jsonOrNull(activeDays),
          ...(startDate !== undefined
            ? { startDate: startDate ? new Date(startDate) : null }
            : {}),
          ...(endDate !== undefined ? { endDate: endDate ? new Date(endDate) : null } : {}),
        },
        include: { rewardMenuItem: { select: { nameEn: true, basePrice: true } } },
      });
      return serialize(promotion);
    }),

  /**
   * True delete. Default is soft-blocked once a promotion has actually been
   * applied to a bill, or has a member benefit redemption tied to it —
   * staff are steered to Inactive instead — but `force: true` (an explicit
   * "Delete anyway" in the UI, same pattern as menu/games) overrides both.
   * Safe to force: AppliedDiscount.promotionId and BenefitRedemption.
   * promotionId are both nullable + ON DELETE SET NULL, and both already
   * carry their own snapshot of what the promotion was worth at the time —
   * AppliedDiscount.label (see checkout.ts), BenefitRedemption's four
   * promotion*Snapshot fields (see schema comment, @/server/benefit-
   * snapshot.ts) — independent of the live row, so no past bill or earned
   * reward's record changes. The one real behavior change: an AVAILABLE
   * (unclaimed) redemption for a deleted promotion drops out of checkout's
   * auto-apply picker — there's no live promotion left to resolve pricing
   * from — and has to be honored manually via benefits.redeem instead,
   * using the snapshot as the record of what was promised. Report grouping
   * (buildPromotionUsageReport) also folds a deleted promotion's old
   * AppliedDiscount usage into the generic "Manual / custom discount"
   * bucket, same as a deleted game's plays show as "Unknown".
   *
   * One link is never force-able: an Achievement still configured to grant
   * this promotion as its reward (§Benefits) must be unlinked from the
   * achievement first, same reasoning as MenuItem's redeemablePromotions
   * guard — that's live config (what a future unlock gives out), not
   * historical data, and there's nothing to snapshot for a reward that
   * hasn't been earned yet.
   */
  remove: manage()
    .input(z.object({ id: z.string(), force: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      const promotion = await ctx.prisma.promotion.findUnique({
        where: { id: input.id },
        include: {
          _count: {
            select: { appliedDiscounts: true, grantedByAchievements: true, benefitRedemptions: true },
          },
        },
      });
      if (!promotion) throw new TRPCError({ code: "NOT_FOUND" });
      if (promotion._count.grantedByAchievements > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `"${promotion.name}" is the reward for an achievement and can't be deleted — remove it from that achievement first, or mark the promotion Inactive instead.`,
        });
      }
      const hasHistory = promotion._count.appliedDiscounts > 0 || promotion._count.benefitRedemptions > 0;
      if (hasHistory && !input.force) {
        // CONFLICT (not BAD_REQUEST) so the UI can tell this apart from
        // the achievement hard block above and offer "Delete anyway".
        const reason =
          promotion._count.benefitRedemptions > 0
            ? "has member benefit redemptions tied to it"
            : "has already been applied to a bill";
        throw new TRPCError({
          code: "CONFLICT",
          message: `"${promotion.name}" ${reason} and can't be deleted — mark it Inactive instead, or delete it anyway if you're sure.`,
        });
      }
      await ctx.prisma.promotion.delete({ where: { id: input.id } });
      await logAudit(ctx.prisma, {
        staffId: ctx.staff.id,
        action: "PROMOTION_DELETED",
        entityType: "Promotion",
        entityId: input.id,
        previousValue: { name: promotion.name, hadUsageHistory: hasHistory },
      });
      return { ok: true };
    }),
});
