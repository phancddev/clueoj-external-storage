ALTER TABLE problem_usage
  ADD COLUMN transient_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN retry_dirty_version bigint,
  ADD COLUMN snapshot_retry_at timestamptz;

CREATE OR REPLACE FUNCTION track_snapshot_job_outcome() RETURNS trigger AS $fn$
DECLARE
  current_dirty_version BIGINT;
  permanent_failure BOOLEAN;
BEGIN
  IF NEW.job_type <> 'snapshot' OR NEW.problem_id IS NULL
     OR NEW.state = OLD.state THEN
    RETURN NEW;
  END IF;
  IF NEW.state IN ('completed', 'failed', 'cancelled') THEN
    SELECT dirty_version INTO current_dirty_version FROM problems
      WHERE external_id = NEW.problem_id FOR UPDATE;
    INSERT INTO problem_usage (problem_id, snapshot_schedule_round)
      VALUES (NEW.problem_id, 1)
      ON CONFLICT (problem_id) DO UPDATE SET
        snapshot_schedule_round = problem_usage.snapshot_schedule_round + 1;
  END IF;
  IF OLD.result->>'dirty_version' IS NOT NULL AND
     OLD.result->>'dirty_version' <> current_dirty_version::text THEN
    RETURN NEW;
  END IF;
  IF NEW.state = 'failed' AND lower(coalesce(NEW.error_code, '')) = 'r2_error' THEN
    UPDATE problem_usage
       SET transient_failures = CASE WHEN retry_dirty_version = current_dirty_version
             THEN LEAST(transient_failures + 1, 8) ELSE 1 END,
           retry_dirty_version = current_dirty_version,
           snapshot_retry_at = now() + interval '1 minute' * (1 + random()) *
             power(2, CASE WHEN retry_dirty_version = current_dirty_version
                           THEN LEAST(transient_failures, 7) ELSE 0 END)
     WHERE problem_id = NEW.problem_id;
  ELSIF NEW.state = 'completed' THEN
    UPDATE problem_usage SET transient_failures = 0, snapshot_retry_at = NULL,
      retry_dirty_version = NULL WHERE problem_id = NEW.problem_id;
  END IF;
  permanent_failure :=
    NEW.state = 'failed' AND (
      lower(coalesce(NEW.error_code, '')) IN ('manifest_integrity', 'problem_folder_missing')
      OR (lower(coalesce(NEW.error_code, '')) = 'job_failed'
          AND coalesce(NEW.error_message, '') ILIKE '%manifest integrity error%')
    );
  IF NEW.state = 'completed' OR permanent_failure THEN
    INSERT INTO problem_usage (problem_id, snapshot_failure_count, last_snapshot_failed_at)
      VALUES (NEW.problem_id, CASE WHEN permanent_failure THEN 1 ELSE 0 END,
              CASE WHEN permanent_failure THEN now() ELSE NULL END)
      ON CONFLICT (problem_id) DO UPDATE SET
        snapshot_failure_count = CASE WHEN permanent_failure
          THEN LEAST(problem_usage.snapshot_failure_count::bigint + 1, 2147483647)::int
          ELSE 0 END,
        last_snapshot_failed_at = CASE WHEN permanent_failure THEN now() ELSE NULL END;
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
