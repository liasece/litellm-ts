-- When previously repaired histories join, retain intermediate states in addition
-- to the original mapping. Only the offline repair tool writes this column.
ALTER TABLE "LiteLLM_SessionContinuityRepairs" ADD COLUMN prior_links jsonb;
