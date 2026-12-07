"use client";

import { useState } from "react";
import Link from "next/link";
import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button";

/**
 * Search-and-link (or quick-register-and-link) a member to a table
 * session — shared between the table page and Checkout so a customer can
 * be linked either while they're playing or right up until payment
 * (§Cashier member linking). Invalidation is the caller's job via
 * `onChanged` rather than hardcoded here, since the two call sites read
 * the linked member through different queries (getTableDetail vs
 * checkout.getPreview).
 */
export function MemberLinkPanel({
  sessionId,
  member,
  sharedMembers = [],
  onChanged,
}: {
  sessionId: string;
  member: { id: string; adventurerName: string } | null;
  /** Other members sharing this table's EXP (§shared EXP for many
   * members at a table) — a group of friends playing together, each
   * earning their own split of the purchase EXP alongside the primary
   * member above. Optional since most call sites don't need it (e.g. a
   * fresh checkout preview before this existed). */
  sharedMembers?: { id: string; adventurerName: string }[];
  onChanged: () => unknown;
}) {
  const [query, setQuery] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newClassId, setNewClassId] = useState("");
  const [newBirthday, setNewBirthday] = useState("");
  const { data: classes } = trpc.classes.list.useQuery();

  const search = trpc.members.search.useQuery(
    { query },
    { enabled: query.trim().length > 0 },
  );

  const link = trpc.sessions.linkMember.useMutation({ onSuccess: onChanged });
  const unlink = trpc.sessions.unlinkMember.useMutation({
    onSuccess: onChanged,
  });
  const quickCreate = trpc.members.quickCreate.useMutation({
    onSuccess: async (created) => {
      await link.mutateAsync({ sessionId, memberId: created.id });
      setShowCreate(false);
      setNewName("");
      setNewPhone("");
      setNewClassId("");
      setNewBirthday("");
      setQuery("");
    },
  });

  if (member) {
    return (
      <div className="space-y-2">
        <div className="space-y-1">
          <div className="flex items-center justify-between rounded-xl border border-border bg-surface p-3">
            <div>
              <p className="text-xs text-foreground-muted">Linked member</p>
              <p className="font-medium text-foreground">{member.adventurerName}</p>
              <Link
                href={`/back-office/members/${member.id}`}
                className="text-xs text-teal-600 underline"
              >
                View profile
              </Link>
            </div>
            <Button
              variant="outline"
              size="md"
              onClick={() => unlink.mutate({ sessionId })}
              disabled={unlink.isPending}
            >
              Unlink
            </Button>
          </div>
          {unlink.error && (
            <p className="text-xs text-status-danger">{unlink.error.message}</p>
          )}
        </div>
        <SharedMembersPanel sessionId={sessionId} members={sharedMembers} onChanged={onChanged} />
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-xl border border-border bg-surface p-3">
      <p className="text-xs text-foreground-muted">Link a member</p>
      {link.error && <p className="text-xs text-status-danger">{link.error.message}</p>}
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search name or phone…"
        className="h-11 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-teal-500"
      />
      {query.trim() && (
        <div className="max-h-40 space-y-1 overflow-y-auto">
          {search.data?.map((m) => (
            <button
              key={m.id}
              onClick={() => link.mutate({ sessionId, memberId: m.id })}
              className="flex w-full items-center justify-between rounded-lg px-2 py-2 text-left text-sm hover:bg-black/5"
            >
              <span>{m.adventurerName}</span>
              <span className="text-foreground-muted">{m.phone ?? m.memberCode}</span>
            </button>
          ))}
          {search.data?.length === 0 && (
            <button
              onClick={() => {
                setShowCreate(true);
                setNewName(query);
              }}
              className="w-full rounded-lg px-2 py-2 text-left text-sm text-teal-600 hover:bg-black/5"
            >
              No match — register &quot;{query}&quot; as a new member
            </button>
          )}
        </div>
      )}

      {showCreate && (
        <div className="space-y-2 border-t border-border pt-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Adventurer name"
            className="h-11 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-teal-500"
          />
          <input
            value={newPhone}
            onChange={(e) => setNewPhone(e.target.value)}
            placeholder="Phone (optional)"
            className="h-11 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-teal-500"
          />
          <select
            value={newClassId}
            onChange={(e) => setNewClassId(e.target.value)}
            className="h-11 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-teal-500"
          >
            <option value="">Choose a class…</option>
            {classes?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.icon ?? ""} {c.nameEn}
              </option>
            ))}
          </select>
          <label className="block text-xs text-foreground-muted">
            Birthday
            <input
              type="date"
              value={newBirthday}
              onChange={(e) => setNewBirthday(e.target.value)}
              className="mt-1 h-11 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-teal-500"
            />
          </label>
          {quickCreate.error && (
            <p className="text-xs text-status-danger">{quickCreate.error.message}</p>
          )}
          <Button
            size="md"
            className="w-full"
            disabled={!newName.trim() || !newClassId || !newBirthday || quickCreate.isPending}
            onClick={() =>
              quickCreate.mutate({
                adventurerName: newName,
                phone: newPhone,
                classId: newClassId,
                birthday: newBirthday,
              })
            }
          >
            Create & Link
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Lets staff link other members to the same table so everyone earns a
 * share of this bill's EXP, not just the primary member above (§shared
 * EXP for many members at a table) — a group of friends playing
 * together. Only shown once a primary member is linked, since shared
 * EXP is additive to them.
 */
function SharedMembersPanel({
  sessionId,
  members,
  onChanged,
}: {
  sessionId: string;
  members: { id: string; adventurerName: string }[];
  onChanged: () => unknown;
}) {
  const [query, setQuery] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const search = trpc.members.search.useQuery(
    { query },
    { enabled: query.trim().length > 0 },
  );
  const link = trpc.sessions.linkSharedMember.useMutation({
    onSuccess: () => {
      setQuery("");
      setShowSearch(false);
      onChanged();
    },
  });
  const unlink = trpc.sessions.unlinkSharedMember.useMutation({ onSuccess: onChanged });

  return (
    <div className="space-y-1.5 rounded-xl border border-border bg-surface p-3">
      <p className="text-xs text-foreground-muted">
        Also sharing EXP from this table
      </p>
      {members.map((m) => (
        <div key={m.id} className="flex items-center justify-between text-sm">
          <Link href={`/back-office/members/${m.id}`} className="text-teal-600 underline">
            {m.adventurerName}
          </Link>
          <button
            onClick={() => unlink.mutate({ sessionId, memberId: m.id })}
            disabled={unlink.isPending}
            className="text-xs text-foreground-muted underline"
          >
            Remove
          </button>
        </div>
      ))}
      {(link.error || unlink.error) && (
        <p className="text-xs text-status-danger">
          {link.error?.message ?? unlink.error?.message}
        </p>
      )}
      {showSearch ? (
        <div className="space-y-1">
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search name or phone…"
            className="h-10 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-teal-500"
          />
          {query.trim() && (
            <div className="max-h-40 space-y-1 overflow-y-auto">
              {search.data
                ?.filter((m) => !members.some((existing) => existing.id === m.id))
                .map((m) => (
                  <button
                    key={m.id}
                    onClick={() => link.mutate({ sessionId, memberId: m.id })}
                    disabled={link.isPending}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-2 text-left text-sm hover:bg-black/5"
                  >
                    <span>{m.adventurerName}</span>
                    <span className="text-foreground-muted">{m.phone ?? m.memberCode}</span>
                  </button>
                ))}
              {search.data?.length === 0 && (
                <p className="px-2 py-1 text-xs text-foreground-muted">No match.</p>
              )}
            </div>
          )}
          <button
            onClick={() => {
              setShowSearch(false);
              setQuery("");
            }}
            className="text-xs text-foreground-muted underline"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button onClick={() => setShowSearch(true)} className="text-xs text-teal-600 underline">
          + Add shared member
        </button>
      )}
    </div>
  );
}
