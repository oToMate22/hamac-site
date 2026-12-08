-- Supervision externe des notifications de formulaires — OPTIONNELLE, NON APPLIQUÉE.
-- À exécuter seulement après la migration 20261209090000_lead_notifications.sql et sur décision.
--
-- Principe (« dead man's switch », indépendant de Resend et de notify-lead) :
--   toutes les 10 minutes, pg_cron appelle l'URL de ping d'un contrôle Healthchecks.io
--   (offre gratuite) :
--     - <url>       si tout va bien ;
--     - <url>/fail  si une notification est en attente depuis plus de 30 min, ou si une
--                   notification agence est en échec définitif sans alerte envoyée (7 jours).
--   Healthchecks.io prévient Tristan (e-mail envoyé par Healthchecks.io lui-même, SMS ou
--   messagerie en option) en cas de /fail OU d'absence de ping : base arrêtée, pg_cron ou
--   pg_net en panne, Resend hors service.
--
-- Prérequis (manipulation humaine, jamais dans Git) :
--   select vault.create_secret('https://hc-ping.com/<uuid-du-contrôle>', 'healthcheck_ping_url');
-- Réglage du contrôle dans Healthchecks.io : période 10 min, délai de grâce 20 min.
-- Sans le secret Vault, la fonction ne fait rien (aucune erreur).
-- Retrait : select cron.unschedule('hamac-notifications-heartbeat');
--           drop function if exists private.notification_heartbeat();

create or replace function private.notification_heartbeat()
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, private, vault, net
as $$
declare
  v_url text;
  v_bad boolean;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'healthcheck_ping_url' limit 1;
  if v_url is null or v_url !~ '^https://hc-ping\.com/' then
    return 'non configuré';
  end if;
  select exists (select 1 from public.lead_notifications
                  where status in ('pending', 'sending', 'failed')
                    and created_at < pg_catalog.now() - interval '30 minutes')
      or exists (select 1 from public.lead_notifications
                  where kind = 'agency' and status = 'dead' and alerted_at is null
                    and created_at > pg_catalog.now() - interval '7 days')
    into v_bad;
  perform net.http_get(
    url := v_url || case when v_bad then '/fail' else '' end,
    timeout_milliseconds := 10000
  );
  return case when v_bad then 'fail' else 'ok' end;
exception
  when others then
    raise warning 'notification_heartbeat: %', sqlerrm;
    return 'erreur';
end;
$$;

revoke all on function private.notification_heartbeat() from public, anon, authenticated;

do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'hamac-notifications-heartbeat';
  perform cron.schedule('hamac-notifications-heartbeat', '*/10 * * * *', 'select private.notification_heartbeat()');
end;
$$;
