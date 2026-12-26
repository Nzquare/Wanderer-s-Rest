"use client";

import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { describeBenefit } from "@/lib/benefits";
import { cn } from "@/lib/cn";

type Lang = "th" | "en";
const LANG_STORAGE_KEY = "wr-customer-lang";

/** Picks whichever name matches the member's own chosen language — same
 * idea and same localStorage key as the table-ordering page's switcher
 * (§customer order page language switcher), so a member who already
 * picked a language there sees this page open in it too. */
function t(nameTh: string | null | undefined, nameEn: string | null | undefined, lang: Lang): string {
  const th = nameTh ?? "";
  const en = nameEn ?? "";
  return lang === "th" ? th || en : en || th;
}

const UI = {
  th: {
    myProfile: "โปรไฟล์ของฉัน",
    lookupPrompt: "กรอกเบอร์โทรที่ลงทะเบียนไว้เพื่อดูเลเวล แรงค์ และความสำเร็จของคุณ",
    phonePlaceholder: "เช่น 0812345678",
    checkProfile: "ตรวจสอบโปรไฟล์ของฉัน",
    lookingUp: "กำลังค้นหา…",
    tryDifferentNumber: "ลองเบอร์อื่น",
    notFound: "ไม่พบสมาชิกที่ใช้เบอร์นี้",
    adventurerProfile: "โปรไฟล์นักผจญภัย",
    showToStaff: "แสดงให้พนักงานดู",
    redeemed: "ใช้แล้ว",
    expired: "หมดอายุ",
    from: "จาก:",
    fallbackSource: "ร้าน",
    nothingToClaim: "ยังไม่มีสิทธิ์ให้ใช้ตอนนี้",
    noRedeemedYet: "ยังไม่มีประวัติการใช้สิทธิ์",
    notYetUnlocked: "ยังไม่ปลดล็อก",
    secret: "ลับ",
    nothingToShowYet: "ยังไม่มีข้อมูลให้แสดง",
    checkDifferentNumber: "ตรวจสอบเบอร์อื่น",
  },
  en: {
    myProfile: "My Profile",
    lookupPrompt:
      "Enter the phone number you registered with to see your level, rank, and achievements.",
    phonePlaceholder: "e.g. 0812345678",
    checkProfile: "Check my profile",
    lookingUp: "Looking you up…",
    tryDifferentNumber: "Try a different number",
    notFound: "No member found with that phone number.",
    adventurerProfile: "Adventurer Profile",
    showToStaff: "Show this to staff",
    redeemed: "Redeemed",
    expired: "Expired",
    from: "From:",
    fallbackSource: "the tavern",
    nothingToClaim: "Nothing to claim right now.",
    noRedeemedYet: "No redeemed benefits yet.",
    notYetUnlocked: "Not yet unlocked",
    secret: "Secret",
    nothingToShowYet: "Nothing to show yet.",
    checkDifferentNumber: "Check a different number",
  },
} as const;

type Benefit = {
  id: string;
  achievementNameEn: string | null;
  achievementNameTh: string | null;
  icon: string | null;
  label: string | null;
  promotionType: string | null;
  promotionValue: number | null;
  rewardMenuItemName: string | null;
  status: string;
  earnedAt: string | Date;
  usedAt?: string | Date | null;
};

/**
 * Benefits split into two tabs (§Benefits history) — "Benefits" is just
 * what's still claimable, so it doesn't get cluttered with everything
 * ever redeemed; "History" is where a used/expired one goes instead of
 * lingering in the claim list forever.
 */
function BenefitsCard({ benefits, lang }: { benefits: Benefit[]; lang: Lang }) {
  const [tab, setTab] = useState<"available" | "history">("available");
  const available = benefits.filter((b) => b.status === "AVAILABLE");
  const history = benefits.filter((b) => b.status !== "AVAILABLE");
  const shown = tab === "available" ? available : history;

  if (benefits.length === 0) return null;

  return (
    <div className="rounded-2xl border border-white/20 bg-white/5 p-5">
      <div className="flex gap-2">
        <button
          onClick={() => setTab("available")}
          className={`rounded-full px-3 py-1 text-sm font-medium ${
            tab === "available" ? "bg-teal-500 text-white" : "bg-white/10 text-white/70"
          }`}
        >
          {lang === "th" ? "สิทธิ์" : "Benefits"} ({available.length})
        </button>
        <button
          onClick={() => setTab("history")}
          className={`rounded-full px-3 py-1 text-sm font-medium ${
            tab === "history" ? "bg-teal-500 text-white" : "bg-white/10 text-white/70"
          }`}
        >
          {lang === "th" ? "ประวัติ" : "History"} ({history.length})
        </button>
      </div>
      <div className="mt-3 space-y-2">
        {shown.map((b) => (
          <div
            key={b.id}
            className={`rounded-lg p-2 text-sm ${
              tab === "available" ? "bg-teal-500/20" : "bg-white/5 opacity-60"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <p className="font-medium text-white">
                {b.icon ?? "🎁"} {describeBenefit(b.promotionType, b.promotionValue, b.rewardMenuItemName, lang)}
              </p>
              {tab === "available" ? (
                <span className="shrink-0 text-xs text-white/70">{UI[lang].showToStaff}</span>
              ) : (
                <span className="shrink-0 text-xs text-white/70">
                  {b.status === "USED" ? UI[lang].redeemed : UI[lang].expired}
                </span>
              )}
            </div>
            <p className="text-xs text-white/50">
              {UI[lang].from} {t(b.achievementNameTh, b.achievementNameEn, lang) || b.label || UI[lang].fallbackSource}
              {tab === "history" && b.usedAt && ` · ${new Date(b.usedAt).toLocaleDateString()}`}
            </p>
          </div>
        ))}
        {shown.length === 0 && (
          <p className="text-sm text-white/60">
            {tab === "available" ? UI[lang].nothingToClaim : UI[lang].noRedeemedYet}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Fully public "check my profile" page (§Member self-service) — a member
 * types the phone number they registered with, no login. Read-only:
 * name, class, rank/level/EXP progress, achievements, visit count. Same
 * unauthenticated trust model as the table-ordering QR page (§16) — just
 * keyed by phone number instead of a table's qrToken.
 */
export function MemberPortal() {
  const [phone, setPhone] = useState("");
  const [submittedPhone, setSubmittedPhone] = useState<string | null>(null);
  // Shares the same localStorage key as the table-ordering page's
  // language switcher (§customer order page language switcher) — a
  // member who already picked a language there, via the "Check your
  // profile" link, sees this page open in that same language.
  const [lang, setLang] = useState<Lang>("th");
  useEffect(() => {
    try {
      const saved = localStorage.getItem(LANG_STORAGE_KEY);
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

  const { data: profile, isLoading, error } = trpc.members.lookupByPhone.useQuery(
    { phone: submittedPhone ?? "" },
    { enabled: !!submittedPhone },
  );

  const langToggle = (
    <div className="mb-4 flex items-center justify-between">
      <h1 className="text-2xl font-semibold text-white">{UI[lang].myProfile}</h1>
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
  );

  if (submittedPhone) {
    return (
      <div>
        {langToggle}
        <div className="space-y-4">
          {isLoading && <p className="text-center text-white/70">{UI[lang].lookingUp}</p>}
          {error && (
            <div className="space-y-3 rounded-2xl border border-white/20 bg-white/5 p-5 text-center">
              <p className="text-white/80">
                {error.message === "No member found with that phone number."
                  ? UI[lang].notFound
                  : error.message}
              </p>
              <button
                onClick={() => setSubmittedPhone(null)}
                className="text-sm text-teal-400 underline"
              >
                {UI[lang].tryDifferentNumber}
              </button>
            </div>
          )}
          {profile && (
            <div className="space-y-4">
              <div className="relative overflow-hidden rounded-3xl border border-white/10 bg-gradient-to-br from-brand-900 via-brand-800 to-brand-900 p-6 shadow-2xl shadow-black/40">
                {/* Decorative glow blobs — pure CSS, no assets. */}
                <div className="pointer-events-none absolute -right-10 -top-16 h-48 w-48 rounded-full bg-teal-400/20 blur-3xl" />
                <div className="pointer-events-none absolute -bottom-16 -left-10 h-40 w-40 rounded-full bg-fuchsia-500/10 blur-3xl" />

                <div className="relative">
                  <div className="flex items-center justify-center gap-2 text-xs uppercase tracking-[0.3em] text-teal-300">
                    <span className="h-px w-6 bg-teal-400/40" />
                    {UI[lang].adventurerProfile}
                    <span className="h-px w-6 bg-teal-400/40" />
                  </div>

                  <div className="mt-4 flex items-center gap-4">
                    {/* The class emoji as a proper decoration — a glowing
                        badge with the level overlapping its corner, like a
                        game HUD avatar (§Class emoji decoration). */}
                    <div className="relative shrink-0">
                      <div className="flex h-16 w-16 items-center justify-center rounded-full border-2 border-teal-400/40 bg-white/10 text-3xl shadow-[0_0_20px_rgba(45,212,191,0.35)]">
                        {profile.classIcon || "🧑"}
                      </div>
                      {profile.progression && (
                        <span className="absolute -bottom-1 -right-1 rounded-full border-2 border-brand-900 bg-teal-400 px-1.5 py-0.5 text-[10px] font-bold text-brand-950">
                          LV {profile.progression.totalLevel}
                        </span>
                      )}
                    </div>
                    <div className="min-w-0">
                      <h1 className="truncate text-2xl font-bold text-white">
                        {profile.adventurerName}
                      </h1>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {(profile.classNameTh || profile.classNameEn) && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/10 px-2 py-0.5 text-xs text-white/80">
                            {profile.classIcon} {t(profile.classNameTh, profile.classNameEn, lang)}
                          </span>
                        )}
                        {profile.progression && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/10 px-2 py-0.5 text-xs text-white/80">
                            {profile.progression.rankIcon ?? "🎖️"}{" "}
                            {t(profile.progression.rankNameTh, profile.progression.rankNameEn, lang)}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {profile.progression && (
                    <div className="mt-5">
                      <div className="flex items-baseline justify-between text-xs text-white/60">
                        <span className="font-medium text-white/80">
                          {lang === "th"
                            ? `เลเวล ${profile.progression.totalLevel} ความคืบหน้า`
                            : `Level ${profile.progression.totalLevel} progress`}
                        </span>
                        <span>
                          {profile.progression.expIntoLevel} / {profile.progression.expForNextLevel} EXP
                        </span>
                      </div>
                      <div className="mt-1.5 h-3 w-full overflow-hidden rounded-full bg-white/10 ring-1 ring-inset ring-white/10">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-teal-400 to-cyan-300 shadow-[0_0_8px_rgba(45,212,191,0.6)] transition-all"
                          style={{
                            width: `${Math.min(100, Math.round((profile.progression.expIntoLevel / profile.progression.expForNextLevel) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                  )}

                  <div className="mt-5 flex items-center gap-1.5 border-t border-white/10 pt-4 text-sm text-white/60">
                    <span>👣</span>
                    <span>
                      {lang === "th" ? `มาเยือนแล้ว ${profile.visits} ครั้ง` : `${profile.visits} visits so far`}
                    </span>
                  </div>
                </div>
              </div>

              <BenefitsCard benefits={profile.benefits} lang={lang} />

              <div className="rounded-2xl border border-white/20 bg-white/5 p-5">
                <p className="font-medium text-white">
                  {lang === "th" ? "ความสำเร็จ" : "Achievements"} (
                  {profile.achievements.filter((a) => a.unlockedAt).length} /{" "}
                  {profile.achievements.length})
                </p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  {profile.achievements
                    .slice()
                    .sort((a, b) => (a.unlockedAt && !b.unlockedAt ? -1 : !a.unlockedAt && b.unlockedAt ? 1 : 0))
                    .map((a) =>
                      a.unlockedAt ? (
                        <div key={a.id} className="rounded-lg bg-white/10 p-2 text-sm">
                          <p className="font-medium text-white">
                            {a.icon ?? "🏆"} {t(a.nameTh, a.nameEn, lang)}
                          </p>
                          <p className="text-xs text-white/60">
                            {new Date(a.unlockedAt).toLocaleDateString()}
                          </p>
                        </div>
                      ) : (
                        <div
                          key={a.id}
                          className="rounded-lg border border-dashed border-white/20 bg-white/5 p-2 text-sm opacity-60"
                        >
                          {a.hidden ? (
                            <>
                              <p className="font-medium text-white/70">🔒 ???</p>
                              <p className="text-xs text-white/50">{UI[lang].secret}</p>
                            </>
                          ) : (
                            <>
                              <p className="font-medium text-white/70">
                                {a.icon} {t(a.nameTh, a.nameEn, lang)}
                              </p>
                              <p className="text-xs text-white/50">{UI[lang].notYetUnlocked}</p>
                            </>
                          )}
                        </div>
                      ),
                    )}
                  {profile.achievements.length === 0 && (
                    <p className="col-span-2 text-sm text-white/60">{UI[lang].nothingToShowYet}</p>
                  )}
                </div>
              </div>

              <button
                onClick={() => setSubmittedPhone(null)}
                className="w-full text-center text-sm text-teal-400 underline"
              >
                {UI[lang].checkDifferentNumber}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      {langToggle}
      <div className="space-y-3 rounded-2xl border border-white/20 bg-white/5 p-5">
        <p className="text-center text-white/80">{UI[lang].lookupPrompt}</p>
        <input
          type="tel"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && phone.trim() && setSubmittedPhone(phone.trim())}
          placeholder={UI[lang].phonePlaceholder}
          className="h-12 w-full rounded-xl border border-white/20 bg-white/10 px-4 text-center text-lg text-white outline-none placeholder:text-white/40 focus:border-teal-400"
        />
        <button
          disabled={!phone.trim()}
          onClick={() => setSubmittedPhone(phone.trim())}
          className="h-12 w-full rounded-xl bg-teal-500 font-medium text-white disabled:opacity-40"
        >
          {UI[lang].checkProfile}
        </button>
      </div>
    </div>
  );
}
