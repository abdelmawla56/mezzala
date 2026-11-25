-- migrate:up
CREATE UNIQUE INDEX tagging_pass_user_match_open_idx
  ON tagging_pass (club_id, match_id, user_id)
  WHERE status = 'open';

-- migrate:down
DROP INDEX IF EXISTS tagging_pass_user_match_open_idx;
