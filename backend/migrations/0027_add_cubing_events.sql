-- Practice history for the Learn Cubing app (ojasprabhune.github.io/learncubing).
-- Append-only: the app works out every number it shows by replaying these, so
-- nothing here is ever updated, and undoing something is another row.
-- `id` comes from the app, so sending the same event twice is harmless.
-- `seq` is the order of arrival, so a device can ask for only what it hasn't seen.
CREATE TABLE cubing_events (
    seq bigserial PRIMARY KEY,
    id uuid NOT NULL UNIQUE,
    body jsonb NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now()
);
