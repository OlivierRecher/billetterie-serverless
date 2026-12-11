-- =============================================================================
-- 6. Accès des revendeurs partenaires
--
-- Les revendeurs n'ont AUCUNE clé Supabase. Ils appellent la fonction OpenFaaS
-- « api-revendeurs » avec leur clé d'API. La fonction se connecte à Postgres
-- avec le rôle fn_revendeurs, qui ne peut qu'exécuter les fonctions ci-dessous.
-- Chaque fonction reçoit l'empreinte SHA-256 de la clé et retrouve elle-même le
-- canal : c'est la base, pas la fonction, qui décide « qui voit quoi ».
-- =============================================================================

create table interne.cles_api (
  canal_id   text primary key references public.canaux (id) check (canal_id <> 'site'),
  empreinte  text not null unique check (empreinte ~ '^[0-9a-f]{64}$'),  -- SHA-256 hex, jamais la clé
  cree_le    timestamptz not null default now()
);
alter table interne.cles_api enable row level security;  -- aucune politique : invisible

create or replace function interne.canal_du_revendeur(p_empreinte text)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_canal text;
begin
  select canal_id into v_canal from interne.cles_api where empreinte = p_empreinte;
  if v_canal is null then
    perform interne.refuser(401, 'cle_api_invalide');
  end if;
  return v_canal;
end
$$;

create schema if not exists revendeurs;
revoke all on schema revendeurs from public, anon, authenticated;

create or replace function revendeurs.evenements(p_empreinte text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform interne.canal_du_revendeur(p_empreinte);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', e.id, 'titre', e.titre, 'debut', e.debut, 'lieu', e.lieu,
      'capacite', e.capacite, 'places_restantes', e.places_restantes
    ) order by e.debut)
    from public.evenements e
    where e.debut > now()
  ), '[]'::jsonb);
end
$$;

create or replace function revendeurs.reserver(p_empreinte text, p_evenement uuid, p_cle text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_cle is null or char_length(p_cle) not between 8 and 100 then
    perform interne.refuser(422, 'cle_idempotence_invalide', 'en-tête Idempotency-Key : entre 8 et 100 caractères');
  end if;
  return interne.reserver_place(p_evenement, interne.canal_du_revendeur(p_empreinte), null, p_cle);
end
$$;

create or replace function revendeurs.confirmer(p_empreinte text, p_reservation uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select interne.confirmer_place(p_reservation, interne.canal_du_revendeur(p_empreinte), null)
$$;

create or replace function revendeurs.annuler(p_empreinte text, p_reservation uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select interne.annuler_place(p_reservation, interne.canal_du_revendeur(p_empreinte), null)
$$;

-- Les ventes du revendeur, et seulement les siennes.
create or replace function revendeurs.ventes(p_empreinte text, p_evenement uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_canal text := interne.canal_du_revendeur(p_empreinte);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', r.id,
      'evenement_id', r.evenement_id,
      'cle_idempotence', r.cle_idempotence,
      'statut', r.statut,
      'expire_le', r.expire_le,
      'cree_le', r.cree_le,
      'confirmee_le', r.confirmee_le,
      'billet', case when b.id is null then null else jsonb_build_object(
        'statut', b.statut,
        'code', case when b.statut = 'pret' then b.code end
      ) end
    ) order by r.cree_le)
    from public.reservations r
    left join public.billets b on b.reservation_id = r.id
    where r.canal_id = v_canal
      and (p_evenement is null or r.evenement_id = p_evenement)
  ), '[]'::jsonb);
end
$$;

do $$
begin
  if not exists (select from pg_roles where rolname = 'fn_revendeurs') then
    create role fn_revendeurs nologin noinherit;
  end if;
end
$$;

revoke execute on all functions in schema revendeurs from public;
grant usage on schema revendeurs to fn_revendeurs;
grant execute on all functions in schema revendeurs to fn_revendeurs;
