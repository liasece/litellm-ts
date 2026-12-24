-- A logical conversation can span several immutable input paths. Raw snapshots and
-- the existing prefix ownership index retain their original meaning.
ALTER TABLE "LiteLLM_SpendLogs"
 ADD COLUMN session_kind text NOT NULL DEFAULT 'main',
 ADD COLUMN snapshot_branch_id text,
 ADD COLUMN session_checkpoint text;
--> statement-breakpoint
ALTER TABLE "LiteLLM_SessionBranches" ADD COLUMN logical_branch_id text;
--> statement-breakpoint
CREATE INDEX idx_spend_logs_internal_parent ON "LiteLLM_SpendLogs" ((metadata->>'parent_request_id')) WHERE session_kind='internal';
--> statement-breakpoint
CREATE INDEX idx_spend_logs_checkpoint ON "LiteLLM_SpendLogs" (session_group_key,session_checkpoint) WHERE session_checkpoint IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "LiteLLM_SessionContinuityRepairs" (
 request_id text PRIMARY KEY REFERENCES "LiteLLM_SpendLogs"(request_id) ON DELETE CASCADE,
 old_branch_id text, new_branch_id text, old_kind text NOT NULL, old_snapshot text, old_checkpoint text,
 old_redirect text, repaired_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- An optimistic append is accepted only if its last known prefix still owns a tip.
-- Otherwise the caller supplies the complete vector for normal binary search.
CREATE FUNCTION litellm_assign_snapshot(rid text, group_key text, owner_scope text, path_ids text[], proposed_id text,
 anchor_depth integer, anchor_id text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
 lo integer := 0;
 suffix_len integer := cardinality(path_ids);
 hi integer := suffix_len;
 depth integer := suffix_len+anchor_depth;
 probe integer;
 candidate text;
 owner_id text;
 owner_depth integer;
 target text;
 existing text;
 logical_id text;
BEGIN
 SELECT branch_id INTO existing FROM "LiteLLM_SpendLogs"
    WHERE request_id=rid AND session_group_key=group_key FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF existing IS NOT NULL AND EXISTS(SELECT 1 FROM "LiteLLM_SessionBranches"
      WHERE branch_id=existing AND scope_id=owner_scope AND session_key=group_key) THEN RETURN existing; END IF;
 PERFORM 1 FROM "LiteLLM_Sessions" WHERE session_key=group_key FOR UPDATE;
 IF anchor_depth>0 THEN
   SELECT b.branch_id,b.head_depth INTO owner_id,owner_depth
     FROM "LiteLLM_SessionPrefixes" p JOIN "LiteLLM_SessionBranches" b USING(branch_id)
     WHERE p.prefix_id=anchor_id AND b.scope_id=owner_scope AND b.session_key=group_key;
   IF NOT FOUND OR (hi>0 AND owner_depth<>anchor_depth) THEN RETURN NULL; END IF;
 ELSE
   IF hi IS NULL OR hi=0 THEN RETURN NULL; END IF;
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
 END IF;
 IF lo=suffix_len OR lo+anchor_depth=owner_depth THEN
   target := owner_id;
   UPDATE "LiteLLM_SessionBranches" SET head_depth=greatest(head_depth,depth),
     last_request_id=CASE WHEN depth>=head_depth THEN rid ELSE last_request_id END,
     updated_at=clock_timestamp() WHERE branch_id=target
     RETURNING coalesce(logical_branch_id,branch_id) INTO logical_id;
 ELSE
   target := proposed_id;
   logical_id := target;
   INSERT INTO "LiteLLM_SessionBranches"(branch_id,session_key,scope_id,parent_branch_id,base_depth,head_depth,first_request_id,last_request_id)
     VALUES(target,group_key,owner_scope,owner_id,lo,depth,rid,rid);
 END IF;
 IF lo<suffix_len THEN
   INSERT INTO "LiteLLM_SessionPrefixes"(prefix_id,branch_id)
      SELECT unnest(path_ids[lo+1:suffix_len]),target;
 END IF;
 UPDATE "LiteLLM_SpendLogs" SET branch_id=logical_id,snapshot_branch_id=target WHERE request_id=rid;
 RETURN logical_id;
END $$;

--> statement-breakpoint
-- A change to the generated session key clears the logical link via 0031.
-- Clear the corresponding physical hint too, so a later repair cannot revive it.
CREATE FUNCTION litellm_clear_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.snapshot_branch_id := NULL;
  NEW.session_checkpoint := NULL;
  IF NEW.session_kind <> 'internal' THEN NEW.session_kind := 'main'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER litellm_clear_snapshot_link BEFORE UPDATE OF branch_id ON "LiteLLM_SpendLogs"
FOR EACH ROW WHEN (OLD.branch_id IS NOT NULL AND NEW.branch_id IS NULL)
EXECUTE FUNCTION litellm_clear_snapshot();
