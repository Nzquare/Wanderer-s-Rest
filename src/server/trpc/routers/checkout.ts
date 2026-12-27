import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { nanoid } from "nanoid";
import { router, permissionProcedure, cashierProcedure } from "../trpc";
import { Permission } from "@/server/rbac/permissions";
import { toNum } from "@/lib/decimal";
import { computeTableFee } from "@/server/domain/pricing";
import {
  computeDiscountAmount,
  isPromotionEligible,
  type PromotionConfig,
} from "@/server/domain/discounts";
import { computeBill, eligibleExpSpending } from "@/server/domain/billing";
import { expFromSpending, computeProgression } from "@/server/domain/exp";
import { evaluateNewlyUnlocked, type AchievementDef } from "@/server/domain/achievements";
import { getSettings } from "@/server/settings/service";
import { logAudit } from "@/server/audit";
import { snapshotPromotion } from "@/server/benefit-snapshot";
import { toPlayerRecord, toPricingConfig } from "./sessions";
import { prisma as defaultPrisma } from "@/server/db";
import type { Prisma } from "@/generated/prisma/client";

const checkoutInclude = {
  table: true,
  // pricingType included per player too (§Mixed pricing per table) so
  // computeBreakdown can bill an overridden player at their own rate.
  players: { include: { pricingType: true } },
  pricingType: true,
  package: true,
  // class included so the receipt (§Receipt member details) can show it
  // alongside the member's name — nothing else in checkout.ts needed the
  // nested relation, member's own scalar fields were enough before this.
  // rank included for its discountPercent (§Rank discount) — see
  // computeBreakdown.
  member: { include: { class: true, rank: { select: { nameEn: true, icon: true, discountPercent: true } } } },
  // Other members sharing this table's EXP (§shared EXP for many members
  // at a table) — see TableSessionMember's own doc comment.
  sharedMembers: { include: { member: true } },
  // A reservation's deposit isn't auto-credited against the bill (§
  // Reservation deposit reminder) — staff apply it themselves via the
  // existing manual-discount flow. This is just enough to remind them
  // it's there and prefill the amount.
  reservation: { select: { depositAmount: true, depositStatus: true } },
  orders: {
    where: { status: "SUBMITTED" as const },
    include: {
      items: {
        include: { modifiers: true, menuItem: { include: { category: true } } },
      },
    },
  },
  appliedDiscounts: {
    include: {
      appliedBy: { select: { name: true } },
      promotion: { select: { type: true, rewardMenuItemId: true, stackable: true } },
    },
  },
} satisfies Prisma.TableSessionInclude;

async function loadSessionForCheckout(
  prisma: Prisma.TransactionClient,
  sessionId: string,
) {
  const session = await prisma.tableSession.findUnique({
    where: { id: sessionId },
    include: checkoutInclude,
  });
  if (!session) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found." });
  return session;
}

/**
 * Groups order items by their menu category (Drinks, Snacks, Goods, ...)
 * instead of one blanket "food/drink" bucket — a café selling retail
 * goods alongside food/drink wants those itemized under their own
 * heading, not mislabeled. Uses the live category (same as the Sales by
 * Category report) rather than a stored snapshot: category name/order is
 * a display grouping, not money, so it doesn't need the price/name
 * snapshot treatment — and this whole grouped shape gets written into the
 * receipt's JSON snapshot at payment time regardless, so a printed
 * receipt is still frozen even if the category is renamed later.
 *
 * Order items are never touched by a Free Item redemption (§Free item
 * redemptions) — the order is what was actually ordered and priced at
 * order time, full stop. A redeemed free item is a separate gift, not a
 * price change on something the guest already ordered/paid for — see
 * computeBreakdown below.
 */
// Used when an order item's menu item was hard-deleted (§Delete anyway) —
// its live category is gone, so it falls into its own bucket at the end
// rather than crashing the grouping or silently merging into a real
// category. nameSnapshot still carries the item's name either way.
const DELETED_ITEM_CATEGORY = { id: "__deleted__", nameEn: "Other", sortOrder: Infinity };

function groupItemsByCategory(
  orders: Array<{
    items: Array<{
      id: string;
      nameSnapshotEn: string;
      quantity: number;
      unitPriceSnapshot: unknown;
      menuItem: { category: { id: string; nameEn: string; sortOrder: number } } | null;
    }>;
  }>,
) {
  const groups = new Map<
    string,
    {
      categoryId: string;
      categoryName: string;
      sortOrder: number;
      subtotal: number;
      items: { id: string; nameEn: string; quantity: number; lineTotal: number }[];
    }
  >();
  for (const order of orders) {
    for (const i of order.items) {
      const cat = i.menuItem?.category ?? DELETED_ITEM_CATEGORY;
      const lineTotal = toNum(i.unitPriceSnapshot) * i.quantity;
      const group = groups.get(cat.id) ?? {
        categoryId: cat.id,
        categoryName: cat.nameEn,
        sortOrder: cat.sortOrder,
        subtotal: 0,
        items: [],
      };
      group.subtotal += lineTotal;
      group.items.push({ id: i.id, nameEn: i.nameSnapshotEn, quantity: i.quantity, lineTotal });
      groups.set(cat.id, group);
    }
  }
  return Array.from(groups.values()).sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * Label for the synthetic rank-discount line (§Rank discount) — shared so
 * getPreview/recordPayment/listAppliedDiscounts all describe it the same
 * way, and so applyPromotion's own "a bigger rank discount already covers
 * this" message can name it consistently.
 */
function rankDiscountLabel(rankName: string, percent: number) {
  return `🏅 ${rankName} rank — ${percent}% off`;
}

async function computeBreakdown(
  session: Awaited<ReturnType<typeof loadSessionForCheckout>>,
  // Pass `tx` when calling this from inside a $transaction block (see
  // recordPayment) — getSettings needs to run on the same connection the
  // transaction is already holding, not grab a second one from the pool
  // (§getSettings).
  client: Prisma.TransactionClient = defaultPrisma,
) {
  const tableFee = computeTableFee({
    pricingType: toPricingConfig(session.pricingType),
    players: session.players.map(toPlayerRecord),
  });
  // Labels each fee line with the pricing type actually billed — the
  // player's own override if set, else the table's own type (§Mixed
  // pricing per table) — so the bill/receipt can show e.g. "P1 Student"
  // next to "P2 Regular" instead of implying everyone paid the same rate.
  // Kept as a separate display-only array rather than folded into
  // `tableFee.lines` itself — that stays the plain domain shape
  // src/server/domain/pricing.ts returns, with no display concerns.
  const playerNameById = new Map(
    session.players.map((p) => [p.id, p.pricingType?.name ?? session.pricingType?.name ?? null]),
  );
  const tableFeeLines = tableFee.lines.map((line) => ({
    ...line,
    pricingTypeName: playerNameById.get(line.playerId) ?? session.pricingType?.name ?? null,
  }));
  const foodDrinkItems = session.orders.flatMap((o) =>
    o.items.map((i) => ({
      id: i.id,
      nameEn: i.nameSnapshotEn,
      quantity: i.quantity,
      unitPrice: toNum(i.unitPriceSnapshot),
      lineTotal: toNum(i.unitPriceSnapshot) * i.quantity,
    })),
  );
  const foodDrinkSubtotal = foodDrinkItems.reduce((s, i) => s + i.lineTotal, 0);
  const itemsByCategory = groupItemsByCategory(session.orders);

  // A redeemed FREE_ITEM promotion is a separate gift (§Free item
  // redemptions), and an EXP_BONUS one grants bonus EXP rather than
  // money (§Award EXP as promotion) — neither is a discount on the
  // bill, so neither ever touches the order above or subtracts from the
  // total. Their AppliedDiscount rows still exist (audit trail, benefit
  // redemption linkage, undo) but play no part in this sum.
  const realDiscounts = session.appliedDiscounts.filter(
    (d) => d.promotion?.type !== "FREE_ITEM" && d.promotion?.type !== "EXP_BONUS",
  );
  // A non-stackable promotion and the member's rank discount both occupy
  // the same "one discount" slot on a bill (§Rank discount) — only the
  // bigger of the two ever counts. A manual discount or a stackable
  // promotion isn't competing for that slot at all, and always adds on
  // top regardless of which side wins.
  const nonStackablePromoApplied = realDiscounts.filter(
    (d) => d.promotion && d.promotion.stackable === false,
  );
  const alwaysOnDiscounts = realDiscounts.filter(
    (d) => !(d.promotion && d.promotion.stackable === false),
  );
  const nonStackablePromoTotal = nonStackablePromoApplied.reduce(
    (s, d) => s + toNum(d.amount),
    0,
  );
  const alwaysOnTotal = alwaysOnDiscounts.reduce((s, d) => s + toNum(d.amount), 0);

  const rank = session.member?.rank ?? null;
  const rankDiscountPercent = rank ? toNum(rank.discountPercent) : 0;
  const preRankBase = Math.max(0, tableFee.total + foodDrinkSubtotal - alwaysOnTotal);
  const rankDiscountAmount =
    rank && rankDiscountPercent > 0
      ? computeDiscountAmount({ type: "PERCENTAGE", value: rankDiscountPercent }, preRankBase)
      : 0;
  const rankWins = rankDiscountAmount > 0 && rankDiscountAmount >= nonStackablePromoTotal;
  const rankDiscount =
    rank && rankDiscountPercent > 0
      ? {
          rankName: rank.nameEn,
          icon: rank.icon,
          percent: rankDiscountPercent,
          // Always the raw computed value, whether or not it's currently
          // the winning side — applyPromotion needs the real number to
          // compare a new promotion against, and a caller that only cares
          // about the bill total should key off `applied`, not assume a
          // non-applied rank discount is worth ฿0.
          amount: rankDiscountAmount,
          applied: rankWins,
        }
      : null;

  const checkoutSettings = await getSettings("checkout", client);
  const bill = computeBill({
    tableFeeTotal: tableFee.total,
    foodDrinkSubtotal,
    discounts: [
      ...alwaysOnDiscounts.map((d) => ({
        promotionId: d.promotionId,
        label: d.label,
        amount: toNum(d.amount),
      })),
      ...(rankWins
        ? [
            {
              promotionId: null,
              label: rankDiscountLabel(rank!.nameEn, rankDiscountPercent),
              amount: rankDiscountAmount,
            },
          ]
        : nonStackablePromoApplied.map((d) => ({
            promotionId: d.promotionId,
            label: d.label,
            amount: toNum(d.amount),
          }))),
    ],
    taxEnabled: checkoutSettings.taxEnabled,
    taxPercent: checkoutSettings.taxPercent,
    serviceChargeEnabled: checkoutSettings.serviceChargeEnabled,
    serviceChargePercent: checkoutSettings.serviceChargePercent,
  });

  return {
    tableFee,
    tableFeeLines,
    foodDrinkItems,
    foodDrinkSubtotal,
    itemsByCategory,
    bill,
    checkoutSettings,
    rankDiscount,
  };
}

/**
 * Sums bonus EXP from a session's currently-applied EXP_BONUS promotions
 * (§Award EXP as promotion) — each one's AppliedDiscount.amount holds the
 * raw EXP value it grants (see applyPromotion), same reused-field idea as
 * FREE_ITEM storing the reward item's price there. Used both for the
 * pre-payment preview (getPreview's projectedExp) and the real award at
 * recordPayment, so what staff sees before charging always matches what
 * actually lands on the member's account.
 */
function sumExpBonus(
  appliedDiscounts: { amount: unknown; promotion: { type: string } | null }[],
): number {
  return appliedDiscounts
    .filter((d) => d.promotion?.type === "EXP_BONUS")
    .reduce((sum, d) => sum + Math.round(toNum(d.amount)), 0);
}

/**
 * Splits purchase EXP evenly across every member sharing a table's bill
 * (§shared EXP for many members at a table) — the primary member plus
 * anyone linked as a shared member, same amount each, with any remainder
 * (division doesn't always land evenly) handed to the first few members
 * rather than silently dropped. Returns one entry per member, in the
 * same order they were passed in (primary first).
 */
function splitExpEvenly(totalExp: number, memberCount: number): number[] {
  if (memberCount <= 0) return [];
  const base = Math.floor(totalExp / memberCount);
  const remainder = totalExp - base * memberCount;
  return Array.from({ length: memberCount }, (_, i) => base + (i < remainder ? 1 : 0));
}

function toPromotionConfig(
  p: {
    id: string;
    name: string;
    type: string;
    value: unknown;
    rewardMenuItemId: string | null;
    rewardMenuItem: { basePrice: unknown } | null;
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
  },
  // The table this promotion would apply to, if any — only FREE_PLAYTIME
  // reads this, to resolve its stored hour/session count into a ฿ amount
  // (§Free playtime promotion). Optional since most call sites never
  // touch a FREE_PLAYTIME row anyway.
  opts?: { session: FreePlaytimeSession },
): PromotionConfig {
  return {
    id: p.id,
    name: p.name,
    type: p.type as PromotionConfig["type"],
    // FREE_ITEM ignores the stored `value` entirely — the discount is
    // whatever the reward item currently costs, read live so a later menu
    // price change is honored instead of the price at promotion-creation
    // time. FREE_PLAYTIME is the same idea, against the table's current
    // rate instead of a menu item's price — 0 (never eligible, see
    // isPromotionEligible) when there's no rate to resolve against.
    value:
      p.type === "FREE_ITEM"
        ? toNum(p.rewardMenuItem?.basePrice ?? 0)
        : p.type === "FREE_PLAYTIME"
          ? resolveFreePlaytimeValue(toNum(p.value), p.playtimePlayerCount, opts?.session)
          : toNum(p.value),
    rewardMenuItemId: p.rewardMenuItemId,
    startDate: p.startDate,
    endDate: p.endDate,
    activeDays: (p.activeDays as number[] | null) ?? null,
    startTime: p.startTime,
    endTime: p.endTime,
    minimumSpend: p.minimumSpend == null ? null : Number(p.minimumSpend),
    memberOnly: p.memberOnly,
    stackable: p.stackable,
    active: p.active,
  };
}

interface FreePlaytimeSession {
  pricingType: { model: string; hourlyRate: unknown; fixedPrice: unknown; perPerson: boolean } | null;
  players: unknown[];
}

/**
 * Resolves a FREE_PLAYTIME promotion's stored `value` — hours on an
 * hourly-billed table, whole sessions on a flat-priced one (D&D, say) —
 * into a ฿ amount, using whatever the table is actually billed at right
 * now (§Free playtime promotion), same live-resolution idea as FREE_ITEM's
 * reward price. `playtimePlayerCount` (set per promotion in Back Office —
 * §Free playtime for a specific player count) decides how many players'
 * worth this covers: a specific number, or null for "the whole table" —
 * its actual headcount, whatever that happens to be. Only matters when
 * the table bills per person; a flat whole-table rate (perPerson: false,
 * e.g. a shared D&D table price) has nothing to multiply — it's already
 * one shared charge, so this always resolves against a single unit there.
 * Returns 0 (never eligible, see isPromotionEligible) when there's no
 * session, no pricing type, or no rate/price configured on it.
 */
function resolveFreePlaytimeValue(
  rawValue: number,
  playtimePlayerCount: number | null,
  session: FreePlaytimeSession | undefined,
): number {
  const pt = session?.pricingType;
  if (!pt) return 0;
  const unitPrice =
    pt.model === "HOURLY"
      ? toNum(pt.hourlyRate ?? 0)
      : pt.model === "FIXED"
        ? toNum(pt.fixedPrice ?? 0)
        : 0;
  if (unitPrice <= 0) return 0;
  const multiplier = pt.perPerson ? (playtimePlayerCount ?? Math.max(1, session!.players.length)) : 1;
  return rawValue * unitPrice * multiplier;
}

/** FREE_PLAYTIME discounts the table-fee portion of the bill only, never
 * food/drink (§Free playtime promotion) — every other promotion type
 * keeps applying against the combined bill it already did. */
function discountBaseFor(
  config: Pick<PromotionConfig, "type">,
  combinedBase: number,
  tableFeeBase: number,
): number {
  return config.type === "FREE_PLAYTIME" ? tableFeeBase : combinedBase;
}

/** Feeds the game-based achievement triggers (§36) now that the Game Library exists. */
async function getMemberGameStats(tx: Prisma.TransactionClient, memberId: string) {
  // A play of a since-deleted game (§Delete a game — GameSession.gameId
  // is nullable) still counts toward totalGamesCount, but can't count
  // toward unique-game/category/specific-game triggers since there's no
  // game left to attribute it to.
  const played = await tx.gameSession.findMany({
    where: { memberId },
    include: { game: { select: { categoryId: true } } },
  });
  const withGame = played.filter(
    (p): p is typeof p & { gameId: string } => p.gameId != null,
  );
  const uniqueGameIds = new Set(withGame.map((p) => p.gameId));
  const categories = new Set(
    withGame.map((p) => p.game?.categoryId).filter((c): c is string => !!c),
  );
  const gamePlayCounts: Record<string, number> = {};
  for (const p of withGame) {
    gamePlayCounts[p.gameId] = (gamePlayCounts[p.gameId] ?? 0) + 1;
  }
  return {
    totalGamesCount: played.length,
    uniqueGamesCount: uniqueGameIds.size,
    categoriesPlayedCount: categories.size,
    specificGamesPlayed: Array.from(uniqueGameIds),
    gamePlayCounts,
  };
}

export const checkoutRouter = router({
  getPreview: cashierProcedure
    .input(z.object({ sessionId: z.string() }))
    .query(async ({ ctx, input }) => {
      const session = await loadSessionForCheckout(ctx.prisma, input.sessionId);
      const { tableFeeLines, foodDrinkItems, itemsByCategory, bill, rankDiscount } =
        await computeBreakdown(session);

      const membershipSettings = await getSettings("membership");
      let memberPreview = null;
      let sharedMemberPreviews: {
        id: string;
        adventurerName: string;
        projectedExp: number;
        levelBefore: number;
        levelAfter: number;
        rankBefore: string;
        rankAfter: string;
      }[] = [];
      if (session.member) {
        const eligible = eligibleExpSpending(bill);
        // Purchase EXP is split evenly across the primary member and
        // everyone sharing this table's EXP (§shared EXP for many members
        // at a table) — any EXP_BONUS promotion stays with the primary
        // member alone, same as before this existed, since it was
        // specifically applied against their own eligibility.
        const purchaseExp = expFromSpending(eligible, membershipSettings.bahtPerExp);
        const bonusExp = sumExpBonus(session.appliedDiscounts);
        const splitCount = 1 + session.sharedMembers.length;
        const [primaryShare, ...sharedShares] = splitExpEvenly(purchaseExp, splitCount);
        const projectedExp = primaryShare + bonusExp;
        const ranks = await ctx.prisma.rank.findMany({ orderBy: { order: "asc" } });
        const before = computeProgression(
          session.member.lifetimeExp,
          membershipSettings.expPerLevel,
          ranks,
        );
        const after = computeProgression(
          session.member.lifetimeExp + projectedExp,
          membershipSettings.expPerLevel,
          ranks,
        );
        memberPreview = {
          id: session.member.id,
          adventurerName: session.member.adventurerName,
          projectedExp,
          levelBefore: before.totalLevel,
          levelAfter: after.totalLevel,
          rankBefore: before.rank.nameEn,
          rankAfter: after.rank.nameEn,
        };
        sharedMemberPreviews = session.sharedMembers.map((link, i) => {
          const share = sharedShares[i] ?? 0;
          const sharedBefore = computeProgression(
            link.member.lifetimeExp,
            membershipSettings.expPerLevel,
            ranks,
          );
          const sharedAfter = computeProgression(
            link.member.lifetimeExp + share,
            membershipSettings.expPerLevel,
            ranks,
          );
          return {
            id: link.member.id,
            adventurerName: link.member.adventurerName,
            projectedExp: share,
            levelBefore: sharedBefore.totalLevel,
            levelAfter: sharedAfter.totalLevel,
            rankBefore: sharedBefore.rank.nameEn,
            rankAfter: sharedAfter.rank.nameEn,
          };
        });
      }

      return {
        table: session.table,
        players: session.players.map((p) => ({
          id: p.id,
          label: p.label,
          status: p.status,
        })),
        tableFeeLines,
        // FIXED/PACKAGE pricing isn't billed by elapsed time — the
        // checkout bill shows "All day" instead of a per-player minutes
        // breakdown that wouldn't apply for those (§7).
        pricingModel: session.pricingType?.model ?? "HOURLY",
        foodDrinkItems,
        itemsByCategory,
        appliedDiscounts: [
          ...session.appliedDiscounts.map((d) => ({
            id: d.id,
            promotionId: d.promotionId,
            label: d.label,
            amount: toNum(d.amount),
            appliedByName: d.appliedBy?.name ?? d.appliedByNameSnapshot ?? "Deleted staff",
            // FREE_ITEM's "amount" is the item's own price, offsetting a line
            // that's already in the order at full price — showing "-฿80"
            // next to something labeled "free" reads as a deduction rather
            // than what it actually is, so the bill shows "Free" instead.
            isFreeItem: d.promotion?.type === "FREE_ITEM",
            // Same idea for EXP_BONUS (§Award EXP as promotion) — "amount"
            // there is a raw EXP number, not money, so the bill shows
            // "+X EXP" instead of a ฿ figure.
            isExpBonus: d.promotion?.type === "EXP_BONUS",
            isRankDiscount: false,
          })),
          // The member's rank discount (§Rank discount) isn't a real
          // AppliedDiscount row — it's computed fresh every time from
          // their current rank, not something staff tapped Apply on — so
          // it gets a synthetic id here instead of a real one, and the
          // UI knows (via isRankDiscount) not to offer a remove button
          // for it the way every other line gets.
          ...(rankDiscount?.applied
            ? [
                {
                  id: "rank-discount",
                  promotionId: null,
                  label: rankDiscountLabel(rankDiscount.rankName, rankDiscount.percent),
                  amount: rankDiscount.amount,
                  appliedByName: null,
                  isFreeItem: false,
                  isExpBonus: false,
                  isRankDiscount: true,
                },
              ]
            : []),
        ],
        rankDiscount,
        bill,
        memberPreview,
        sharedMemberPreviews,
        sessionStatus: session.status,
        paymentStatus: session.paymentStatus,
        // A collected reservation deposit isn't auto-credited against the
        // bill (§Reservation deposit reminder) — checkout-client.tsx shows
        // this as a reminder with a "Deduct now" button that prefills the
        // existing manual-discount box, so applying it is still a
        // deliberate staff action, not something that could silently
        // double-apply. Only surfaced once the deposit is actually PAID —
        // nothing to deduct for one still PENDING.
        depositReminder:
          session.reservation?.depositStatus === "PAID" && toNum(session.reservation.depositAmount) > 0
            ? { amount: toNum(session.reservation.depositAmount) }
            : null,
      };
    }),

  applyManualDiscount: permissionProcedure(Permission.APPLY_DISCOUNTS)
    .input(
      z.object({
        sessionId: z.string(),
        type: z.enum(["PERCENTAGE", "FIXED_AMOUNT"]),
        value: z.number().positive(),
        reason: z.string().min(1).max(200),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const session = await loadSessionForCheckout(ctx.prisma, input.sessionId);
      if (session.paymentStatus === "PAID") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Session already paid." });
      }
      const { tableFee, foodDrinkSubtotal, bill } = await computeBreakdown(session);
      // Redeemed free items are already reflected in foodDrinkSubtotal
      // (their line is zeroed directly) and excluded from bill.discountTotal
      // — subtracting bill.discountTotal here doesn't double-count them.
      const base = Math.max(0, tableFee.total + foodDrinkSubtotal - bill.discountTotal);
      const amount = computeDiscountAmount({ type: input.type, value: input.value }, base);
      const label =
        input.type === "PERCENTAGE"
          ? `Manual ${input.value}% off — ${input.reason}`
          : `Manual ฿${input.value.toFixed(2)} off — ${input.reason}`;

      await ctx.prisma.appliedDiscount.create({
        data: {
          sessionId: session.id,
          label,
          amount,
          appliedById: ctx.staff.id,
          appliedByNameSnapshot: ctx.staff.displayName ?? ctx.staff.name,
        },
      });
      await logAudit(ctx.prisma, {
        staffId: ctx.staff.id,
        action: "DISCOUNT_OVERRIDE",
        entityType: "TableSession",
        entityId: session.id,
        newValue: { label, amount },
        reason: input.reason,
      });
      return { ok: true, amount };
    }),

  /**
   * Promotions (§19) a cashier can actually apply to this bill right now —
   * active, in their date/day/time window, member-only respected, minimum
   * spend met — with the discount amount pre-computed so the checkout
   * screen can show "Happy Hour 20% off — save ฿40" instead of just a name.
   * Already-applied promotions are excluded so the same one can't stack
   * with itself.
   */
  listEligiblePromotions: cashierProcedure
    .input(z.object({ sessionId: z.string() }))
    .query(async ({ ctx, input }) => {
      const session = await loadSessionForCheckout(ctx.prisma, input.sessionId);
      const { tableFee, foodDrinkSubtotal, bill } = await computeBreakdown(session);
      const base = Math.max(0, tableFee.total + foodDrinkSubtotal - bill.discountTotal);
      const appliedPromotionIds = new Set(
        session.appliedDiscounts.map((d) => d.promotionId).filter((id): id is string => !!id),
      );
      // The linked member's own earned rewards (§Benefits) — whether from
      // unlocking an achievement or a direct grant (§Direct benefit grants,
      // e.g. a birthday reward), an AVAILABLE BenefitRedemption points
      // straight at the Promotion it grants. Those apply regardless of the
      // promotion's own date/day/spend window — "I earned this" is its own
      // eligibility, not "it happens to be Tuesday."
      const earnedPromotionIds = session.member
        ? new Set(
            (
              await ctx.prisma.benefitRedemption.findMany({
                // expiresAt is set at grant time (benefits.grant) but was
                // never actually checked anywhere — an AVAILABLE reward
                // stayed redeemable forever regardless of its own expiry
                // date (§Benefit expiry enforcement).
                where: {
                  status: "AVAILABLE",
                  memberId: session.member.id,
                  OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
                },
                select: { promotionId: true },
              })
            )
              .map((r) => r.promotionId)
              // A redemption whose promotion has since been force-deleted
              // (§Promotion delete) has nothing left here to match against
              // — it just drops out of this auto-apply picker and has to
              // be honored manually via benefits.redeem instead, using its
              // own snapshot as the record of what was promised.
              .filter((id): id is string => !!id),
          )
        : new Set<string>();

      // A promotion a member actually earned (§Benefits) has to be
      // fetchable even if it's since gone inactive for general use —
      // staff turning off a promotion's everyday availability shouldn't
      // also take away a reward someone already unlocked. Only the
      // active ones show for everyone else.
      const promotions = await ctx.prisma.promotion.findMany({
        where: {
          OR: [
            { active: true },
            ...(earnedPromotionIds.size > 0
              ? [{ id: { in: Array.from(earnedPromotionIds) } }]
              : []),
          ],
        },
        include: { rewardMenuItem: { select: { basePrice: true, nameEn: true } } },
      });
      const now = new Date();
      return promotions
        // Stackable (§Stackable promotions) stays eligible for another
        // tap even after already being applied once.
        .filter((p) => p.stackable || !appliedPromotionIds.has(p.id))
        .map((p) => toPromotionConfig(p, { session }))
        .filter(
          (p) =>
            earnedPromotionIds.has(p.id) ||
            isPromotionEligible(p, {
              now,
              hasMember: !!session.member,
              currentSpend: base,
            }),
        )
        .map((p) => {
          const source = promotions.find((raw) => raw.id === p.id);
          return {
            id: p.id,
            name: p.name,
            type: p.type,
            value: p.value,
            stackable: p.stackable,
            memberOnly: p.memberOnly,
            rewardMenuItemName: source?.rewardMenuItem?.nameEn ?? null,
            previewAmount: computeDiscountAmount(p, discountBaseFor(p, base, tableFee.total)),
            // Flags this row as the member's own earned reward rather than
            // a normally-eligible promotion — checkout-client.tsx tags it
            // "🎁 Your reward" so it doesn't read as an ordinary discount.
            earnedViaBenefit: earnedPromotionIds.has(p.id),
          };
        });
    }),

  applyPromotion: permissionProcedure(Permission.APPLY_DISCOUNTS)
    .input(z.object({ sessionId: z.string(), promotionId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const session = await loadSessionForCheckout(ctx.prisma, input.sessionId);
      if (session.paymentStatus === "PAID") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Session already paid." });
      }
      const promotion = await ctx.prisma.promotion.findUnique({
        where: { id: input.promotionId },
        include: { rewardMenuItem: { select: { basePrice: true, nameEn: true } } },
      });
      if (!promotion) throw new TRPCError({ code: "NOT_FOUND" });
      // Stackable (Back Office → Promotions) means exactly this — apply
      // the same promotion more than once to one bill, e.g. a second
      // "Free Potion" on top of one already redeemed. Everything else
      // stays capped at once per bill.
      if (!promotion.stackable && session.appliedDiscounts.some((d) => d.promotionId === promotion.id)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Already applied." });
      }

      const { tableFee, foodDrinkSubtotal, bill, rankDiscount } = await computeBreakdown(session);
      const base = Math.max(0, tableFee.total + foodDrinkSubtotal - bill.discountTotal);
      const config = toPromotionConfig(promotion, { session });
      const discountBase = discountBaseFor(config, base, tableFee.total);
      // A non-stackable promotion competes with the member's rank discount
      // for the same "one discount" slot (§Rank discount) — applying one
      // that's smaller than what their rank already covers wouldn't move
      // the total at all, so it's refused up front rather than silently
      // doing nothing (which would look like a bug, not a rule). FREE_ITEM/
      // EXP_BONUS aren't part of this at all — neither is a ฿ discount on
      // the bill to begin with.
      if (
        !promotion.stackable &&
        config.type !== "FREE_ITEM" &&
        config.type !== "EXP_BONUS" &&
        rankDiscount &&
        rankDiscount.amount >= computeDiscountAmount(config, discountBase)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${rankDiscount.rankName} rank already gives ${session.member!.adventurerName} a bigger discount (${rankDiscount.percent}% off) than "${promotion.name}" would — no need to apply it.`,
        });
      }
      // A member's own earned reward (§Benefits) bypasses the normal
      // eligibility check entirely — same reasoning as
      // listEligiblePromotions above. Only look this up if a member is
      // actually linked; findFirst on a null memberId would just be an
      // expensive way to find nothing.
      const earnedRedemption = session.member
        ? await ctx.prisma.benefitRedemption.findFirst({
            // Re-check expiry server-side too (§Benefit expiry
            // enforcement) — a stale client-side eligible list is exactly
            // the kind of thing this apply step already re-verifies below.
            where: {
              status: "AVAILABLE",
              memberId: session.member.id,
              promotionId: promotion.id,
              OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
            },
          })
        : null;
      // Re-check eligibility server-side rather than trusting the client's
      // stale preview — a promotion's window or minimum spend may have
      // moved between the preview query and this click.
      if (
        !earnedRedemption &&
        !isPromotionEligible(config, {
          now: new Date(),
          hasMember: !!session.member,
          currentSpend: base,
        })
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `"${promotion.name}" isn't eligible for this bill right now.`,
        });
      }
      // FREE_ITEM and EXP_BONUS are both a separate gift, not a discount
      // on the bill (see computeBreakdown) — `amount` here is purely a
      // record of what was given away (the item's price, or the raw EXP
      // amount), not clamped against whatever happens to be left of the
      // bill right now.
      const amount =
        config.type === "FREE_ITEM" || config.type === "EXP_BONUS"
          ? config.value
          : computeDiscountAmount(config, discountBase);
      const label =
        promotion.type === "FREE_ITEM" && promotion.rewardMenuItem
          ? `${promotion.name} (free: ${promotion.rewardMenuItem.nameEn})`
          : promotion.type === "EXP_BONUS"
            ? `${promotion.name} (+${config.value} EXP)`
            : promotion.type === "FREE_PLAYTIME"
              ? `${promotion.name} (${toNum(promotion.value)} free)`
              : promotion.name;

      // One transaction — an earned reward is marked USED in the same
      // write as the discount that redeems it. These used to be two
      // separate calls: if the redemption update failed (or the request
      // dropped) after the discount already landed, the member kept an
      // AVAILABLE reward they'd already spent and could redeem it again
      // on the next bill (§Benefit redemption atomicity).
      await ctx.prisma.$transaction(async (tx) => {
        await tx.appliedDiscount.create({
          data: {
            sessionId: session.id,
            promotionId: promotion.id,
            label,
            amount,
            appliedById: ctx.staff.id,
            appliedByNameSnapshot: ctx.staff.displayName ?? ctx.staff.name,
            // Links this discount back to the specific reward it redeemed
            // (§Benefits) — the Adventurer Profile's Benefits section reads
            // this to show "Redeemed" instead of leaving it AVAILABLE forever.
            benefitRedemptionId: earnedRedemption?.id,
          },
        });
        if (earnedRedemption) {
          await tx.benefitRedemption.update({
            where: { id: earnedRedemption.id },
            data: {
              status: "USED",
              usedAt: new Date(),
              usedById: ctx.staff.id,
              relatedSessionId: session.id,
            },
          });
        }
        await logAudit(tx, {
          staffId: ctx.staff.id,
          action: "PROMOTION_APPLIED",
          entityType: "TableSession",
          entityId: session.id,
          newValue: { promotionId: promotion.id, label, amount },
        });
      });
      return { ok: true, amount };
    }),

  /**
   * Every active promotion, regardless of current eligibility — feeds the
   * manual "Apply discount" picker's promotion mode (distinct from
   * listEligiblePromotions' auto-eligible one-tap list above). Lets a
   * cashier apply a promotion a manager has verbally approved outside its
   * normal window/minimum-spend/day — applyPromotionOverride below is the
   * matching mutation, and it requires a reason precisely because it
   * bypasses those checks.
   *
   * Also includes the linked member's own earned-but-currently-inactive
   * promotions (same reasoning as listEligiblePromotions above) — without
   * this, a promotion staff turned off after someone already earned it
   * would silently vanish from the picker entirely, with no way to
   * redeem an already-earned reward at all.
   */
  listAllPromotions: permissionProcedure(Permission.APPLY_DISCOUNTS)
    .input(z.object({ sessionId: z.string() }))
    .query(async ({ ctx, input }) => {
      const session = await ctx.prisma.tableSession.findUnique({
        where: { id: input.sessionId },
        select: { memberId: true },
      });
      const earnedPromotionIds = new Set(
        session?.memberId
          ? (
              await ctx.prisma.benefitRedemption.findMany({
                // See listEligiblePromotions' own comment — expiresAt was
                // stored but never checked (§Benefit expiry enforcement).
                where: {
                  status: "AVAILABLE",
                  memberId: session.memberId,
                  OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
                },
                select: { promotionId: true },
              })
            )
              .map((r) => r.promotionId)
              // See listEligiblePromotions' own comment — a since-deleted
              // promotion's redemption just drops out of this picker.
              .filter((id): id is string => !!id)
          : [],
      );
      const promotions = await ctx.prisma.promotion.findMany({
        where: {
          OR: [
            { active: true },
            ...(earnedPromotionIds.size > 0 ? [{ id: { in: Array.from(earnedPromotionIds) } }] : []),
          ],
        },
        orderBy: { name: "asc" },
        include: { rewardMenuItem: { select: { nameEn: true } } },
      });
      return promotions.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type as "PERCENTAGE" | "FIXED_AMOUNT" | "FREE_ITEM" | "EXP_BONUS" | "FREE_PLAYTIME",
        // Raw stored value — for FREE_PLAYTIME this is hours, not money
        // (see toPromotionConfig for where that's resolved to a ฿ amount
        // instead). promotion-picker.tsx's own label reads it as hours.
        value: toNum(p.value),
        rewardMenuItemName: p.rewardMenuItem?.nameEn ?? null,
        stackable: p.stackable,
        // Flags a member's own earned-and-unredeemed reward, same as
        // listEligiblePromotions above — the picker uses this to keep
        // "Your rewards" visually separate from ordinary promotions
        // instead of interleaving them in one alphabetical list.
        earnedViaBenefit: earnedPromotionIds.has(p.id),
      }));
    }),

  /**
   * A session's currently applied discounts on their own, independent of
   * the full checkout preview (getPreview needs settings/tax/service-charge
   * context a plain table page doesn't have) — powers PromotionPicker
   * wherever it's dropped in, including the table page before checkout
   * (§Table-page promotions), not just the Checkout screen itself.
   */
  listAppliedDiscounts: cashierProcedure
    .input(z.object({ sessionId: z.string() }))
    .query(async ({ ctx, input }) => {
      // Loads the full session (rather than a bare AppliedDiscount query)
      // so the member's rank discount (§Rank discount) can be resolved
      // and shown here too — this feeds the table page's own promotion
      // picker, before checkout ever loads getPreview, so a member's
      // automatic rank discount should be visible there too, not just at
      // Checkout.
      const session = await loadSessionForCheckout(ctx.prisma, input.sessionId);
      const { rankDiscount } = await computeBreakdown(session);
      return [
        ...session.appliedDiscounts.map((d) => ({
          id: d.id,
          promotionId: d.promotionId,
          label: d.label,
          amount: toNum(d.amount),
          appliedByName: d.appliedBy?.name ?? d.appliedByNameSnapshot ?? "Deleted staff",
          isFreeItem: d.promotion?.type === "FREE_ITEM",
          isExpBonus: d.promotion?.type === "EXP_BONUS",
          isRankDiscount: false,
        })),
        // See getPreview's own comment — synthetic, not a real
        // AppliedDiscount row, so no remove button for it.
        ...(rankDiscount?.applied
          ? [
              {
                id: "rank-discount",
                promotionId: null,
                label: rankDiscountLabel(rankDiscount.rankName, rankDiscount.percent),
                amount: rankDiscount.amount,
                appliedByName: null,
                isFreeItem: false,
                isExpBonus: false,
                isRankDiscount: true,
              },
            ]
          : []),
      ];
    }),

  /**
   * Manually apply a specific Back Office promotion with a required reason,
   * skipping the date/day/time/minimum-spend/member-only eligibility
   * checks listEligiblePromotions/applyPromotion enforce — this is the
   * override path for "manager approved Happy Hour early" type cases.
   * Three checks still apply regardless: FREE_ITEM's (you can't give away
   * an item that isn't actually in the order, override or not),
   * EXP_BONUS's (§Award EXP as promotion — there has to be a member on
   * the session to credit, override or not), and the rank-discount
   * comparison (§Rank discount — applying a promotion smaller than what
   * the member's rank already covers wouldn't move the total at all,
   * override or not). None of these three are a "when/how much" judgment
   * call a manager could reasonably waive — they're just facts about
   * whether applying this would do anything. Unlike applyManualDiscount's
   * free-typed amount, this always links back to a real Promotion row
   * (promotionId on the resulting AppliedDiscount) so it's traceable to
   * what was actually approved.
   */
  applyPromotionOverride: permissionProcedure(Permission.APPLY_DISCOUNTS)
    .input(
      z.object({
        sessionId: z.string(),
        promotionId: z.string(),
        reason: z.string().min(1).max(300),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const session = await loadSessionForCheckout(ctx.prisma, input.sessionId);
      if (session.paymentStatus === "PAID") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Session already paid." });
      }
      const promotion = await ctx.prisma.promotion.findUnique({
        where: { id: input.promotionId },
        include: { rewardMenuItem: { select: { basePrice: true, nameEn: true } } },
      });
      if (!promotion || !promotion.active) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Not a valid active promotion." });
      }
      // See applyPromotion's own comment — Stackable is what lets the
      // same promotion apply more than once to one bill.
      if (!promotion.stackable && session.appliedDiscounts.some((d) => d.promotionId === promotion.id)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Already applied." });
      }

      if (promotion.type === "EXP_BONUS" && !session.member) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This table has no member linked — link one first to award EXP.",
        });
      }

      const { tableFee, foodDrinkSubtotal, bill, rankDiscount } = await computeBreakdown(session);
      const base = Math.max(0, tableFee.total + foodDrinkSubtotal - bill.discountTotal);
      const config = toPromotionConfig(promotion, { session });
      const discountBase = discountBaseFor(config, base, tableFee.total);

      // See applyPromotion's own comment — a non-stackable promotion
      // smaller than what the member's rank already covers is refused
      // even here.
      if (
        !promotion.stackable &&
        config.type !== "FREE_ITEM" &&
        config.type !== "EXP_BONUS" &&
        rankDiscount &&
        rankDiscount.amount >= computeDiscountAmount(config, discountBase)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${rankDiscount.rankName} rank already gives ${session.member!.adventurerName} a bigger discount (${rankDiscount.percent}% off) than "${promotion.name}" would — no need to apply it.`,
        });
      }

      // See applyPromotion's own comment — FREE_ITEM and EXP_BONUS are
      // both a separate gift, not a discount on the bill, so amount here
      // is just the item's price / the raw EXP amount, and there's no
      // "was it actually ordered" check for FREE_ITEM (it doesn't need to
      // have been).
      const amount =
        config.type === "FREE_ITEM" || config.type === "EXP_BONUS"
          ? config.value
          : computeDiscountAmount(config, discountBase);
      const baseLabel =
        promotion.type === "FREE_ITEM" && promotion.rewardMenuItem
          ? `${promotion.name} (free: ${promotion.rewardMenuItem.nameEn})`
          : promotion.type === "EXP_BONUS"
            ? `${promotion.name} (+${config.value} EXP)`
            : promotion.type === "FREE_PLAYTIME"
              ? `${promotion.name} (${toNum(promotion.value)} free)`
              : promotion.name;
      const label = `${baseLabel} — override: ${input.reason}`;

      await ctx.prisma.appliedDiscount.create({
        data: {
          sessionId: session.id,
          promotionId: promotion.id,
          label,
          amount,
          appliedById: ctx.staff.id,
          appliedByNameSnapshot: ctx.staff.displayName ?? ctx.staff.name,
        },
      });
      await logAudit(ctx.prisma, {
        staffId: ctx.staff.id,
        action: "PROMOTION_APPLIED",
        entityType: "TableSession",
        entityId: session.id,
        newValue: { promotionId: promotion.id, label, amount, override: true },
        reason: input.reason,
      });
      return { ok: true, amount };
    }),

  removeDiscount: permissionProcedure(Permission.APPLY_DISCOUNTS)
    .input(z.object({ discountId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.prisma.$transaction(async (tx) => {
        const discount = await tx.appliedDiscount.findUnique({
          where: { id: input.discountId },
          include: { session: { select: { id: true, paymentStatus: true } } },
        });
        if (!discount) throw new TRPCError({ code: "NOT_FOUND" });
        // Same guard every other discount mutation on this bill enforces
        // (applyPromotion/applyPromotionOverride/applyManualDiscount) — a
        // paid bill's discounts are locked in, matching its stored bill
        // snapshot. Without this, a discount could be deleted off an
        // already-checked-out bill: the receipt/discountTotal snapshot
        // would still show the original figure while the AppliedDiscount
        // row (and anything reading it, like the promotion-usage report)
        // silently disagreed.
        if (discount.session.paymentStatus === "PAID") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Session already paid." });
        }

        await tx.appliedDiscount.delete({ where: { id: input.discountId } });
        // Removing an earned reward gives it back, same reasoning as
        // voidSession (sessions.ts) — it was marked USED the moment it
        // was applied, before payment, so taking it back off the bill
        // should undo that too, not leave it stuck redeemed for nothing.
        if (discount.benefitRedemptionId) {
          await tx.benefitRedemption.update({
            where: { id: discount.benefitRedemptionId },
            data: { status: "AVAILABLE", usedAt: null, usedById: null, relatedSessionId: null },
          });
        }
        await logAudit(tx, {
          staffId: ctx.staff.id,
          action: "DISCOUNT_REMOVED",
          entityType: "TableSession",
          entityId: discount.session.id,
          previousValue: {
            promotionId: discount.promotionId,
            label: discount.label,
            amount: toNum(discount.amount),
          },
        });
        return { ok: true };
      });
    }),

  recordPayment: cashierProcedure
    .input(
      z.object({
        sessionId: z.string(),
        // No .min(1) — a bill fully wiped out by a 100%-off promotion/
        // discount has a ฿0 total and nothing left to actually pay, so
        // checkout-client.tsx sends an empty array for it (every payment
        // row's amount is clamped to the remaining balance, which is
        // ฿0, then filtered out as not worth recording). The paidTotal
        // vs bill.total check below still enforces correctness for any
        // non-zero bill — an empty array only ever passes it when the
        // total genuinely is ฿0.
        payments: z.array(
          z.object({
            // A Back Office-managed PaymentMethod id (§Payment methods —
            // manage your own), not a fixed enum value anymore.
            methodId: z.string(),
            amount: z.number().positive(),
            reference: z.string().optional(),
            // Cash-like methods only (countsAsCash) — what the customer
            // actually handed over (checkout-client.tsx's change-due
            // calculator). Never part of the money actually owed/recorded
            // (`amount` already is that, and the drawer only ever nets
            // `amount` either way — the ฿100-in/฿40-change split isn't a
            // separate financial fact anything else needs) — carried
            // through only so the receipt can show what was tendered and
            // the change given.
            cashReceived: z.number().positive().optional(),
          }),
        ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return ctx.prisma.$transaction(async (tx) => {
        const session = await loadSessionForCheckout(tx, input.sessionId);
        if (session.paymentStatus === "PAID") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Already paid." });
        }
        if (
          !["READY_FOR_CHECKOUT", "OPEN", "PAUSED", "CHECKOUT_IN_PROGRESS"].includes(
            session.status,
          )
        ) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Session cannot be paid." });
        }

        const openShift = await tx.shift.findFirst({ where: { status: "OPEN" } });
        if (!openShift) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Open a shift before taking payment.",
          });
        }

        const {
          tableFee,
          tableFeeLines,
          foodDrinkItems,
          foodDrinkSubtotal,
          itemsByCategory,
          bill,
          rankDiscount,
        } = await computeBreakdown(session, tx);
        const paidTotal = input.payments.reduce((s, p) => s + p.amount, 0);
        if (Math.abs(paidTotal - bill.total) > 0.5) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Payment total ฿${paidTotal.toFixed(2)} doesn't match bill total ฿${bill.total.toFixed(2)}.`,
          });
        }

        // Every payment row's method resolved up front — both to reject
        // an id that doesn't exist, and to freeze each one's display name
        // into methodNameSnapshot (§45) so a method renamed or force-
        // deleted later doesn't change what this bill's receipt/reports
        // show.
        const methodIds = [...new Set(input.payments.map((p) => p.methodId))];
        const methods = await tx.paymentMethod.findMany({ where: { id: { in: methodIds } } });
        const methodById = new Map(methods.map((m) => [m.id, m]));
        for (const id of methodIds) {
          if (!methodById.has(id)) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown payment method." });
          }
        }

        // One round trip for every payment row instead of N sequential
        // ones — each interactive transaction only gets a few seconds
        // (§getSettings) before Postgres/Prisma calls it expired, so every
        // avoidable round trip here matters.
        await tx.payment.createMany({
          data: input.payments.map((p) => ({
            sessionId: session.id,
            shiftId: openShift.id,
            amount: p.amount,
            methodId: p.methodId,
            methodNameSnapshot: methodById.get(p.methodId)!.name,
            reference: p.reference,
            staffId: ctx.staff.id,
            staffNameSnapshot: ctx.staff.displayName ?? ctx.staff.name,
          })),
        });

        // ── Member EXP / progression (§53, §shared EXP for many members
        // at a table) ────────────────────────────────────────────────
        let expSummary: {
          expAwarded: number;
          lifetimeExpAfter: number;
          levelBefore: number;
          levelAfter: number;
          rankBefore: string;
          rankAfter: string;
          rankIconAfter: string | null;
        } | null = null;
        let sharedExpSummaries: {
          adventurerName: string;
          expAwarded: number;
          lifetimeExpAfter: number;
          levelAfter: number;
          rankAfter: string;
          rankIconAfter: string | null;
        }[] = [];
        let unlockedAchievements: { nameEn: string }[] = [];
        // Bill-wide total across every member who shared in it (session's
        // own DB column + reports), distinct from expSummary.expAwarded
        // which is just the primary member's own share for display.
        let billTotalExpAwarded = 0;

        if (session.member) {
          const membershipSettings = await getSettings("membership", tx);
          const eligible = eligibleExpSpending(bill);
          const totalPurchaseExp = expFromSpending(eligible, membershipSettings.bahtPerExp);
          // Purchase EXP is split evenly across the primary member and
          // everyone sharing this table's EXP — any EXP_BONUS promotion
          // stays with the primary member alone, since it was applied
          // specifically against their own eligibility, not the table's.
          const splitCount = 1 + session.sharedMembers.length;
          const [primaryPurchaseExp, ...sharedPurchaseExps] = splitExpEvenly(
            totalPurchaseExp,
            splitCount,
          );
          // EXP_BONUS promotions applied to this session (§Award EXP as
          // promotion) — each is its own separate grant, recorded as its
          // own ExpHistory row (reason BONUS, noting which promotion) so
          // the audit trail shows exactly what came from a purchase versus
          // what came from a promotion, rather than one lump PURCHASE sum.
          const expBonusDiscounts = session.appliedDiscounts.filter(
            (d) => d.promotion?.type === "EXP_BONUS",
          );
          const bonusExp = sumExpBonus(session.appliedDiscounts);
          const primaryExpAwarded = primaryPurchaseExp + bonusExp;
          // Total across every member who shares in this bill's EXP — what
          // session.expAwarded stores (distinct from expSummary.expAwarded
          // below, which is the primary member's own share for display).
          // refundSession reverses EXP member-by-member via their own
          // ExpHistory rows, not from this total.
          billTotalExpAwarded = totalPurchaseExp + bonusExp;
          const ranks = await tx.rank.findMany({ orderBy: { order: "asc" } });
          const before = computeProgression(
            session.member.lifetimeExp,
            membershipSettings.expPerLevel,
            ranks,
          );
          const newLifetimeExp = session.member.lifetimeExp + primaryExpAwarded;
          const after = computeProgression(
            newLifetimeExp,
            membershipSettings.expPerLevel,
            ranks,
          );

          await tx.member.update({
            where: { id: session.member.id },
            data: {
              lifetimeExp: newLifetimeExp,
              lifetimeSpending: { increment: eligible },
              visits: { increment: 1 },
              lastVisit: new Date(),
              rankId: after.rank.id,
            },
          });
          // Running total across every row below — each one's
          // lifetimeExpAfter reflects the member's balance right after
          // that specific grant, in the order they're applied, same as
          // any other multi-step ledger.
          let runningExp = session.member.lifetimeExp;
          runningExp += primaryPurchaseExp;
          await tx.expHistory.create({
            data: {
              memberId: session.member.id,
              sessionId: session.id,
              amount: primaryPurchaseExp,
              reason: "PURCHASE",
              staffId: ctx.staff.id,
              lifetimeExpAfter: runningExp,
            },
          });
          for (const d of expBonusDiscounts) {
            const bonusAmount = Math.round(toNum(d.amount));
            runningExp += bonusAmount;
            await tx.expHistory.create({
              data: {
                memberId: session.member.id,
                sessionId: session.id,
                amount: bonusAmount,
                reason: "BONUS",
                note: d.label,
                staffId: ctx.staff.id,
                lifetimeExpAfter: runningExp,
              },
            });
          }

          expSummary = {
            expAwarded: primaryExpAwarded,
            lifetimeExpAfter: newLifetimeExp,
            levelBefore: before.totalLevel,
            levelAfter: after.totalLevel,
            rankBefore: before.rank.nameEn,
            rankAfter: after.rank.nameEn,
            rankIconAfter: after.rank.icon,
          };

          // Each shared member just earns their split of the purchase EXP
          // — no lifetimeSpending/visits/achievements changes, those stay
          // scoped to the primary member (see TableSessionMember's doc
          // comment).
          sharedExpSummaries = await Promise.all(
            session.sharedMembers.map(async (link, i) => {
              const share = sharedPurchaseExps[i] ?? 0;
              const sharedNewLifetimeExp = link.member.lifetimeExp + share;
              const sharedAfter = computeProgression(
                sharedNewLifetimeExp,
                membershipSettings.expPerLevel,
                ranks,
              );
              await tx.member.update({
                where: { id: link.member.id },
                data: { lifetimeExp: sharedNewLifetimeExp, rankId: sharedAfter.rank.id },
              });
              await tx.expHistory.create({
                data: {
                  memberId: link.member.id,
                  sessionId: session.id,
                  amount: share,
                  reason: "PURCHASE",
                  note: `Shared from ${session.member!.adventurerName}'s table`,
                  staffId: ctx.staff.id,
                  lifetimeExpAfter: sharedNewLifetimeExp,
                },
              });
              return {
                adventurerName: link.member.adventurerName,
                expAwarded: share,
                lifetimeExpAfter: sharedNewLifetimeExp,
                levelAfter: sharedAfter.totalLevel,
                rankAfter: sharedAfter.rank.nameEn,
                rankIconAfter: sharedAfter.rank.icon,
              };
            }),
          );

          // ── Automatic achievements (§30, §53) ─────────────────────────
          const [catalog, unlocked, gameStats] = await Promise.all([
            tx.achievement.findMany({
              where: { type: "AUTOMATIC", active: true },
              include: { promotion: { include: { rewardMenuItem: { select: { nameEn: true } } } } },
            }),
            tx.memberAchievement.findMany({ where: { memberId: session.member.id } }),
            getMemberGameStats(tx, session.member.id),
          ]);
          const newlyUnlocked = evaluateNewlyUnlocked(
            catalog as unknown as AchievementDef[],
            new Set(unlocked.map((u) => u.achievementId)),
            {
              visits: session.member.visits + 1,
              totalLevel: after.totalLevel,
              rankOrder: after.rank.order,
              lifetimeSpending: toNum(session.member.lifetimeSpending) + eligible,
              classId: session.member.classId,
              ...gameStats,
            },
          );
          // Each achievement's memberAchievement -> benefitRedemption pair
          // has to stay sequential (the redemption needs the row it just
          // created), but different achievements unlocking on the same
          // bill don't depend on each other — run those in parallel
          // rather than one at a time.
          await Promise.all(
            newlyUnlocked.map(async (achievement) => {
              const ma = await tx.memberAchievement.create({
                data: {
                  memberId: session.member!.id,
                  achievementId: achievement.id,
                  sessionId: session.id,
                },
              });
              const { promotionId, promotion, hasReward } = achievement as unknown as {
                promotionId: string | null;
                promotion: Parameters<typeof snapshotPromotion>[0] | null;
                hasReward: boolean;
              };
              // hasReward with no promotion actually picked shouldn't happen
              // (the achievement editor requires one), but guard it anyway
              // rather than create a redemption pointing at nothing.
              if (hasReward && promotionId && promotion) {
                await tx.benefitRedemption.create({
                  data: {
                    memberId: session.member!.id,
                    memberAchievementId: ma.id,
                    promotionId,
                    ...snapshotPromotion(promotion),
                  },
                });
              }
            }),
          );
          unlockedAchievements = newlyUnlocked.map((a) => ({
            nameEn: (a as unknown as { nameEn: string }).nameEn,
          }));
        }

        const receiptNumber = `WR-${Date.now().toString(36).toUpperCase()}-${nanoid(4).toUpperCase()}`;
        const snapshot = {
          receiptNumber,
          table: { code: session.table.code, name: session.table.name },
          players: session.players.length,
          tableFeeLines,
          // FIXED/PACKAGE pricing isn't billed by elapsed time — the
          // printed/stored receipt shows "All day" instead of a per-player
          // minutes breakdown that wouldn't apply for those (§7).
          pricingModel: session.pricingType?.model ?? "HOURLY",
          foodDrinkItems,
          foodDrinkSubtotal,
          itemsByCategory,
          discounts: [
            ...session.appliedDiscounts.map((d) => ({
              label: d.label,
              amount: toNum(d.amount),
              isFreeItem: d.promotion?.type === "FREE_ITEM",
              isExpBonus: d.promotion?.type === "EXP_BONUS",
            })),
            // See getPreview's own comment — the rank discount (§Rank
            // discount) isn't a real AppliedDiscount row, so it's folded
            // into the receipt's own snapshot here instead, same as
            // every other line on a paid bill: frozen at the moment of
            // payment, independent of whatever the member's rank does
            // later.
            ...(rankDiscount?.applied
              ? [
                  {
                    label: rankDiscountLabel(rankDiscount.rankName, rankDiscount.percent),
                    amount: rankDiscount.amount,
                    isFreeItem: false,
                    isExpBonus: false,
                  },
                ]
              : []),
          ],
          bill,
          payments: input.payments.map((p) => ({
            // The method's display name at payment time (§45), not its
            // raw code — a custom method (e.g. "Line Man") reads fine
            // here where the old fixed enum's ALL_CAPS codes never would
            // have.
            method: methodById.get(p.methodId)!.name,
            amount: p.amount,
            cashReceived: p.cashReceived,
            change: p.cashReceived != null ? p.cashReceived - p.amount : undefined,
          })),
          // Member details (§Receipt member details) — a self-contained
          // snapshot of who this bill belonged to and where they stood
          // right after it, same §45 reasoning as everything else in
          // here: frozen at payment time, never re-derived later from
          // whatever the member's live record happens to say by then.
          member: session.member
            ? {
                adventurerName: session.member.adventurerName,
                memberCode: session.member.memberCode,
                classNameEn: session.member.class?.nameEn ?? null,
                classIcon: session.member.class?.icon ?? null,
              }
            : null,
          expAwarded: expSummary?.expAwarded ?? 0,
          lifetimeExpAfter: expSummary?.lifetimeExpAfter ?? null,
          levelAfter: expSummary?.levelAfter ?? null,
          rankNameAfter: expSummary?.rankAfter ?? null,
          rankIconAfter: expSummary?.rankIconAfter ?? null,
          sharedExpSummaries,
          unlockedAchievements,
          staff: ctx.staff.name,
          closedAt: new Date().toISOString(),
        };
        // Round-trip through JSON so the Prisma Json column type-checks
        // cleanly against our (structurally identical but nominally typed)
        // domain interfaces.
        const snapshotJson = JSON.parse(JSON.stringify(snapshot));

        await tx.receipt.create({
          data: {
            sessionId: session.id,
            receiptNumber,
            snapshot: snapshotJson,
          },
        });

        await tx.tableSession.update({
          where: { id: session.id },
          data: {
            status: "CLOSED",
            paymentStatus: "PAID",
            endTime: new Date(),
            closedById: ctx.staff.id,
            subtotalTableFee: tableFee.total,
            subtotalFoodDrink: foodDrinkSubtotal,
            discountTotal: bill.discountTotal,
            taxAmount: bill.taxAmount,
            serviceChargeAmount: bill.serviceChargeAmount,
            totalAmount: bill.total,
            expAwarded: billTotalExpAwarded,
            billSnapshot: snapshotJson,
          },
        });

        // A physical table needs cleaning before its next guest, so it goes
        // CLEANING and stays in the floor-plan grid. A Quick Sale table
        // (walk-in/delivery/split — §Quick Sale) has no physical seat to
        // clean and is never reused under the same row — retire it
        // (CLOSED + inactive) so it drops off the Quick Sale list on its
        // own instead of needing a separate "close" action.
        await tx.restaurantTable.update({
          where: { id: session.tableId },
          data:
            session.table.kind === "STANDARD"
              ? { status: "CLEANING" }
              : { status: "CLOSED", active: false },
        });

        return { receiptNumber, bill, expSummary, sharedExpSummaries, unlockedAchievements, snapshot };
      });
    }),

  // Only ever meaningful for a physical (STANDARD) table coming back from
  // CLEANING — a Quick Sale table is retired (inactive) at checkout above
  // and never cycles back to AVAILABLE, so this is a no-op for those.
  markTableAvailable: permissionProcedure(Permission.MANAGE_TABLES)
    .input(z.object({ tableId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.prisma.restaurantTable.updateMany({
        where: { id: input.tableId, kind: "STANDARD" },
        data: { status: "AVAILABLE" },
      });
      return { ok: true };
    }),
});
