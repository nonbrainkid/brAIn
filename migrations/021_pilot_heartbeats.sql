CREATE TABLE IF NOT EXISTS pilot_heartbeats (
  account_id text NOT NULL,
  component text NOT NULL CHECK (component IN ('poller', 'worker', 'reminders')),
  observed_at timestamptz NOT NULL,
  loop_errors integer NOT NULL CHECK (loop_errors >= 0),
  PRIMARY KEY (account_id, component)
);
