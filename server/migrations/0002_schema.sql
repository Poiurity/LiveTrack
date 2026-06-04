-- Core data model (SPEC section 3). UUIDs use the built-in gen_random_uuid()
-- (Postgres 13+). Positions are geography(Point,4326) so distance functions
-- return metres directly.

CREATE TABLE users (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE groups (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  join_code  text NOT NULL UNIQUE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  group_id     uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         text NOT NULL DEFAULT 'member',
  joined_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE location_pings (
  id         bigserial PRIMARY KEY,
  group_id   uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  geom       geography(Point,4326) NOT NULL,
  accuracy_m real,
  speed_mps  real,
  heading_deg real,
  battery    real,
  client_ts  timestamptz,
  server_ts  timestamptz NOT NULL DEFAULT now()
);

-- Indexes from SPEC section 3.
CREATE INDEX location_pings_geom_gist     ON location_pings USING gist (geom);
CREATE INDEX location_pings_group_ts      ON location_pings (group_id, server_ts DESC);
CREATE INDEX location_pings_group_user_ts ON location_pings (group_id, user_id, server_ts DESC);

-- Upserted on every ping so "current positions" and pairwise queries are cheap.
CREATE TABLE latest_locations (
  group_id    uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  geom        geography(Point,4326) NOT NULL,
  speed_mps   real,
  heading_deg real,
  server_ts   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
