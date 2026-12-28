"use client";

import { useEffect, useState, useCallback } from "react";
import { useParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { getSessionId } from "@/lib/session";
import { getCard, formatDelta } from "@/lib/classicDeck";
import { CityStatsCard } from "@/components/shared/StatBar";
import { CountdownTimer } from "@/components/shared/CountdownTimer";
import { ParticipationMeter } from "@/components/shared/ParticipationMeter";
import { DeltaBadge } from "@/components/shared/DeltaBadge";
import { GhostResults } from "@/components/shared/GhostResults";
import type { Room, Team, Player, Vote } from "@/types";

export default function PlayerRoomPage() {
  const params = useParams();
  const code = (params.code as string).toUpperCase();
  const sessionId = typeof window !== "undefined" ? getSessionId() : "";

  const [room, setRoom] = useState<Room | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [player, setPlayer] = useState<Player | null>(null);
  const [votes, setVotes] = useState<Vote[]>([]);
  const [myVote, setMyVote] = useState<"A" | "B" | "C" | null>(null);
  const [myVoteWeight, setMyVoteWeight] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [voting, setVoting] = useState(false);
  const [selectedOption, setSelectedOption] = useState<"A" | "B" | "C" | null>(null);

  // Get or create player record
  const ensurePlayer = useCallback(
    async (roomId: string): Promise<Player | null> => {
      // Check existing
      const { data: existing } = await supabase
        .from("players")
        .select("*")
        .eq("room_id", roomId)
        .eq("session_id", sessionId)
        .single();

      if (existing) return existing as Player;

      // Create new anonymous player
      const { data: created } = await supabase
        .from("players")
        .insert({ room_id: roomId, session_id: sessionId })
        .select()
        .single();
      if (created) return created as Player;

      // A parallel call may have inserted first; fetch the row that won.
      const { data: again } = await supabase
        .from("players")
        .select("*")
        .eq("room_id", roomId)
        .eq("session_id", sessionId)
        .single();
      return (again as Player | null) ?? null;
    },
    [sessionId]
  );

  // Initial load
  useEffect(() => {
    if (!sessionId) return;
    async function load() {
      const { data: roomData } = await supabase
        .from("rooms")
        .select("*")
        .eq("code", code)
        .single();

      if (!roomData) { setLoading(false); return; }
      setRoom(roomData as Room);

      const [{ data: teamsData }] = await Promise.all([
        supabase.from("teams").select("*").eq("room_id", roomData.id).order("slot"),
      ]);
      if (teamsData) setTeams(teamsData as Team[]);

      // Ensure player exists
      const p = await ensurePlayer(roomData.id);
      setPlayer(p);

      // Check existing vote for current round
      if (p && roomData.current_round > 0) {
        const { data: existingVote } = await supabase
          .from("votes")
          .select("choice")
          .eq("player_id", p.id)
          .eq("round", roomData.current_round)
          .single();
        if (existingVote) setMyVote(existingVote.choice as "A" | "B" | "C");
      }

      setLoading(false);
    }
    load();
  }, [code, sessionId, ensurePlayer]);

  // Realtime subscriptions
  useEffect(() => {
    if (!room) return;
    const roomId = room.id;

    const chan = supabase
      .channel(`player-room-${roomId}-${sessionId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "rooms", filter: `id=eq.${roomId}` },
        (payload) => {
          setRoom((prev) => ({ ...prev, ...payload.new } as Room));
          // Reset vote state on new round
          const newRoom = payload.new as Room;
          if (newRoom.current_round !== room.current_round) {
            setMyVote(null);
            setMyVoteWeight(null);
            setSelectedOption(null);
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "teams", filter: `room_id=eq.${roomId}` },
        () => {
          supabase.from("teams").select("*").eq("room_id", roomId).order("slot")
            .then(({ data }) => { if (data) setTeams(data as Team[]); });
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "votes", filter: `room_id=eq.${roomId}` },
        () => {
          supabase.from("votes").select("*").eq("room_id", roomId).eq("round", room.current_round)
            .then(({ data }) => { if (data) setVotes(data as Vote[]); });
        }
      )
      .subscribe();

    return () => { supabase.removeChannel(chan); };
  }, [room?.id, room?.current_round, sessionId]);

  // Fetch votes when round changes
  useEffect(() => {
    if (!room || room.current_round === 0) { setVotes([]); return; }
    supabase.from("votes").select("*")
      .eq("room_id", room.id)
      .eq("round", room.current_round)
      .then(({ data }) => { if (data) setVotes(data as Vote[]); });
  }, [room?.id, room?.current_round]);

  // Join a team
  async function joinTeam(teamId: string) {
    if (!room) return;
    // Teams lock once the game starts; only players with no team yet may pick.
    if (room.current_round > 0 && player?.team_id) return;
    setJoining(true);
    setJoinError(null);
    const p = player ?? (await ensurePlayer(room.id));
    if (!p) {
      setJoinError("Couldn't join. Check your connection and try again.");
      setJoining(false);
      return;
    }
    const { error } = await supabase
      .from("players")
      .update({ team_id: teamId })
      .eq("id", p.id);
    if (error) {
      setJoinError("Couldn't join that city. Try again.");
    } else {
      setPlayer({ ...p, team_id: teamId });
    }
    setJoining(false);
  }

  // Cast vote — capture weight at time of casting
  async function castVote(choice: "A" | "B" | "C") {
    if (!player || !room || myVote) return;
    setVoting(true);
    setSelectedOption(choice);

    // Compute vote weight right now
    let weight = 1.0;
    if (room.voting_opened_at && room.voting_ends_at) {
      const openedMs = new Date(room.voting_opened_at).getTime();
      const endsMs = new Date(room.voting_ends_at).getTime();
      const duration = (endsMs - openedMs) / 1000;
      const elapsed = (Date.now() - openedMs) / 1000;
      weight = Math.max(0.5, 1.0 - (Math.max(0, elapsed) / duration) * 0.5);
    }

    const { error } = await supabase.from("votes").insert({
      room_id: room.id,
      team_id: room.mode === "teams" ? player.team_id : null,
      player_id: player.id,
      round: room.current_round,
      choice,
    });
    if (!error) {
      setMyVote(choice);
      setMyVoteWeight(Math.round(weight * 100) / 100);
    }
    setVoting(false);
  }

  if (loading) {
    return (
      <main className="min-h-screen bg-ink flex items-center justify-center">
        <p className="font-display text-muted uppercase tracking-widest text-sm animate-pulse">
          Connecting…
        </p>
      </main>
    );
  }

  if (!room) {
    return (
      <main className="min-h-screen bg-ink flex flex-col items-center justify-center px-4 gap-4">
        <p className="font-display text-red-400 text-center">Room not found: {code}</p>
        <a href="/join" className="btn-secondary">Try again</a>
      </main>
    );
  }

  const myTeam = teams.find((t) => t.id === player?.team_id);
  const ghost = teams.length > 0 && teams.every((t) => t.collapsed);
  const card = room.current_round > 0 ? getCard(room.current_round) : null;
  const totalPlayers = votes.length; // approximate
  const myTeamVotes = myTeam
    ? votes.filter((v) => v.team_id === myTeam.id)
    : votes;

  return (
    <main className="min-h-screen bg-ink flex flex-col">
      {/* Top bar */}
      <div className="border-b border-white/10 px-4 py-3 flex items-center justify-between flex-shrink-0">
        <span className="font-display text-accent tracking-widest text-sm">{code}</span>
        {myTeam && (
          <span className="font-display text-xs text-muted">{myTeam.name}</span>
        )}
        {room.current_round > 0 && (
          <span className="round-badge">{room.current_round}</span>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-5 max-w-sm mx-auto w-full space-y-5">

        {/* ============ LOBBY / TEAM SELECT ============ */}
        {room.phase === "lobby" && room.current_round === 0 && (
          <TeamSelectPanel
            room={room}
            teams={teams}
            player={player}
            myTeam={myTeam}
            joining={joining}
            joinError={joinError}
            onJoin={joinTeam}
          />
        )}

        {/* ============ WAITING FOR ROUND TO START ============ */}
        {room.current_round === 0 && room.phase !== "lobby" && (
          <WaitingScreen message="Waiting for host to start…" />
        )}

        {/* ============ ROUND ACTIVE ============ */}
        {room.current_round > 0 && card && (
          <>
            {/* Need to pick team still */}
            {room.mode === "teams" && !player?.team_id && (
              <TeamSelectPanel
                room={room}
                teams={teams}
                player={player}
                myTeam={undefined}
                joining={joining}
                joinError={joinError}
                onJoin={joinTeam}
              />
            )}

            {/* Waiting for base effect */}
            {room.phase === "lobby" && (
              <WaitingScreen message="Host is applying base effect…" />
            )}

            {/* Waiting for voting */}
            {room.phase === "base_applied" && (
              <div className="space-y-4">
                <div>
                  <p className="section-label mb-1">Round {room.current_round}</p>
                  <h2 className="title-serif text-2xl text-paper">{card.title}</h2>
                </div>
                <div className="card-dark">
                  <DeltaBadge delta={card.baseEffect} label="Base effect applied" />
                </div>
                {myTeam && (
                  <CityStatsCard
                    economy={myTeam.economy}
                    cohesion={myTeam.cohesion}
                    autonomy={myTeam.autonomy}
                    teamName={myTeam.name}
                  />
                )}
                <WaitingScreen message="Waiting for voting to open…" inline />
              </div>
            )}

            {/* Voting open! */}
            {room.phase === "voting_open" && myTeam?.collapsed && !ghost && (
              <div className="border border-amber-500/50 bg-amber-500/5 px-4 py-3">
                <p className="text-amber-400 font-display text-sm uppercase tracking-wider">Ghost city</p>
                <p className="text-xs text-muted mt-1">
                  Your city has collapsed, but you can keep playing. Your votes don&apos;t score, and your ghost city keeps going so you can see what would have happened.
                </p>
              </div>
            )}
            {room.phase === "voting_open" && ghost && (
              <div className="border border-amber-500/50 bg-amber-500/5 px-4 py-3">
                <p className="text-amber-400 font-display text-sm uppercase tracking-wider">Ghost vote</p>
                <p className="text-xs text-muted mt-1">
                  Your city has collapsed. This vote doesn&apos;t score. You&apos;ll see what your choice would have done.
                </p>
              </div>
            )}
            {room.phase === "voting_open" && (
              <VotingPanel
                card={card}
                myVote={myVote}
                myVoteWeight={myVoteWeight}
                selectedOption={selectedOption}
                voting={voting}
                room={room}
                myTeam={myTeam}
                onVote={castVote}
              />
            )}

            {/* Voting closed — waiting for host */}
            {room.phase === "voting_closed" && (
              <div className="space-y-4">
                <div className="card-dark text-center py-6">
                  <p className="font-display text-lg text-paper mb-1">Votes locked</p>
                  {myVote ? (
                    <p className="text-sm text-muted">
                      You voted <span className="text-accent font-display">{myVote}</span>
                    </p>
                  ) : (
                    <p className="text-sm text-muted">You didn&apos;t vote this round</p>
                  )}
                </div>
                {ghost ? (
                  <GhostResults code={code} teamId={myTeam?.id} />
                ) : (
                  <WaitingScreen message="Host is reviewing results…" inline />
                )}
              </div>
            )}

            {/* Net effect applied */}
            {room.phase === "net_applied" && (
              <div className="space-y-4">
                <p className="section-label">Effects applied</p>
                {myTeam && (
                  <CityStatsCard
                    economy={myTeam.economy}
                    cohesion={myTeam.cohesion}
                    autonomy={myTeam.autonomy}
                    teamName={myTeam.name}
                  />
                )}
                {myTeam?.collapsed && (
                  <div className="border border-red-500 px-4 py-3 text-center">
                    <p className="font-display text-red-400 uppercase tracking-wider">City Collapsed</p>
                  </div>
                )}
                {myTeam?.collapsed && !ghost && myTeam.ghost_economy != null && (
                  <div className="space-y-2">
                    <p className="section-label">Your ghost city (doesn&apos;t score)</p>
                    <CityStatsCard
                      economy={myTeam.ghost_economy}
                      cohesion={myTeam.ghost_cohesion ?? 0}
                      autonomy={myTeam.ghost_autonomy ?? 0}
                      teamName={`${myTeam.name} (ghost)`}
                      compact
                    />
                  </div>
                )}
                <WaitingScreen message="Next round starting soon…" inline />
              </div>
            )}
          </>
        )}

        {/* ============ COLLAPSED ============ */}
        {room.phase === "collapsed" && (
          <div className="text-center space-y-4 py-8">
            <p className="title-serif text-3xl text-red-400">City Collapsed</p>
            <p className="text-sm text-muted">Listen to the host reveal the meltdown ending.</p>
          </div>
        )}

        {/* ============ FINISHED ============ */}
        {room.phase === "finished" && (
          <FinishedPanel teams={teams} myTeamId={myTeam?.id} />
        )}
      </div>
    </main>
  );
}

// ============================================================
// Sub-components
// ============================================================

function TeamSelectPanel({
  room,
  teams,
  player,
  myTeam,
  joining,
  joinError,
  onJoin,
}: {
  room: Room;
  teams: Team[];
  player: Player | null;
  myTeam: Team | undefined;
  joining: boolean;
  joinError: string | null;
  onJoin: (teamId: string) => void;
}) {
  return (
    <div className="space-y-5">
      <div>
        <p className="section-label mb-1">Room {room.code}</p>
        <h2 className="font-display text-2xl text-paper">
          {room.mode === "teams" ? "Pick Your City" : "Welcome"}
        </h2>
      </div>

      {room.mode === "teams" ? (
        <div className="space-y-2">
          {teams.map((t) => (
            <button
              key={t.id}
              onClick={() => onJoin(t.id)}
              disabled={joining || myTeam?.id === t.id}
              className={`w-full p-4 border-2 text-left transition-all ${
                myTeam?.id === t.id
                  ? "border-accent bg-accent/10 text-paper"
                  : "border-white/15 text-muted hover:border-white/40 hover:text-paper"
              }`}
            >
              <span className="font-display text-sm uppercase tracking-wider">{t.name}</span>
              {myTeam?.id === t.id && (
                <span className="text-xs text-accent ml-2">✓ Joined</span>
              )}
            </button>
          ))}
        </div>
      ) : (
        <div className="card-dark text-center py-4">
          <p className="text-sm text-muted">One city mode — you&apos;re all in this together.</p>
        </div>
      )}

      {joinError && <p className="text-xs text-red-400 text-center">{joinError}</p>}

      {myTeam && (
        <p className="text-xs text-muted text-center">
          Waiting for the host to start the game…
        </p>
      )}
    </div>
  );
}

function VotingPanel({
  card,
  myVote,
  myVoteWeight,
  selectedOption,
  voting,
  room,
  myTeam,
  onVote,
}: {
  card: ReturnType<typeof getCard>;
  myVote: "A" | "B" | "C" | null;
  myVoteWeight: number | null;
  selectedOption: "A" | "B" | "C" | null;
  voting: boolean;
  room: Room;
  myTeam: Team | undefined;
  onVote: (choice: "A" | "B" | "C") => void;
}) {
  const voted = !!myVote;

  return (
    <div className="space-y-5">
      <div>
        <p className="section-label mb-1">Round {room.current_round} — Vote Now</p>
        <h2 className="title-serif text-xl text-paper">{card.title}</h2>
      </div>

      {room.voting_ends_at && (
        <CountdownTimer endsAt={room.voting_ends_at} />
      )}

      {/* Vote power indicator — only shown before voting */}
      {!voted && room.voting_opened_at && room.voting_ends_at && (
        <VoteWeightIndicator
          votingOpenedAt={room.voting_opened_at}
          votingEndsAt={room.voting_ends_at}
        />
      )}

      {voted ? (
        <div className="card-dark text-center py-6">
          <p className="font-display text-xl text-accent mb-1">Option {myVote}</p>
          <p className="text-sm text-muted">Vote locked in. Waiting for results…</p>
          {myVoteWeight !== null && (
            <p className="font-display text-xs text-muted mt-2 tracking-wider">
              POWER <span className="text-paper">{myVoteWeight.toFixed(2)}×</span>
            </p>
          )}
          <div className="mt-3">
            <DeltaBadge delta={card.options[myVote!]} />
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-muted">Choose one:</p>
          {(["A", "B", "C"] as const).map((opt) => {
            const isSelected = selectedOption === opt;
            return (
              <button
                key={opt}
                onClick={() => onVote(opt)}
                disabled={voting || voted}
                className={`w-full py-7 border-2 transition-all duration-150 active:scale-[1.02] ${
                  isSelected
                    ? "border-accent bg-accent text-white vote-selected"
                    : "border-[#2A2A2A] hover:border-accent/60 text-accent"
                }`}
              >
                <span className="font-display text-4xl tabular-nums">{opt}</span>
              </button>
            );
          })}
        </div>
      )}

      {myTeam && (
        <CityStatsCard
          economy={myTeam.economy}
          cohesion={myTeam.cohesion}
          autonomy={myTeam.autonomy}
          teamName={myTeam.name}
          compact
        />
      )}
    </div>
  );
}

function VoteWeightIndicator({
  votingOpenedAt,
  votingEndsAt,
}: {
  votingOpenedAt: string;
  votingEndsAt: string;
}) {
  const [weight, setWeight] = useState(1.0);

  useEffect(() => {
    const openedMs = new Date(votingOpenedAt).getTime();
    const endsMs = new Date(votingEndsAt).getTime();
    const duration = (endsMs - openedMs) / 1000;

    function update() {
      const elapsed = (Date.now() - openedMs) / 1000;
      const w = Math.max(0.5, 1.0 - (Math.max(0, elapsed) / duration) * 0.5);
      setWeight(w);
    }

    update();
    const id = setInterval(update, 200);
    return () => clearInterval(id);
  }, [votingOpenedAt, votingEndsAt]);

  // 100% bar at 1.0×, 0% bar at 0.5×
  const pct = ((weight - 0.5) / 0.5) * 100;
  const isHigh = pct > 60;
  const isMid = pct > 30;
  const colorText = isHigh ? "text-green-400" : isMid ? "text-yellow-400" : "text-amber-500";
  const colorBar = isHigh ? "bg-green-500" : isMid ? "bg-yellow-500" : "bg-amber-500";

  return (
    <div className="card-dark space-y-2">
      <div className="flex items-center justify-between">
        <span className="section-label">Vote power</span>
        <span className={`font-display text-lg tabular-nums ${colorText}`}>
          {weight.toFixed(2)}×
        </span>
      </div>
      <div className="stat-bar-track h-2">
        <div
          className={`h-full transition-all duration-200 ${colorBar}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="text-xs text-muted">Vote early — power decreases as time runs out</p>
    </div>
  );
}

function WaitingScreen({
  message,
  inline = false,
}: {
  message: string;
  inline?: boolean;
}) {
  const content = (
    <p className="font-display text-sm text-muted uppercase tracking-widest animate-pulse text-center">
      {message}
    </p>
  );

  if (inline) return content;

  return (
    <div className="flex items-center justify-center py-12">{content}</div>
  );
}

function FinishedPanel({
  teams,
  myTeamId,
}: {
  teams: Team[];
  myTeamId?: string;
}) {
  const sorted = [...teams].sort(
    (a, b) => b.economy + b.cohesion + b.autonomy - (a.economy + a.cohesion + a.autonomy)
  );

  return (
    <div className="space-y-5 py-4">
      <div className="text-center">
        <p className="section-label mb-1">Game Over</p>
        <h2 className="title-serif text-2xl text-paper">Final Standings</h2>
      </div>

      <div className="space-y-2">
        {sorted.map((t, i) => {
          const total = t.economy + t.cohesion + t.autonomy;
          const isMe = t.id === myTeamId;
          return (
            <div
              key={t.id}
              className={`card-dark flex items-center gap-3 ${
                isMe ? "border-accent/50" : ""
              }`}
            >
              <span className="font-display text-xl text-muted">{i + 1}</span>
              <div className="flex-1">
                <p className={`font-display text-sm ${isMe ? "text-accent" : "text-paper"}`}>
                  {t.name} {isMe && "(You)"}
                </p>
                <p className="text-xs text-muted">
                  E{t.economy} · C{t.cohesion} · A{t.autonomy}
                </p>
              </div>
              <span className="font-display text-lg text-paper">{total}</span>
            </div>
          );
        })}
      </div>

      <p className="text-xs text-muted text-center">
        Thanks for playing Out of Joint!
      </p>
    </div>
  );
}
