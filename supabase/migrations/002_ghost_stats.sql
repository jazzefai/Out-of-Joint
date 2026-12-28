-- Ghost city stats: a collapsed team keeps playing for no points.
-- Nullable: null means the team has not collapsed (or has not been ghosted yet).
alter table teams
  add column if not exists ghost_economy int,
  add column if not exists ghost_cohesion int,
  add column if not exists ghost_autonomy int;
