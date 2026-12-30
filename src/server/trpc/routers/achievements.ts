import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, staffProcedure, permissionProcedure } from "../trpc";
import { Permission } from "@/server/rbac/permissions";
import { logAudit } from "@/server/audit";
import { toNum } from "@/lib/decimal";
import { snapshotPromotion } from "@/server/benefit-snapshot";

const categoryEnum = z.enum([
  "VISITS",
  "GAMES",
  "SPENDING",
  "LEVEL",
  "RANK",
  "EVENTS",
  "SOCIAL",
  "SECRET",
  "SPECIAL",
]);
const typeEnum = z.enum(["AUTOMATIC", "MANUAL"]);
const triggerTypeEnum = z.enum([
  "VISIT_COUNT",
  "RANK_REACHED",
  "LEVEL_REACHED",
  "CLASS_LEVEL_REACHED",
  "UNIQUE_GAMES_COUNT",
  "CATEGORY_GAMES_COUNT",
  "CATEGORIES_PLAYED_COUNT",
  "SPECIFIC_GAME_PLAYED",
  "SPECIFIC_GAME_PLAY_COUNT",
  "TOTAL_GAMES_COUNT",
  "LIFETIME_SPEND",
  "CUSTOM",
]);
const manage = () => permissionProcedure(Permission.MANAGE_SETTINGS);

export const achievementsRouter = router({
  list: staffProcedure.query(async ({ ctx }) => {
    const achievements = await ctx.prisma.achievement.findMany({
      orderBy: { createdAt: "asc" },
      include: { promotion: { include: { rewardMenuItem: { select: { nameEn: true } } } } },
    });
    // Decimal doesn't survive the wire as a number without this — same
    // toNum() convention used everywhere else a Decimal crosses into a
    // tRPC response.
    return achievements.map((a) => ({
      ...a,
      promotion: a.promotion ? { ...a.promotion, value: toNum(a.promotion.value) } : null,
    }));
  }),

  // Every active achievement, not just MANUAL ones — an AUTOMATIC
  // achievement (e.g. "played 5 unique games") still needs a manual way
  // in when staff forgot to log the session that would've unlocked it
  // itself (§Manually award an automatic achievement). award() below
  // accepts either type; the UI labels each row so staff can tell which
  // ones are normally automatic.
  listManualAwardable: permissionProcedure(Permission.AWARD_ACHIEVEMENTS).query(({ ctx }) => {
    return ctx.prisma.achievement.findMany({
      where: { active: true },
      orderBy: { nameEn: "asc" },
    });
  }),

  create: manage()
    .input(
      z.object({
        code: z.string().min(1),
        nameTh: z.string().min(1),
        nameEn: z.string().min(1),
        descriptionTh: z.string().optional(),
        descriptionEn: z.string().optional(),
        icon: z.string().optional(),
        category: categoryEnum,
        type: typeEnum,
        hidden: z.boolean().default(false),
        repeatable: z.boolean().default(false),
        triggerType: triggerTypeEnum.optional(),
        triggerValue: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
        hasReward: z.boolean().default(false),
        // A real Promotion (Back Office → Promotions), reused rather than
        // configured inline — see Achievement.promotionId in schema.prisma.
        // Nullable (not just optional) since the Back Office form now
        // sends an explicit null whenever "Has reward" is off, same as
        // update below — harmless here (there's nothing to clear on a
        // brand-new achievement), but the client sends the same payload
        // shape to both.
        promotionId: z.string().nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.prisma.achievement.findUnique({
        where: { code: input.code },
      });
      if (existing) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Achievement code is taken." });
      }
      return ctx.prisma.achievement.create({ data: input });
    }),

  update: manage()
    .input(
      z.object({
        id: z.string(),
        nameTh: z.string().min(1).optional(),
        nameEn: z.string().min(1).optional(),
        descriptionTh: z.string().optional(),
        descriptionEn: z.string().optional(),
        icon: z.string().optional(),
        category: categoryEnum.optional(),
        hidden: z.boolean().optional(),
        repeatable: z.boolean().optional(),
        active: z.boolean().optional(),
        triggerType: triggerTypeEnum.optional(),
        triggerValue: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
        hasReward: z.boolean().optional(),
        promotionId: z.string().nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...data } = input;
      return ctx.prisma.achievement.update({ where: { id }, data });
    }),

  /**
   * True delete — only for an achievement no member has ever earned.
   * Anything with award history stays forever (§45) and gets deactivated
   * instead, same pattern as menu/tables/promotions.
   */
  delete: manage()
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const achievement = await ctx.prisma.achievement.findUnique({
        where: { id: input.id },
        include: { _count: { select: { memberAchievements: true } } },
      });
      if (!achievement) throw new TRPCError({ code: "NOT_FOUND" });
      if (achievement._count.memberAchievements > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `"${achievement.nameEn}" has already been earned by ${achievement._count.memberAchievements} member(s) and can't be deleted — mark it Inactive instead.`,
        });
      }
      await ctx.prisma.achievement.delete({ where: { id: input.id } });
      await logAudit(ctx.prisma, {
        staffId: ctx.staff.id,
        action: "ACHIEVEMENT_DELETED",
        entityType: "Achievement",
        entityId: input.id,
        previousValue: { nameEn: achievement.nameEn, code: achievement.code },
      });
      return { ok: true };
    }),

  /** Predefined-manual-award-only per §30: staff pick from this catalog, never invent one. */
  award: permissionProcedure(Permission.AWARD_ACHIEVEMENTS)
    .input(
      z.object({
        memberId: z.string(),
        achievementId: z.string(),
        note: z.string().max(300).optional(),
        sessionId: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const achievement = await ctx.prisma.achievement.findUnique({
        where: { id: input.achievementId },
        include: { promotion: { include: { rewardMenuItem: { select: { nameEn: true } } } } },
      });
      // Awardable regardless of type (§Manually award an automatic
      // achievement) — a MANUAL one is always meant to be given out by
      // hand, and an AUTOMATIC one still needs this door when its own
      // trigger was missed (e.g. staff forgot to log the game session
      // that would've unlocked it).
      if (!achievement || !achievement.active) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Achievement not found or inactive.",
        });
      }
      if (!achievement.repeatable) {
        const existing = await ctx.prisma.memberAchievement.findFirst({
          where: { memberId: input.memberId, achievementId: input.achievementId },
        });
        if (existing) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Member already has this achievement.",
          });
        }
      }

      // One transaction — the award and the reward it grants land
      // together. Split into two separate calls, a failure between them
      // would award the achievement with no reward to show for it (or,
      // worse, leave the memberAchievement row orphaned with no
      // BenefitRedemption at all despite hasReward being true).
      await ctx.prisma.$transaction(async (tx) => {
        const memberAchievement = await tx.memberAchievement.create({
          data: {
            memberId: input.memberId,
            achievementId: input.achievementId,
            awardedById: ctx.staff.id,
            note: input.note,
            sessionId: input.sessionId,
          },
        });

        if (achievement.hasReward && achievement.promotionId && achievement.promotion) {
          await tx.benefitRedemption.create({
            data: {
              memberId: input.memberId,
              memberAchievementId: memberAchievement.id,
              promotionId: achievement.promotionId,
              ...snapshotPromotion(achievement.promotion),
            },
          });
        }

        await logAudit(tx, {
          staffId: ctx.staff.id,
          action: "ACHIEVEMENT_AWARDED",
          entityType: "Member",
          entityId: input.memberId,
          newValue: { achievementId: achievement.id, achievementCode: achievement.code },
          reason: input.note,
        });
      });

      return { ok: true };
    }),
});
