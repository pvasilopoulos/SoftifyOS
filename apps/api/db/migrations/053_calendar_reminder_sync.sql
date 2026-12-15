-- Calendar sync: the reminder («Reminder before») goes to Google / Outlook too, so changing only the reminder
-- re-sends the event. Same function as in 040, with remind_before_min among the fields that matter.
CREATE OR REPLACE FUNCTION calendar_sync_enqueue() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  rec crm_activities;
  owners uuid[];
BEGIN
  rec := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  owners := ARRAY[]::uuid[];
  IF TG_OP <> 'INSERT' AND OLD.owner_id IS NOT NULL THEN owners := owners || OLD.owner_id; END IF;
  IF TG_OP <> 'DELETE' AND NEW.owner_id IS NOT NULL AND NOT (NEW.owner_id = ANY(owners)) THEN owners := owners || NEW.owner_id; END IF;
  -- Only fields that show in a calendar matter
  IF TG_OP = 'UPDATE' AND OLD.owner_id IS NOT DISTINCT FROM NEW.owner_id AND OLD.subject = NEW.subject
     AND OLD.body IS NOT DISTINCT FROM NEW.body AND OLD.location IS NOT DISTINCT FROM NEW.location
     AND OLD.due_at IS NOT DISTINCT FROM NEW.due_at AND OLD.duration_min = NEW.duration_min AND OLD.all_day = NEW.all_day
     AND OLD.status = NEW.status AND OLD.customer_id IS NOT DISTINCT FROM NEW.customer_id
     AND OLD.remind_before_min IS NOT DISTINCT FROM NEW.remind_before_min THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM calendar_connections c WHERE c.tenant_id = rec.tenant_id AND c.user_id = ANY(owners)
             AND c.status = 'active' AND c.push_enabled) THEN
    INSERT INTO jobs (kind, payload, run_at)
    VALUES ('calendar_push', jsonb_build_object('tenantId', rec.tenant_id, 'activityId', rec.id), now() + interval '3 seconds');
  END IF;
  RETURN NULL;
END $$;
