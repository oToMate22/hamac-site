-- Fiabilisation des notifications de formulaires (A1). NON APPLIQUÉE : ne pas pousser sans validation.
-- Déploiement : la nouvelle notify-lead DOIT être déployée AVANT cette migration
-- (voir docs/fiabilisation-formulaires.md § 6).
--
-- Problème corrigé : une demande pouvait être enregistrée alors que son e-mail
-- agence n'était jamais parti (appel pg_net perdu, clé refusée, fonction injoignable),
-- sans aucune trace.
--
-- Principe :
--   1. Le trigger d'insertion crée, DANS LA MÊME TRANSACTION, une ligne de suivi par
--      e-mail à envoyer (agence, accusé prospect). Si la demande existe, son suivi existe.
--   2. Il appelle ensuite notify-lead (chemin rapide, pg_net, asynchrone).
--   3. notify-lead « réserve » chaque ligne de façon atomique, envoie, puis enregistre
--      le résultat : envoyé, à retenter (avec délai croissant) ou définitivement échoué.
--   4. Toutes les 2 minutes, pg_cron :
--        - recrée le suivi d'une demande qui n'en aurait pas (filet de sécurité),
--        - libère les réservations bloquées (fonction interrompue),
--        - signale dans delivery_failures, une seule fois, tout e-mail non parti après 30 min,
--          même si notify-lead est totalement injoignable (signalement 100 % SQL),
--        - relance notify-lead s'il reste des envois dus.
--   Doublons : une ligne unique par (table, demande, type), réservation exclusive
--   (FOR UPDATE SKIP LOCKED) avec jeton de réservation (une exécution périmée ne peut
--   plus écrire de résultat), et clé d'idempotence Resend stable par (table, demande, type),
--   identique en mode normal et en mode compatibilité. Resend conserve ces clés 24 h.
--   Alerte « échec définitif » : reprise persistante (bail + délai croissant), une seule fois.
--
-- Aucune donnée personnelle dans les nouvelles tables (identifiants, statuts, codes).
-- Les tables des formulaires et submit-form ne changent pas.
-- Authentification trigger/cron -> notify-lead : clé secrète `sb_secret_…` si le secret
-- Vault `notify_secret_key` existe (recommandation Supabase), sinon l'ancienne clé
-- `service_role` (comportement actuel). Voir docs/fiabilisation-formulaires.md.
-- Retour arrière : supabase/fiabilisation/rollback-1-drain.sql puis rollback-2-finalize.sql.

-- ── Réglages (schéma privé, non exposé) ────────────────────────────────────
create table if not exists private.notification_settings (
  id boolean primary key default true check (id),
  endpoint text not null default 'https://lxkhozdshbpdjnanbnzi.supabase.co/functions/v1/notify-lead',
  started_at timestamptz not null default pg_catalog.now(),
  escalate_after interval not null default interval '30 minutes',
  stale_after interval not null default interval '10 minutes',
  backfill_enabled boolean not null default true
);
alter table private.notification_settings add column if not exists backfill_enabled boolean not null default true;
-- (Ré)application : le filet de sécurité ne reprend que les demandes reçues À PARTIR de
-- maintenant. Les demandes reçues entre-temps en mode compatibilité ont déjà été envoyées.
insert into private.notification_settings (id) values (true)
on conflict (id) do update set started_at = pg_catalog.now(), backfill_enabled = true;
revoke all on private.notification_settings from public, anon, authenticated;

-- ── Suivi des envois ───────────────────────────────────────────────────────
create table if not exists public.lead_notifications (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  source_table text not null check (source_table in ('leads', 'estimation_submissions', 'offmarket_submissions')),
  row_id uuid not null,
  form text not null check (form in ('contact', 'bien', 'estimation', 'offmarket')),
  kind text not null check (kind in ('agency', 'prospect')),
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'failed', 'dead', 'skipped')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 6 check (max_attempts between 1 and 20),
  next_attempt_at timestamptz not null default pg_catalog.now(),
  claimed_at timestamptz,
  claim_token uuid,
  first_attempt_at timestamptz,
  sent_at timestamptz,
  last_http integer,
  last_error text check (last_error is null or length(last_error) <= 60),
  provider_id text check (provider_id is null or length(provider_id) <= 100),
  escalated_at timestamptz,
  alerted_at timestamptz,
  alert_attempts integer not null default 0 check (alert_attempts >= 0),
  alert_next_at timestamptz,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint lead_notifications_unique unique (source_table, row_id, kind)
);

-- Ré-application sur une table conservée par un retour arrière.
alter table public.lead_notifications add column if not exists claim_token uuid;
alter table public.lead_notifications add column if not exists first_attempt_at timestamptz;
alter table public.lead_notifications add column if not exists alert_attempts integer not null default 0;
alter table public.lead_notifications add column if not exists alert_next_at timestamptz;

create index if not exists lead_notifications_due_idx
  on public.lead_notifications (next_attempt_at)
  where status in ('pending', 'failed');
create index if not exists lead_notifications_open_idx
  on public.lead_notifications (created_at)
  where status not in ('sent', 'skipped');

alter table public.lead_notifications enable row level security;
revoke all on public.lead_notifications from public, anon, authenticated;
grant select on public.lead_notifications to service_role;

-- Forme du formulaire à partir de la table source.
create or replace function private.notification_form(p_table text, p_type_contact text)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select case
    when p_table = 'estimation_submissions' then 'estimation'
    when p_table = 'offmarket_submissions' then 'offmarket'
    when p_table = 'leads' and p_type_contact in ('contact', 'bien') then p_type_contact
    else null
  end;
$$;

-- Crée les lignes de suivi d'une demande (idempotent).
create or replace function private.notification_enqueue(p_table text, p_row_id uuid, p_type_contact text)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, private
as $$
declare
  v_form text := private.notification_form(p_table, p_type_contact);
  v_count integer;
begin
  if v_form is null or p_row_id is null then
    return 0;
  end if;
  insert into public.lead_notifications (source_table, row_id, form, kind)
  values (p_table, p_row_id, v_form, 'agency'), (p_table, p_row_id, v_form, 'prospect')
  on conflict (source_table, row_id, kind) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- En-têtes d'authentification vers notify-lead : clé secrète si présente, sinon ancienne clé.
create or replace function private.notification_headers()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, vault
as $$
declare
  v_secret text;
  v_legacy text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'notify_secret_key' limit 1;
  if v_secret is not null and length(v_secret) > 0 then
    return jsonb_build_object('Content-Type', 'application/json', 'apikey', v_secret);
  end if;
  select decrypted_secret into v_legacy from vault.decrypted_secrets where name = 'service_role' limit 1;
  if v_legacy is not null and length(v_legacy) > 0 then
    return jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_legacy, 'apikey', v_legacy);
  end if;
  return null;
end;
$$;

-- Appel asynchrone de notify-lead. Ne lève jamais d'erreur : le suivi persiste quoi qu'il arrive.
create or replace function private.notification_kick(p_body jsonb)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, private, net
as $$
declare
  v_headers jsonb := private.notification_headers();
  v_endpoint text;
begin
  select endpoint into v_endpoint from private.notification_settings where id;
  if v_headers is null or v_endpoint is null then
    raise warning 'notification_kick: clé ou adresse absente, envoi laissé au filet de sécurité';
    return false;
  end if;
  perform net.http_post(url := v_endpoint, body := p_body, headers := v_headers, timeout_milliseconds := 20000);
  return true;
exception
  when others then
    raise warning 'notification_kick: %', sqlerrm;
    return false;
end;
$$;

-- Trigger des 3 tables : même nom qu'avant, nouveau comportement.
create or replace function private.notify_form_submission()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, private, public
as $$
declare
  v_type text := to_jsonb(new) ->> 'type_contact';
begin
  -- 1. Suivi persistant. Isolé : un échec ici ne doit pas faire perdre la demande ;
  --    le filet de sécurité (notification_sweep) recréera le suivi.
  begin
    perform private.notification_enqueue(TG_TABLE_NAME, new.id, v_type);
  exception
    when others then
      raise warning 'notify_form: suivi non créé (%), repris par le filet de sécurité', sqlerrm;
  end;
  -- 2. Chemin rapide : identifiants seulement (aucune donnée personnelle dans la file pg_net).
  --    La présence de `id` signale à notify-lead le circuit suivi (jamais le mode compatibilité).
  --    Jamais bloquant : quelle que soit l'erreur, la demande est enregistrée.
  begin
    perform private.notification_kick(
      jsonb_build_object('table', TG_TABLE_NAME, 'id', new.id)
    );
  exception
    when others then
      raise warning 'notify_form: appel rapide impossible (%), repris par le filet de sécurité', sqlerrm;
  end;
  return new;
end;
$$;

-- ── API service_role pour notify-lead ──────────────────────────────────────
-- Réserve les envois dus : ceux d'une demande précise, ou un lot (balayage).
create or replace function public.notification_claim(
  p_table text default null,
  p_row_id uuid default null,
  p_limit integer default 20
)
returns setof public.lead_notifications
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  return query
  with due as (
    select n.id
      from public.lead_notifications n
     where (
             (p_row_id is not null and n.source_table = p_table and n.row_id = p_row_id
              and (n.status = 'pending' or (n.status = 'failed' and n.next_attempt_at <= pg_catalog.now())))
          or (p_row_id is null
              and ((n.status = 'pending' and n.next_attempt_at <= pg_catalog.now())
                or (n.status = 'failed' and n.next_attempt_at <= pg_catalog.now())))
           )
     order by n.created_at
     limit greatest(1, least(coalesce(p_limit, 20), 50))
     for update skip locked
  )
  update public.lead_notifications n
     set status = 'sending',
         attempts = n.attempts + 1,
         claimed_at = pg_catalog.now(),
         claim_token = pg_catalog.gen_random_uuid(),
         first_attempt_at = coalesce(n.first_attempt_at, pg_catalog.now()),
         updated_at = pg_catalog.now()
    from due
   where n.id = due.id
  returning n.*;
end;
$$;

-- Enregistre le résultat d'une tentative. p_outcome : sent | retry | dead | skipped.
-- Renvoie le statut final (une tentative « retry » au-delà de max_attempts devient « dead »).
-- Fencing : seul le détenteur du jeton de la réservation EN COURS peut écrire. Une exécution
-- périmée (réservation libérée puis reprise) reçoit 'stale' et ne modifie rien.
drop function if exists public.notification_complete(uuid, text, integer, text, text);
create or replace function public.notification_complete(
  p_id uuid,
  p_claim_token uuid,
  p_outcome text,
  p_http integer default null,
  p_error text default null,
  p_provider_id text default null
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.lead_notifications;
  v_status text;
  v_delay interval;
begin
  select * into v_row from public.lead_notifications where id = p_id for update;
  if not found then
    return null;
  end if;
  if v_row.status <> 'sending' or v_row.claim_token is distinct from p_claim_token then
    return 'stale';
  end if;

  if p_outcome = 'sent' then
    v_status := 'sent';
  elsif p_outcome = 'skipped' then
    v_status := 'skipped';
  elsif p_outcome = 'dead' or v_row.attempts >= v_row.max_attempts then
    v_status := 'dead';
  else
    v_status := 'failed';
  end if;

  -- 1 min, 5 min, 15 min, 1 h, 3 h : dernier essai environ 4 h 20 après la demande.
  v_delay := case v_row.attempts
    when 1 then interval '1 minute'
    when 2 then interval '5 minutes'
    when 3 then interval '15 minutes'
    when 4 then interval '1 hour'
    else interval '3 hours'
  end;

  update public.lead_notifications
     set status = v_status,
         sent_at = case when v_status = 'sent' then pg_catalog.now() else sent_at end,
         next_attempt_at = case when v_status = 'failed' then pg_catalog.now() + v_delay else next_attempt_at end,
         claimed_at = null,
         claim_token = null,
         last_http = p_http,
         last_error = left(p_error, 60),
         provider_id = coalesce(left(p_provider_id, 100), provider_id),
         updated_at = pg_catalog.now()
   where id = p_id;
  return v_status;
end;
$$;

-- Réserve les alertes « échec définitif agence » à (re)envoyer. Le délai posé à la réservation
-- sert de bail : aucune autre exécution ne la reprend avant son échéance. 12 essais au plus
-- (environ 2 jours) ; le signalement SQL dans delivery_failures existe déjà indépendamment.
create or replace function public.notification_claim_alerts(p_limit integer default 10)
returns setof public.lead_notifications
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  return query
  with due as (
    select n.id
      from public.lead_notifications n
     where n.kind = 'agency' and n.status = 'dead' and n.alerted_at is null
       and n.alert_attempts < 12
       and coalesce(n.alert_next_at, pg_catalog.now()) <= pg_catalog.now()
     order by n.created_at
     limit greatest(1, least(coalesce(p_limit, 10), 50))
     for update skip locked
  )
  update public.lead_notifications n
     set alert_attempts = n.alert_attempts + 1,
         alert_next_at = pg_catalog.now()
           + least(interval '6 hours', interval '5 minutes' * (2 ^ n.alert_attempts)::integer),
         updated_at = pg_catalog.now()
    from due
   where n.id = due.id
  returning n.*;
end;
$$;

-- Marque l'alerte « échec définitif » comme envoyée (une seule par ligne).
create or replace function public.notification_mark_alerted(p_id uuid)
returns boolean
language sql
security definer
set search_path = pg_catalog, public
as $$
  update public.lead_notifications set alerted_at = pg_catalog.now(), updated_at = pg_catalog.now()
   where id = p_id and alerted_at is null
  returning true;
$$;

-- ── Filet de sécurité (pg_cron) ────────────────────────────────────────────
create or replace function private.notification_sweep()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, private
as $$
declare
  v_settings private.notification_settings;
  v_backfilled integer := 0;
  v_released integer := 0;
  v_escalated integer := 0;
  v_due integer := 0;
  v_kicked boolean := false;
  r record;
begin
  select * into v_settings from private.notification_settings where id;

  -- 1. Demandes sans suivi (trigger en échec) depuis la mise en service, sur 7 jours.
  --    Désactivé pendant un retour arrière (les nouvelles demandes partent en mode compatibilité).
  for r in
    select 'leads' as t, l.id, l.type_contact as tc from public.leads l
     where v_settings.backfill_enabled
       and l.created_at >= greatest(v_settings.started_at, pg_catalog.now() - interval '7 days')
       and l.type_contact is not null
       and not exists (select 1 from public.lead_notifications n where n.source_table = 'leads' and n.row_id = l.id)
    union all
    select 'estimation_submissions', e.id, null from public.estimation_submissions e
     where v_settings.backfill_enabled and e.created_at >= greatest(v_settings.started_at, pg_catalog.now() - interval '7 days')
       and not exists (select 1 from public.lead_notifications n where n.source_table = 'estimation_submissions' and n.row_id = e.id)
    union all
    select 'offmarket_submissions', o.id, null from public.offmarket_submissions o
     where v_settings.backfill_enabled and o.created_at >= greatest(v_settings.started_at, pg_catalog.now() - interval '7 days')
       and not exists (select 1 from public.lead_notifications n where n.source_table = 'offmarket_submissions' and n.row_id = o.id)
  loop
    v_backfilled := v_backfilled + private.notification_enqueue(r.t, r.id, r.tc);
  end loop;

  -- 2. Réservations bloquées (fonction interrompue) : remises en file.
  update public.lead_notifications
     set status = case when attempts >= max_attempts then 'dead' else 'failed' end,
         claimed_at = null, claim_token = null, last_error = 'stale_claim', next_attempt_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
   where status = 'sending' and claimed_at < pg_catalog.now() - v_settings.stale_after;
  get diagnostics v_released = row_count;

  -- 3. Signalement unique dans delivery_failures (tableau de bord), sans dépendre de notify-lead
  --    ni de Resend. Concerne l'agence (stage agency_notify) ET l'accusé (prospect_confirm).
  for r in
    update public.lead_notifications
       set escalated_at = pg_catalog.now(), updated_at = pg_catalog.now()
     where escalated_at is null
       and status in ('pending', 'sending', 'failed', 'dead')
       and (status = 'dead' or created_at < pg_catalog.now() - v_settings.escalate_after)
    returning form, kind, attempts, last_error
  loop
    insert into public.delivery_failures (form, stage, reason)
    values (
      r.form,
      case when r.kind = 'agency' then 'agency_notify' else 'prospect_confirm' end,
      case
        when r.attempts = 0 or r.last_error in ('unreachable', 'stale_claim') then 'unreachable'
        when r.kind = 'agency' and r.last_error = 'unconfigured' then 'unconfigured'
        else 'send_failed'
      end
    );
    v_escalated := v_escalated + 1;
  end loop;

  -- 4. Relance s'il reste des envois ou des alertes dus (une demande sans chemin rapide attend 1 min).
  select count(*) into v_due from public.lead_notifications
   where (status = 'pending' and created_at < pg_catalog.now() - interval '1 minute')
      or (status = 'failed' and next_attempt_at <= pg_catalog.now())
      or (kind = 'agency' and status = 'dead' and alerted_at is null and alert_attempts < 12
          and coalesce(alert_next_at, pg_catalog.now()) <= pg_catalog.now());
  if v_due > 0 then
    v_kicked := private.notification_kick(jsonb_build_object('mode', 'sweep'));
  end if;

  return jsonb_build_object('backfilled', v_backfilled, 'released', v_released,
                            'escalated', v_escalated, 'due', v_due, 'kicked', v_kicked);
end;
$$;

-- Lecture agrégée pour le tableau de bord / la supervision (aucune donnée personnelle).
create or replace function public.notification_health()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
    'pending_over_30min', count(*) filter (where status in ('pending', 'sending', 'failed') and created_at < pg_catalog.now() - interval '30 minutes'),
    'dead_agency', count(*) filter (where status = 'dead' and kind = 'agency'),
    'dead_prospect', count(*) filter (where status = 'dead' and kind = 'prospect'),
    'alerts_unsent', count(*) filter (where status = 'dead' and kind = 'agency' and alerted_at is null),
    'sent_24h', count(*) filter (where status = 'sent' and sent_at > pg_catalog.now() - interval '24 hours'),
    'oldest_open', min(created_at) filter (where status in ('pending', 'sending', 'failed'))
  )
  from public.lead_notifications;
$$;

-- Droits : rien pour les rôles publics, exécution réservée au service.
revoke all on function private.notification_form(text, text) from public, anon, authenticated;
revoke all on function private.notification_enqueue(text, uuid, text) from public, anon, authenticated;
revoke all on function private.notification_headers() from public, anon, authenticated;
revoke all on function private.notification_kick(jsonb) from public, anon, authenticated;
revoke all on function private.notification_sweep() from public, anon, authenticated;
revoke all on function public.notification_claim(text, uuid, integer) from public, anon, authenticated;
revoke all on function public.notification_complete(uuid, uuid, text, integer, text, text) from public, anon, authenticated;
revoke all on function public.notification_claim_alerts(integer) from public, anon, authenticated;
revoke all on function public.notification_mark_alerted(uuid) from public, anon, authenticated;
revoke all on function public.notification_health() from public, anon, authenticated;
grant execute on function public.notification_claim(text, uuid, integer) to service_role;
grant execute on function public.notification_complete(uuid, uuid, text, integer, text, text) to service_role;
grant execute on function public.notification_claim_alerts(integer) to service_role;
grant execute on function public.notification_mark_alerted(uuid) to service_role;
grant execute on function public.notification_health() to service_role;

-- Planification : toutes les 2 minutes.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'hamac-lead-notifications';
    perform cron.schedule('hamac-lead-notifications', '*/2 * * * *', 'select private.notification_sweep()');
  else
    raise warning 'pg_cron absent : planifier private.notification_sweep() à la main';
  end if;
end;
$$;

-- Recharge le cache de schéma de l'API (nouvelles fonctions RPC visibles immédiatement).
notify pgrst, 'reload schema';
