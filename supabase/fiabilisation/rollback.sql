-- Retour arrière de 20261209090000_lead_notifications.sql.
-- À exécuter seulement sur décision explicite. Ne touche à aucune demande.
-- Ordre : 1) exécuter ce fichier (la nouvelle notify-lead passe en mode compatibilité),
--        2) seulement ensuite, si voulu, redéployer l'ancienne notify-lead (commit avant fusion).
-- Jamais l'inverse : le balayage cron envoyé à l'ancienne fonction produirait un e-mail vide.
-- Le suivi (public.lead_notifications) est conservé par défaut pour l'analyse :
-- décommenter la dernière section pour le supprimer.

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'hamac-lead-notifications';
  end if;
end;
$$;

-- Trigger : comportement d'avant (appel direct, ancienne clé service_role).
create or replace function private.notify_form_submission()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, private, net, vault
as $$
declare
  secret text;
  endpoint constant text := 'https://lxkhozdshbpdjnanbnzi.supabase.co/functions/v1/notify-lead';
begin
  select ds.decrypted_secret into secret
    from vault.decrypted_secrets as ds
   where ds.name = 'service_role'
   limit 1;
  if secret is null or length(secret) = 0 then
    raise warning 'notify_form: vault secret service_role absent';
    return new;
  end if;
  perform net.http_post(
    url := endpoint,
    body := jsonb_build_object('table', TG_TABLE_NAME, 'record', to_jsonb(new)),
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || secret, 'apikey', secret),
    timeout_milliseconds := 5000
  );
  return new;
exception
  when others then
    raise warning 'notify_form: %', sqlerrm;
    return new;
end;
$$;

drop function if exists public.notification_health();
drop function if exists public.notification_mark_alerted(uuid);
drop function if exists public.notification_complete(uuid, text, integer, text, text);
drop function if exists public.notification_claim(text, uuid, integer);
drop function if exists private.notification_sweep();
drop function if exists private.notification_kick(jsonb);
drop function if exists private.notification_headers();
drop function if exists private.notification_enqueue(text, uuid, text);
drop function if exists private.notification_form(text, text);

-- drop table if exists public.lead_notifications;
-- drop table if exists private.notification_settings;

-- Recharge le cache de schéma de l'API (nouvelles fonctions RPC visibles immédiatement).
notify pgrst, 'reload schema';
