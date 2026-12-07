"use client";

import { useRouter } from "next/navigation";
import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

/**
 * "Move table" (§customer wants to move table 1 to 4) — picks another
 * physical table on the floor plan and hands the whole session over to
 * it in one transaction (players, timers, orders, bill — everything
 * stays attached, only the table changes). Only tables currently
 * AVAILABLE are offered; the old table is freed up to AVAILABLE as part
 * of the same move.
 */
export function MoveTableModal({
  open,
  onClose,
  sessionId,
  currentTableId,
  basePath,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  currentTableId: string;
  basePath: "/cashier" | "/staff";
}) {
  const router = useRouter();
  const utils = trpc.useUtils();
  const { data: tables } = trpc.sessions.listTables.useQuery(undefined, { enabled: open });
  const available = (tables ?? []).filter(
    (t) => t.id !== currentTableId && t.status === "AVAILABLE",
  );

  const transferTable = trpc.sessions.transferTable.useMutation({
    onSuccess: async (_data, variables) => {
      await Promise.all([
        utils.sessions.getTableDetail.invalidate(),
        utils.sessions.listTables.invalidate(),
      ]);
      onClose();
      router.push(`${basePath}/tables/${variables.newTableId}`);
    },
  });

  return (
    <Modal open={open} onClose={onClose}>
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <p className="text-base font-semibold text-foreground">Move table</p>
          <button onClick={onClose} className="text-sm text-foreground-muted">
            Close
          </button>
        </div>
        <p className="text-sm text-foreground-muted">
          Pick the table to move this customer to — everyone&apos;s timers,
          orders, and bill move over with them. This table is freed up for
          someone else right away.
        </p>

        {available.length === 0 ? (
          <p className="text-sm text-foreground-muted">
            No other tables are free to move to right now.
          </p>
        ) : (
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
            {available.map((t) => (
              <button
                key={t.id}
                disabled={transferTable.isPending}
                onClick={() => transferTable.mutate({ sessionId, newTableId: t.id })}
                className="rounded-xl border border-border px-3 py-3 text-center text-sm font-medium text-foreground hover:border-teal-500 hover:bg-teal-500/10 disabled:opacity-40"
              >
                {t.name}
              </button>
            ))}
          </div>
        )}

        {transferTable.error && (
          <p className="text-sm text-status-danger">{transferTable.error.message}</p>
        )}

        <Button variant="outline" className="w-full" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Modal>
  );
}
