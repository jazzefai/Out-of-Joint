"use server";

import { createServiceClient } from "@/lib/supabase";
import {
  applyDelta,
  getCard,
  resolveRound,
  tallyVotes,
  weightedTallyVotes,
  resolveWeightedRound,
  pickGhostWinner,
} from "@/lib/classicDeck";
import type { GhostOutcome, GhostTeamOutcome, PlayMode, RoundPhase, StatDelta } from "@/types";

const db = () => createServiceClient();

type Stats = { economy: number; cohesion: number; autonomy: number };

// Ghost stats let a collapsed city keep playing for no points. They never touch
// the real stats or the collapsed flag, and errors here must never break a round.
function ghostStatsOf(t: Record<string, unknown>): Stats | null {
  if (t.ghost_economy == null) return null;
  return {
    economy: t.ghost_economy as number,
    cohesion: t.ghost_cohesion as number,
    autonomy: t.ghost_autonomy as number,
  };
}

async function saveGhost(
  client: ReturnType<typeof db>,
  teamId: string,
  s: Stats
): Promise<void> {
  try {
    await client
      .from("teams")
      .update({ ghost_economy: s.economy, ghost_cohesion: s.cohesion, ghost_autonomy: s.autonomy })
      .eq("id", teamId);
  } catch {
    // ghost columns may not exist yet (migration 002); scoring is unaffected
  }
}

// ============================================================
// Create room
// ============================================================
export async function createRoom(
  mode: PlayMode,
  numTeams: number,
  teamNames: string[]
): Promise<{ code: string; hostSecret: string } | { error: string }> {
  const client = db();

  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  const hostSecret = crypto.randomUUID();

  const { data: room, error: roomError } = await client
    .from("rooms")
    .insert({
      code,
      mode,
      num_teams: numTeams,
      host_secret: hostSecret,
    })
    .select()
    .single();

  if (roomError) return { error: roomError.message };

  // Create team rows
  const teamsPayload = Array.from({ length: numTeams }, (_, i) => ({
    room_id: room.id,
    slot: i + 1,
    name: teamNames[i] ?? `Team ${i + 1}`,
  }));

  const { error: teamsError } = await client.from("teams").insert(teamsPayload);
  if (teamsError) return { error: teamsError.message };

  return { code, hostSecret };
}

// ============================================================
// Authenticate host action — all mutations require this
// ============================================================
async function assertHost(code: string, hostSecret: string) {
  const client = db();
  const { data, error } = await client
    .from("rooms")
    .select("id, host_secret")
    .eq("code", code)
    .single();

  if (error || !data) throw new Error("Room not found");
  if (data.host_secret !== hostSecret) throw new Error("Unauthorized");
  return data.id as string;
}

// ============================================================
// Start a round
// ============================================================
export async function startRound(
  code: string,
  hostSecret: string,
  round: number
): Promise<{ error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    const client = db();
    await client
      .from("rooms")
      .update({ current_round: round, phase: "lobby" })
      .eq("id", roomId);
    return {};
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

// ============================================================
// Apply base effect
// ============================================================
export async function applyBaseEffect(
  code: string,
  hostSecret: string
): Promise<{ error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    const client = db();

    const { data: room } = await client
      .from("rooms")
      .select("current_round, mode")
      .eq("id", roomId)
      .single();

    if (!room) throw new Error("Room not found");

    const card = getCard(room.current_round);
    const delta: StatDelta = card.baseEffect;

    const ghostMode = room.mode === "teams";
    const { data: prevCollapsed } = ghostMode
      ? await client.from("teams").select("*").eq("room_id", roomId).eq("collapsed", true)
      : { data: null };

    // Apply to all non-collapsed teams
    const { data: teams } = await client
      .from("teams")
      .select("*")
      .eq("room_id", roomId)
      .eq("collapsed", false);

    if (teams) {
      for (const team of teams) {
        const updated = applyDelta(team, delta);
        const collapsed =
          updated.economy <= 0 ||
          updated.cohesion <= 0 ||
          updated.autonomy <= 0;
        await client
          .from("teams")
          .update({ ...updated, collapsed })
          .eq("id", team.id);
        if (ghostMode && collapsed) await saveGhost(client, team.id, updated);
      }
    }

    // Ghost cities feel the same base effect (no points)
    for (const team of prevCollapsed ?? []) {
      const start = ghostStatsOf(team) ?? team;
      await saveGhost(client, team.id, applyDelta(start, delta));
    }

    // Check if all teams collapsed
    const { data: allTeams } = await client
      .from("teams")
      .select("collapsed")
      .eq("room_id", roomId);

    const anyAlive = allTeams?.some((t) => !t.collapsed);
    const nextPhase: RoundPhase = anyAlive ? "base_applied" : "collapsed";

    await client.from("rooms").update({ phase: nextPhase }).eq("id", roomId);
    return {};
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

// ============================================================
// Open voting (with 60-second countdown)
// ============================================================
export async function openVoting(
  code: string,
  hostSecret: string,
  durationSeconds = 60
): Promise<{ error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    const now = new Date();
    const votingOpenedAt = now.toISOString();
    const votingEndsAt = new Date(now.getTime() + durationSeconds * 1000).toISOString();
    await db()
      .from("rooms")
      .update({
        phase: "voting_open",
        voting_opened_at: votingOpenedAt,
        voting_ends_at: votingEndsAt,
      })
      .eq("id", roomId);
    return {};
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

// ============================================================
// Close voting
// ============================================================
export async function closeVoting(
  code: string,
  hostSecret: string
): Promise<{ error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    await db()
      .from("rooms")
      .update({ phase: "voting_closed", voting_ends_at: null })
      .eq("id", roomId);
    return {};
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

// ============================================================
// Apply net effect (winner)
// ============================================================
export async function applyNetEffect(
  code: string,
  hostSecret: string
): Promise<{ winner?: "A" | "B" | "C"; wasTie?: boolean; error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    const client = db();

    const { data: room } = await client
      .from("rooms")
      .select("current_round, mode, voting_opened_at")
      .eq("id", roomId)
      .single();

    if (!room) throw new Error("Room not found");

    const ghostMode = room.mode === "teams";
    const { data: prevCollapsed } = ghostMode
      ? await client.from("teams").select("*").eq("room_id", roomId).eq("collapsed", true)
      : { data: null };

    const { data: teams } = await client
      .from("teams")
      .select("*")
      .eq("room_id", roomId)
      .eq("collapsed", false);

    if (!teams) throw new Error("No teams found");

    const card = getCard(room.current_round);
    let globalWinner: "A" | "B" | "C" = "A";
    let globalWasTie = false;

    const votingOpenedAt: string | null = room.voting_opened_at ?? null;

    // Helper: resolve using weighted tally when voting_opened_at is available
    const resolveVotes = (rawVotes: { choice: "A" | "B" | "C"; created_at: string }[]) => {
      if (votingOpenedAt) {
        const wtally = weightedTallyVotes(rawVotes, votingOpenedAt);
        return resolveWeightedRound(wtally);
      }
      return resolveRound(tallyVotes(rawVotes));
    };

    if (room.mode === "whole_room") {
      // All votes across room
      const { data: votes } = await client
        .from("votes")
        .select("choice, created_at")
        .eq("room_id", roomId)
        .eq("round", room.current_round);

      const result = resolveVotes(votes ?? []);
      globalWinner = result.winner;
      globalWasTie = result.wasTie;

      // Apply winner delta to all teams
      const delta = card.options[result.winner];
      for (const team of teams) {
        const updated = applyDelta(team, delta);
        const collapsed =
          updated.economy <= 0 ||
          updated.cohesion <= 0 ||
          updated.autonomy <= 0;
        await client
          .from("teams")
          .update({ ...updated, collapsed })
          .eq("id", team.id);
      }
    } else {
      // Each team votes independently
      for (const team of teams) {
        const { data: votes } = await client
          .from("votes")
          .select("choice, created_at")
          .eq("team_id", team.id)
          .eq("round", room.current_round);

        const result = resolveVotes(votes ?? []);
        globalWinner = result.winner;
        globalWasTie = result.wasTie;

        const delta = card.options[result.winner];
        const updated = applyDelta(team, delta);
        const collapsed =
          updated.economy <= 0 ||
          updated.cohesion <= 0 ||
          updated.autonomy <= 0;
        await client
          .from("teams")
          .update({ ...updated, collapsed })
          .eq("id", team.id);
        if (collapsed) await saveGhost(client, team.id, updated);
      }

      // Cities that were already collapsed keep voting as ghosts (no points)
      for (const team of prevCollapsed ?? []) {
        const { data: ghostVotes } = await client
          .from("votes")
          .select("choice, created_at")
          .eq("team_id", team.id)
          .eq("round", room.current_round);
        const { winner } = pickGhostWinner(ghostVotes ?? [], votingOpenedAt);
        if (!winner) continue;
        const start = ghostStatsOf(team) ?? team;
        await saveGhost(client, team.id, applyDelta(start, card.options[winner]));
      }
    }

    // Check if any team collapsed
    const { data: allTeams } = await client
      .from("teams")
      .select("collapsed")
      .eq("room_id", roomId);

    const anyCollapsed = allTeams?.some((t) => t.collapsed);
    const allCollapsed = allTeams?.every((t) => t.collapsed);

    let nextPhase: RoundPhase;
    if (allCollapsed) {
      nextPhase = "collapsed";
    } else if (room.current_round >= 4) {
      nextPhase = "finished";
    } else {
      nextPhase = "net_applied";
    }

    // If some (not all) teams collapsed, still mark them individually
    if (anyCollapsed && !allCollapsed) {
      nextPhase = "net_applied"; // host can see warnings per team
    }

    await client.from("rooms").update({ phase: nextPhase }).eq("id", roomId);

    return { winner: globalWinner, wasTie: globalWasTie };
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

// ============================================================
// Advance to next round
// ============================================================
export async function advanceRound(
  code: string,
  hostSecret: string
): Promise<{ error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    const client = db();

    const { data: room } = await client
      .from("rooms")
      .select("current_round")
      .eq("id", roomId)
      .single();

    if (!room) throw new Error("Room not found");

    const nextRound = room.current_round + 1;
    await client
      .from("rooms")
      .update({ current_round: nextRound, phase: "lobby", voting_ends_at: null })
      .eq("id", roomId);

    return {};
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

// ============================================================
// End game
// ============================================================
export async function endGame(
  code: string,
  hostSecret: string
): Promise<{ error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    await db().from("rooms").update({ phase: "finished" }).eq("id", roomId);
    return {};
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

// ============================================================
// Ghost round: after every city has collapsed, let players vote anyway and
// show what the winning policy would have done. Nothing here changes scoring.
// ============================================================
export async function openGhostVoting(
  code: string,
  hostSecret: string,
  durationSeconds = 60
): Promise<{ error?: string }> {
  try {
    const roomId = await assertHost(code, hostSecret);
    const client = db();

    const { data: room } = await client
      .from("rooms")
      .select("current_round, phase")
      .eq("id", roomId)
      .single();
    if (!room) throw new Error("Room not found");
    if (room.phase !== "collapsed") {
      throw new Error("Ghost voting is only available after every city has collapsed");
    }

    const { data: teams } = await client.from("teams").select("*").eq("room_id", roomId);
    if (!teams?.length || !teams.every((t) => t.collapsed)) {
      throw new Error("Ghost voting needs every city to be collapsed");
    }

    // Votes already exist for this round => the collapse came after a real vote,
    // so the ghost round is the next card, with its base effect applied first.
    const { count } = await client
      .from("votes")
      .select("id", { count: "exact", head: true })
      .eq("room_id", roomId)
      .eq("round", room.current_round);

    let round = room.current_round;
    if ((count ?? 0) > 0) {
      if (round >= 4) throw new Error("No rounds left to run as a ghost vote");
      round += 1;
      const base = getCard(round).baseEffect;
      for (const team of teams) {
        if ("ghost_economy" in team) {
          await saveGhost(client, team.id, applyDelta(ghostStatsOf(team) ?? team, base));
        } else {
          await client.from("teams").update(applyDelta(team, base)).eq("id", team.id);
        }
      }
    }

    const now = new Date();
    await client
      .from("rooms")
      .update({
        current_round: round,
        phase: "voting_open",
        voting_opened_at: now.toISOString(),
        voting_ends_at: new Date(now.getTime() + durationSeconds * 1000).toISOString(),
      })
      .eq("id", roomId);
    return {};
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}

export async function getGhostOutcome(
  code: string
): Promise<GhostOutcome | { error: string }> {
  try {
    const client = db();
    const { data: room } = await client
      .from("rooms")
      .select("id, mode, current_round, phase, voting_opened_at")
      .eq("code", code)
      .single();
    if (!room) return { error: "Room not found" };
    if (room.phase !== "voting_closed") return { error: "Ghost results are not ready yet" };

    const { data: teams } = await client
      .from("teams")
      .select("*")
      .eq("room_id", room.id)
      .order("slot");
    if (!teams?.length || !teams.every((t) => t.collapsed)) {
      return { error: "This is not a ghost round" };
    }

    const card = getCard(room.current_round);
    const { data: votes } = await client
      .from("votes")
      .select("choice, created_at, team_id")
      .eq("room_id", room.id)
      .eq("round", room.current_round);

    const outcomes: GhostTeamOutcome[] = teams.map((team) => {
      const teamVotes = (votes ?? []).filter(
        (v) => room.mode === "whole_room" || v.team_id === team.id
      );
      const before: StatDelta = ghostStatsOf(team) ?? {
        economy: team.economy,
        cohesion: team.cohesion,
        autonomy: team.autonomy,
      };
      const counts = tallyVotes(teamVotes);
      const votesSummary = { A: counts.A, B: counts.B, C: counts.C, total: counts.total };

      if (teamVotes.length === 0) {
        return {
          teamId: team.id, name: team.name, votes: votesSummary,
          winner: null, tiedWith: [], delta: null, before, after: null, survives: null,
        };
      }

      const { winner: picked, tiedWith } = pickGhostWinner(teamVotes, room.voting_opened_at);
      const winner = picked!;
      const delta = card.options[winner];
      const after = applyDelta(before, delta);

      return {
        teamId: team.id, name: team.name, votes: votesSummary,
        winner, tiedWith,
        delta, before, after,
        survives: after.economy > 0 && after.cohesion > 0 && after.autonomy > 0,
      };
    });

    return { round: room.current_round, title: card.title, teams: outcomes };
  } catch (e: unknown) {
    return { error: (e as Error).message };
  }
}
