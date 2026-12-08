-- Retour arrière de 20261209090000_lead_notifications.sql — ÉTAPE 2 / 2 : finalisation.
-- Prérequis : rollback-1-drain.sql exécuté ET plus aucune notification ouverte.
-- Le script REFUSE de s'exécuter s'il reste des notifications pending, sending ou failed.
--
-- Cas exceptionnel (envoi impossible à terminer, notify-lead hors service) : forcer avec
--   select set_config('hamac.rollback_force', 'on', false);
-- dans la même session, juste avant ce fichier. Les notifications restantes passent alors
-- en `dead` (rollback_abandoned) et sont toutes signalées dans delivery_failures : aucune ne
-- disparaît en silence. Elles devront être transmises à la main.
--
-- Le suivi (public.lead_notifications) est conservé pour l'analyse et pour une réapplication.
-- Ensuite seulement, si voulu : redéployer l'ancienne notify-lead.

do $$
declare
  v_open integer;
  v_force boolean := coalesce(current_setting('hamac.rollback_force', true), '') = 'on';
  v_unalerted integer;
  r record;
begin
  select count(*) into v_open from public.lead_notifications
   where status in ('pending', 'sending', 'failed');
  if v_open > 0 and not v_force then
    raise exception 'Retour arrière refusé : % notification(s) encore en cours. Attendre la vidange (étape 1) ou forcer (voir en-tête).', v_open;
  end if;
  if v_open > 0 then
    for r in
      update public.lead_notifications
         set status = 'dead', last_error = 'rollback_abandoned', claimed_at = null, claim_token = null,
             escalated_at = coalesce(escalated_at, pg_catalog.now()), updated_at = pg_catalog.now()
       where status in ('pending', 'sending', 'failed')
      returning form, kind, (escalated_at = updated_at) as newly
    loop
      if r.newly then
        insert into public.delivery_failures (form, stage, reason)
        values (r.form, case when r.kind = 'agency' then 'agency_notify' else 'prospect_confirm' end, 'send_failed');
      end if;
    end loop;
    raise warning 'Retour arrière forcé : % notification(s) abandonnée(s), signalée(s) dans delivery_failures.', v_open;
  end if;
  select count(*) into v_unalerted from public.lead_notifications
   where kind = 'agency' and status = 'dead' and alerted_at is null;
  if v_unalerted > 0 then
    raise warning '% échec(s) agence sans alerte e-mail : visibles dans delivery_failures (tableau de bord).', v_unalerted;
  end if;

  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'hamac-lead-notifications';
  end if;
end;
$$;

drop function if exists public.notification_health();
drop function if exists public.notification_mark_alerted(uuid);
drop function if exists public.notification_claim_alerts(integer);
drop function if exists public.notification_complete(uuid, uuid, text, integer, text, text);
drop function if exists public.notification_complete(uuid, text, integer, text, text);
drop function if exists public.notification_claim(text, uuid, integer);
drop function if exists private.notification_sweep();
drop function if exists private.notification_kick(jsonb);
drop function if exists private.notification_headers();
drop function if exists private.notification_enqueue(text, uuid, text);
drop function if exists private.notification_form(text, text);

-- drop table if exists public.lead_notifications;
-- drop table if exists private.notification_settings;

notify pgrst, 'reload schema';
