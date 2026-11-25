-- Keep the run table in place: memory and inbox provenance reference it.
ALTER TABLE hv_subagent_runs ADD parent_run_id text REFERENCES hv_subagent_runs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE hv_subagent_runs ADD child_label text;
--> statement-breakpoint
ALTER TABLE hv_subagent_runs ADD instrument text;
--> statement-breakpoint
ALTER TABLE hv_subagent_runs ADD start_hash text;
--> statement-breakpoint
ALTER TABLE hv_subagent_runs ADD phase text NOT NULL DEFAULT 'queued' CONSTRAINT hv_subagent_runs_phase CHECK (phase IN ('queued','executing','waiting','settled'));
--> statement-breakpoint
ALTER TABLE hv_subagent_runs ADD deadline_at integer;
--> statement-breakpoint
ALTER TABLE hv_subagent_runs ADD delivered_at integer;
--> statement-breakpoint
-- Existing records remain top-level assignments. Null deadlines retain the
-- historical created_at + frozen config.timeoutSeconds deadline convention.
UPDATE hv_subagent_runs SET phase = CASE
  WHEN status='queued' THEN 'queued'
  WHEN status='running' THEN 'executing'
  ELSE 'settled'
END;
--> statement-breakpoint
DROP INDEX hv_subagent_runs_active_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX hv_subagent_runs_active_idx ON hv_subagent_runs(subagent_id)
  WHERE parent_run_id IS NULL AND status IN ('queued','running');
--> statement-breakpoint
CREATE INDEX hv_subagent_runs_parent_idx ON hv_subagent_runs(parent_run_id,created_at);
--> statement-breakpoint
CREATE INDEX hv_subagent_runs_execution_idx ON hv_subagent_runs(agent_id,phase,created_at)
  WHERE status IN ('queued','running');
--> statement-breakpoint
-- ALTER TABLE cannot add a composite FK. The parent FK handles deletion;
-- these triggers enforce the remaining same-Agent/same-worker relationship.
CREATE TRIGGER hv_subagent_runs_parent_insert BEFORE INSERT ON hv_subagent_runs
WHEN NEW.parent_run_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'Background task parent must be a top-level run of the same Agent and worker')
  WHERE NEW.parent_run_id=NEW.id OR NOT EXISTS (
    SELECT 1 FROM hv_subagent_runs p WHERE p.id=NEW.parent_run_id
      AND p.agent_id=NEW.agent_id AND p.subagent_id=NEW.subagent_id AND p.parent_run_id IS NULL
  );
  SELECT RAISE(ABORT,'Background task limit is 32 per parent assignment')
  WHERE (SELECT count(*) FROM hv_subagent_runs WHERE parent_run_id=NEW.parent_run_id)>=32;
END;
--> statement-breakpoint
CREATE TRIGGER hv_subagent_runs_parent_update BEFORE UPDATE OF id,agent_id,subagent_id,parent_run_id ON hv_subagent_runs BEGIN
  SELECT RAISE(ABORT,'Background task parent must be a top-level run of the same Agent and worker')
  WHERE NEW.parent_run_id IS NOT NULL AND (NEW.parent_run_id=NEW.id OR NOT EXISTS (
    SELECT 1 FROM hv_subagent_runs p WHERE p.id=NEW.parent_run_id
      AND p.agent_id=NEW.agent_id AND p.subagent_id=NEW.subagent_id AND p.parent_run_id IS NULL
  ));
  SELECT RAISE(ABORT,'Background task ancestry must remain one level with the same Agent and worker')
  WHERE EXISTS (
    SELECT 1 FROM hv_subagent_runs c WHERE c.parent_run_id=OLD.id
      AND (NEW.parent_run_id IS NOT NULL OR c.agent_id!=NEW.agent_id OR c.subagent_id!=NEW.subagent_id)
  );
  SELECT RAISE(ABORT,'Background task limit is 32 per parent assignment')
  WHERE NEW.parent_run_id IS NOT NULL AND NEW.parent_run_id IS NOT OLD.parent_run_id
    AND (SELECT count(*) FROM hv_subagent_runs WHERE parent_run_id=NEW.parent_run_id AND id!=OLD.id)>=32;
END;
