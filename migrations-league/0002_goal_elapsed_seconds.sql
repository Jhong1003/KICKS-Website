-- Goal time to the second: seconds since kick-off on the entry phone's match
-- clock (5:20 -> 320), shown as 5'20". NULL when the goal wasn't timed by the
-- clock (the Sheet era, or typed in afterwards). `minute` stays as before
-- (the elapsed minute, 5:20 -> 6) so everything that reads minutes is unchanged.
ALTER TABLE goal_events ADD COLUMN elapsed_s INTEGER CHECK (elapsed_s IS NULL OR elapsed_s BETWEEN 0 AND 3600);
