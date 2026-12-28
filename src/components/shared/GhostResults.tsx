"use client";

import { useEffect, useState } from "react";
import { getGhostOutcome } from "@/lib/actions";
import { DeltaBadge } from "@/components/shared/DeltaBadge";
import type { GhostOutcome } from "@/types";

const STATS = [
  ["economy", "Economy"],
  ["cohesion", "Cohesion"],
  ["autonomy", "Autonomy"],
] as const;

export function GhostResults({ code, teamId }: { code: string; teamId?: string }) {
  const [outcome, setOutcome] = useState<GhostOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getGhostOutcome(code).then((r) => {
      if ("error" in r) setError(r.error);
      else setOutcome(r);
    });
  }, [code]);

  if (error) return <p className="text-xs text-muted">{error}</p>;
  if (!outcome) {
    return <p className="font-display text-xs text-muted animate-pulse">Working out what would have happened…</p>;
  }

  const teams = teamId ? outcome.teams.filter((t) => t.teamId === teamId) : outcome.teams;

  return (
    <div className="space-y-4">
      <div>
        <p className="section-label">What would have happened</p>
        <p className="text-xs text-muted mt-1">
          Ghost round: {outcome.title}. This does not change the score.
        </p>
      </div>

      {teams.map((t) => (
        <div key={t.teamId} className="card-dark space-y-3">
          {!teamId && <p className="font-display text-sm text-paper">{t.name}</p>}

          {t.winner === null || t.delta === null || t.after === null ? (
            <p className="text-sm text-muted">No ghost votes were cast.</p>
          ) : (
            <>
              <p className="text-sm text-paper">
                Chosen policy: <span className="font-display text-accent">Option {t.winner}</span>{" "}
                <span className="text-muted">
                  (A {t.votes.A} · B {t.votes.B} · C {t.votes.C})
                </span>
              </p>
              {t.tiedWith.length > 0 && (
                <p className="text-xs text-amber-400">
                  Tie between {t.tiedWith.join(" and ")}. Showing {t.winner}.
                </p>
              )}
              <DeltaBadge delta={t.delta} />
              <div className="space-y-1">
                {STATS.map(([key, label]) => (
                  <p key={key} className="text-xs text-muted">
                    {label}: {t.before[key]} → <span className="text-paper">{t.after![key]}</span>
                  </p>
                ))}
              </div>
              <p
                className={`font-display text-sm ${
                  t.survives ? "text-green-400" : "text-red-400"
                }`}
              >
                {t.survives
                  ? "This policy would have kept the city alive."
                  : "Even with this policy, the city would still have collapsed."}
              </p>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
