-- =============================================================================
-- 5. Génération asynchrone des billets
--
--   INSERT billets (en_generation)
--     └─ trigger → pg_net : POST signé HMAC vers OpenFaaS /async-function/billet
--          └─ NATS → queue-worker → fonction « billet » : QR code → Storage (S3)
--               └─ generation.billet_genere() : statut « pret »
--
-- La table billets sert de boîte d'envoi (outbox) : tant qu'un billet est
-- « en_generation », pg_cron le redemande avec un délai croissant (migration 7).
-- La file OpenFaaS CE ne réessaie pas : c'est la base qui garantit la livraison.
-- =============================================================================

create extension if not exists pg_net;

-- -----------------------------------------------------------------------------
-- Stockage : bucket PRIVÉ, lisible uniquement par le titulaire d'un billet prêt
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('billets', 'billets', false, 1048576, array['image/png'])
on conflict (id) do nothing;

create policy "le titulaire lit son billet prêt"
on storage.objects for select to authenticated
using (
  bucket_id = 'billets'
  and exists (
    select 1 from public.billets b
    where b.chemin = objects.name
      and b.titulaire_id = (select auth.uid())
      and b.statut = 'pret'
  )
);
-- Aucune politique d'écriture : seule la fonction « billet » dépose, avec des clés S3 serveur.

-- -----------------------------------------------------------------------------
-- Envoi du déclenchement signé
-- Les secrets (URL de la gateway, clé HMAC) sont dans le Vault Supabase,
-- déposés par scripts/installer.sh : ni dans ce fichier, ni dans Git.
-- -----------------------------------------------------------------------------
create or replace function interne.demander_generation(p_billet uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url        text;
  v_secret     text;
  v_horodatage text;
  v_corps      jsonb;
  v_signature  text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'billetterie_url_generation';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'billetterie_secret_webhook';

  update public.billets
  set tentatives = tentatives + 1, derniere_tentative_le = now()
  where id = p_billet;

  if v_url is null or v_secret is null then
    raise warning 'génération non configurée (Vault vide) : le billet % sera relancé plus tard', p_billet;
    return;
  end if;

  -- Signature sur « horodatage.corps » : la fonction refuse un corps modifié
  -- ou un message trop ancien (rejeu par un tiers).
  v_horodatage := floor(extract(epoch from clock_timestamp()))::bigint::text;
  v_corps      := jsonb_build_object('type', 'billet.a_generer', 'billet_id', p_billet);
  v_signature  := encode(extensions.hmac(v_horodatage || '.' || v_corps::text, v_secret, 'sha256'), 'hex');

  -- pg_net : la requête part APRÈS le commit, en arrière-plan. Un rollback l'annule.
  perform net.http_post(
    url := v_url,
    body := v_corps,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Billetterie-Horodatage', v_horodatage,
      'X-Billetterie-Signature', 'sha256=' || v_signature
    ),
    timeout_milliseconds := 5000
  );
end
$$;

create or replace function interne.billet_cree()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform interne.demander_generation(new.id);
  return null;
end
$$;

create trigger billet_a_generer
after insert on public.billets
for each row execute function interne.billet_cree();

-- Relance avec délai croissant : 20 s, 40 s, 80 s… plafonné à ~11 min, 8 essais puis « echec ».
create or replace function interne.relancer_billets()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_billet record;
  v_relances int := 0;
begin
  for v_billet in
    select id, tentatives from public.billets
    where statut = 'en_generation'
      and derniere_tentative_le < now() - interval '20 seconds' * power(2, least(greatest(tentatives - 1, 0), 5))
    order by derniere_tentative_le
    limit 200
  loop
    if v_billet.tentatives >= 8 then
      update public.billets set statut = 'echec' where id = v_billet.id;
    else
      perform interne.demander_generation(v_billet.id);
      v_relances := v_relances + 1;
    end if;
  end loop;
  return v_relances;
end
$$;

-- Rejeu manuel d'un billet en échec (SQL Editor) : select interne.rejouer_billet('<id>');
create or replace function interne.rejouer_billet(p_billet uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.billets set statut = 'en_generation', tentatives = 0 where id = p_billet and statut = 'echec';
  select interne.demander_generation(p_billet);
$$;

-- -----------------------------------------------------------------------------
-- Ce que la fonction « billet » a le droit de faire en base, et rien d'autre.
-- Elle se connecte avec le rôle fn_billet (mot de passe posé par l'installeur).
-- -----------------------------------------------------------------------------
create schema if not exists generation;
revoke all on schema generation from public, anon, authenticated;

create or replace function generation.billet_a_generer(p_billet uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', b.id,
    'code', b.code,
    'statut', b.statut,
    -- Chemin déterministe : un second déclenchement réécrit le même objet.
    'chemin', coalesce(b.titulaire_id::text, 'revendeurs/' || b.canal_id) || '/' || b.id || '.png',
    'evenement', jsonb_build_object('titre', e.titre, 'debut', e.debut, 'lieu', e.lieu)
  )
  from public.billets b
  join public.reservations r on r.id = b.reservation_id
  join public.evenements e on e.id = r.evenement_id
  where b.id = p_billet
$$;

-- Renvoie le statut final : « pret » (y compris pour un doublon), « annule », ou null si inconnu.
create or replace function generation.billet_genere(p_billet uuid, p_chemin text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_statut text;
begin
  update public.billets
  set statut = 'pret', chemin = p_chemin, genere_le = now()
  where id = p_billet and statut in ('en_generation', 'echec')
  returning statut into v_statut;

  if not found then
    select statut into v_statut from public.billets where id = p_billet;
  end if;
  return v_statut;
end
$$;

do $$
begin
  if not exists (select from pg_roles where rolname = 'fn_billet') then
    create role fn_billet nologin noinherit;
  end if;
end
$$;

revoke execute on all functions in schema generation from public;
grant usage on schema generation to fn_billet;
grant execute on function generation.billet_a_generer(uuid) to fn_billet;
grant execute on function generation.billet_genere(uuid, text) to fn_billet;
