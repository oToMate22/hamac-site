-- Retour arrière de 20261209090000_lead_notifications.sql — ÉTAPE 1 / 2 : bascule et vidange.
-- À exécuter seulement sur décision explicite. Ne supprime rien, ne touche à aucune demande.
--
-- Effet :
--   - les NOUVELLES demandes repartent par le circuit d'origine (trigger d'origine à l'identique) ;
--     la nouvelle notify-lead les traite en mode compatibilité (appel sans `id`) ;
--   - les notifications déjà suivies et non terminées (pending, failed, sending) continuent
--     d'être traitées par pg_cron et notify-lead : aucune ne devient orpheline ;
--   - le filet de sécurité ne recrée plus de suivi (les nouvelles demandes n'en ont pas besoin).
--
-- Ensuite : attendre que la requête de contrôle ci-dessous renvoie 0 (en général quelques
-- minutes ; au plus environ 4 h 30 si des envois sont en délai de nouvel essai), puis lancer
-- rollback-2-finalize.sql. Ne PAS redéployer l'ancienne notify-lead avant l'étape 2.
--
--   select status, count(*) from public.lead_notifications
--    where status in ('pending', 'sending', 'failed') group by 1;

update private.notification_settings set backfill_enabled = false where id;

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

notify pgrst, 'reload schema';
