-- Enable PostGIS. We store positions as geography(Point,4326) so that distance
-- functions return metres directly. This is the first migration so every later
-- table can reference the geography type.
CREATE EXTENSION IF NOT EXISTS postgis;
