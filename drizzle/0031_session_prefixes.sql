-- The group is a projection of all settled requests, including rows before branching.
-- Keep the old arrays readable for rollback. New branches store each new prefix once.
ALTER TABLE "LiteLLM_Sessions" ADD COLUMN request_count bigint NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "LiteLLM_SessionBranches"
  ADD COLUMN scope_id text,
  ADD COLUMN base_depth integer NOT NULL DEFAULT 0,
  ADD COLUMN head_depth integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE "LiteLLM_SessionPrefixes" (
  prefix_id text PRIMARY KEY,
  branch_id text NOT NULL REFERENCES "LiteLLM_SessionBranches"(branch_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX idx_session_prefixes_branch ON "LiteLLM_SessionPrefixes"(branch_id);
--> statement-breakpoint
CREATE INDEX idx_spend_logs_session_branch ON "LiteLLM_SpendLogs"(session_group_key, branch_id);
--> statement-breakpoint
-- Serialize the initial projection with writes, including deployments with an external writer.
LOCK TABLE "LiteLLM_SpendLogs" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO "LiteLLM_Sessions"(session_key,request_count,created_at)
  SELECT session_group_key, count(*), min("startTime") AT TIME ZONE 'UTC'
  FROM "LiteLLM_SpendLogs" WHERE session_group_key IS NOT NULL GROUP BY session_group_key
  ON CONFLICT(session_key) DO UPDATE SET request_count=EXCLUDED.request_count,created_at=EXCLUDED.created_at;
--> statement-breakpoint
CREATE FUNCTION litellm_track_session() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior text;
  next_key text;
  old_branch text;
  next_branch text;
BEGIN
  IF TG_OP <> 'INSERT' THEN prior := OLD.session_group_key; old_branch := OLD.branch_id; END IF;
  IF TG_OP <> 'DELETE' THEN next_key := NEW.session_group_key; next_branch := NEW.branch_id; END IF;
  IF prior IS DISTINCT FROM next_key THEN
    IF prior IS NOT NULL THEN
      UPDATE "LiteLLM_Sessions" SET request_count=request_count-1 WHERE session_key=prior;
    END IF;
    IF next_key IS NOT NULL THEN
      INSERT INTO "LiteLLM_Sessions" AS s(session_key,request_count) VALUES(next_key,1)
        ON CONFLICT(session_key) DO UPDATE SET request_count=s.request_count+1;
    END IF;
  END IF;
  IF TG_OP='UPDATE' AND prior IS DISTINCT FROM next_key AND old_branch=next_branch THEN
    -- An edited session key invalidates membership. The nested trigger decrements once.
    UPDATE "LiteLLM_SpendLogs" SET branch_id=NULL WHERE request_id=NEW.request_id;
  END IF;
  IF old_branch IS DISTINCT FROM next_branch THEN
    IF old_branch IS NOT NULL THEN
      UPDATE "LiteLLM_SessionBranches" SET request_count=request_count-1
        WHERE branch_id=old_branch AND scope_id IS NOT NULL;
    END IF;
    IF next_branch IS NOT NULL THEN
      UPDATE "LiteLLM_SessionBranches" SET request_count=request_count+1
        WHERE branch_id=next_branch AND scope_id IS NOT NULL;
    END IF;
  END IF;
  -- Keep prefixes that are still ancestors of visible children. Reclaim the whole tree
  -- once the last log has been removed (including out-of-order retention deletes).
  IF prior IS NOT NULL AND prior IS DISTINCT FROM next_key AND
    EXISTS(SELECT 1 FROM "LiteLLM_Sessions" WHERE session_key=prior AND request_count=0) THEN
    DELETE FROM "LiteLLM_SessionBranches" WHERE session_key=prior;
    DELETE FROM "LiteLLM_Sessions" WHERE session_key=prior;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER litellm_session_counts AFTER INSERT OR DELETE OR UPDATE OF branch_id,metadata,session_id,request_id
ON "LiteLLM_SpendLogs" FOR EACH ROW EXECUTE FUNCTION litellm_track_session();
--> statement-breakpoint
-- All prefixes of a known sequence exist. Binary search takes logarithmically many
-- indexed probes even for a long conversation with many sibling branches.
CREATE FUNCTION litellm_assign_branch(rid text, group_key text, owner_scope text, path_ids text[], proposed_id text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  lo integer := 0;
  hi integer := cardinality(path_ids);
  depth integer := hi;
  probe integer;
  candidate text;
  owner_id text;
  owner_depth integer;
  target text;
  existing text;
BEGIN
  IF depth IS NULL OR depth=0 THEN RETURN NULL; END IF;
  SELECT branch_id INTO existing FROM "LiteLLM_SpendLogs"
    WHERE request_id=rid AND session_group_key=group_key FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF existing IS NOT NULL AND EXISTS(SELECT 1 FROM "LiteLLM_SessionBranches"
      WHERE branch_id=existing AND scope_id IS NOT NULL) THEN RETURN existing; END IF;
  -- The insert trigger already owns this lock for a new request. Replays take it too.
  PERFORM 1 FROM "LiteLLM_Sessions" WHERE session_key=group_key FOR UPDATE;
  WHILE lo < hi LOOP
    probe := (lo+hi+1)/2;
    SELECT branch_id INTO candidate FROM "LiteLLM_SessionPrefixes" WHERE prefix_id=path_ids[probe];
    IF FOUND THEN lo := probe; owner_id := candidate;
    ELSE hi := probe-1; END IF;
  END LOOP;
  IF owner_id IS NOT NULL THEN
    SELECT head_depth INTO STRICT owner_depth FROM "LiteLLM_SessionBranches"
      WHERE branch_id=owner_id AND session_key=group_key AND scope_id=owner_scope;
  END IF;
  IF lo=depth OR lo=owner_depth THEN
    -- A delayed ancestor or a retry cannot shorten the tip or create a child.
    target := owner_id;
    UPDATE "LiteLLM_SessionBranches" SET head_depth=greatest(head_depth,depth),
       last_request_id=CASE WHEN depth>=head_depth THEN rid ELSE last_request_id END,
       updated_at=clock_timestamp() WHERE branch_id=target;
  ELSE
    target := proposed_id;
    INSERT INTO "LiteLLM_SessionBranches"(branch_id,session_key,scope_id,parent_branch_id,base_depth,head_depth,first_request_id,last_request_id)
      VALUES(target,group_key,owner_scope,owner_id,lo,depth,rid,rid);
  END IF;
  IF lo < depth THEN
    INSERT INTO "LiteLLM_SessionPrefixes"(prefix_id,branch_id)
      SELECT unnest(path_ids[lo+1:depth]),target;
  END IF;
  UPDATE "LiteLLM_SpendLogs" SET branch_id=target WHERE request_id=rid;
  RETURN target;
END $$;

--> statement-breakpoint
-- Restricted to the maintenance script. Retain the previous link for each repaired log.
CREATE TABLE "LiteLLM_SessionBranchRepairs" (
  request_id text PRIMARY KEY REFERENCES "LiteLLM_SpendLogs"(request_id) ON DELETE CASCADE,
  old_branch_id text,
  new_branch_id text NOT NULL,
  repaired_at timestamptz NOT NULL DEFAULT now()
);
