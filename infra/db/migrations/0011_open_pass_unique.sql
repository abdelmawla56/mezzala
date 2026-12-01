-- migrate:up
-- Close any pre-existing duplicate open passes (keeping the newest id open) before enforcing uniqueness
UPDATE tagging_pass
   SET status = 'abandoned'
 WHERE id IN (
   SELECT id
     FROM (
       SELECT id,
              ROW_NUMBER() OVER (PARTITION BY club_id, match_id, user_id ORDER BY id DESC) AS rn
         FROM tagging_pass
        WHERE status = 'open'
     ) dup
    WHERE rn > 1
 );

CREATE UNIQUE INDEX tagging_pass_user_match_open_idx
  ON tagging_pass (club_id, match_id, user_id)
  WHERE status = 'open';

-- migrate:down
DROP INDEX IF EXISTS tagging_pass_user_match_open_idx;
