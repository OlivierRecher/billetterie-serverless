-- =============================================================================
-- 4. Stock partagé : réserver, confirmer, annuler, remettre en vente
--
-- Les trois canaux (site, revendeur A, revendeur B) appellent les MÊMES
-- fonctions interne.*_place. Toute la règle de stock vit ici, dans une
-- transaction PostgreSQL, et nulle part ailleurs.
--
-- Ordre de verrouillage, toujours le même pour éviter les interblocages :
--   1. la ligne de l'événement (SELECT … FOR UPDATE)
--   2. les réservations de cet événement
-- =============================================================================

-- Refus métier. PostgREST traduit le SQLSTATE « PTxyz » en statut HTTP xyz ;
-- la fonction OpenFaaS des revendeurs fait la même traduction.
create or replace function interne.refuser(p_http int, p_code text, p_detail text default null)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception using
    errcode = 'PT' || p_http::text,
    message = p_code,
    detail  = coalesce(p_detail, '');
end
$$;

-- Même représentation pour les trois canaux.
create or replace function interne.en_json(r public.reservations, p_rejouee boolean)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', r.id,
    'evenement_id', r.evenement_id,
    'canal', r.canal_id,
    'statut', r.statut,
    'expire_le', r.expire_le,
    'cree_le', r.cree_le,
    'confirmee_le', r.confirmee_le,
    'rejouee', p_rejouee
  )
$$;

-- Libère les blocages expirés d'UN événement. L'appelant tient déjà le verrou de l'événement.
create or replace function interne.liberer_expirees(p_evenement uuid)
returns int
language plpgsql
set search_path = ''
as $$
declare
  v_nombre int;
begin
  with liberees as (
    update public.reservations
    set statut = 'expiree', terminee_le = now()
    where evenement_id = p_evenement
      and statut = 'en_attente'
      and expire_le <= now()
    returning 1
  )
  select count(*) into v_nombre from liberees;

  if v_nombre > 0 then
    update public.evenements set places_prises = places_prises - v_nombre where id = p_evenement;
  end if;
  return v_nombre;
end
$$;

-- -----------------------------------------------------------------------------
-- Réserver une place (blocage de 10 minutes, à confirmer)
-- -----------------------------------------------------------------------------
create or replace function interne.reserver_place(
  p_evenement   uuid,
  p_canal       text,
  p_participant uuid,
  p_cle         text
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_evt public.evenements;
  v_res public.reservations;
begin
  -- 1. Verrou exclusif sur l'événement : les demandes des trois canaux pour CET
  --    événement passent ici une par une. Les autres événements ne sont pas bloqués.
  select * into v_evt from public.evenements where id = p_evenement for update;
  if not found then
    perform interne.refuser(404, 'evenement_inconnu');
  end if;

  -- 2. Demande rejouée (même canal, même clé) : on renvoie la réservation existante,
  --    sans prendre de place. Vérifié APRÈS le verrou : deux envois simultanés de la
  --    même demande sont donc vus l'un après l'autre.
  select * into v_res from public.reservations where canal_id = p_canal and cle_idempotence = p_cle;
  if found then
    if v_res.evenement_id <> p_evenement then
      perform interne.refuser(422, 'cle_deja_utilisee', 'cette clé d''idempotence a servi pour un autre événement');
    end if;
    return interne.en_json(v_res, true);
  end if;

  if v_evt.debut <= now() then
    perform interne.refuser(422, 'evenement_passe');
  end if;

  -- 3. Remise en vente « paresseuse » : les blocages expirés sont libérés avant de compter.
  --    La justesse ne dépend pas du cron, qui ne sert qu'à rafraîchir l'affichage.
  perform interne.liberer_expirees(p_evenement);

  -- 4. Une seule place par participant et par événement.
  if p_participant is not null and exists (
    select 1 from public.reservations
    where evenement_id = p_evenement
      and participant_id = p_participant
      and statut in ('en_attente', 'confirmee')
  ) then
    perform interne.refuser(409, 'deja_reserve', 'une seule place par participant et par événement');
  end if;

  -- 5. Prise de la place : incrément conditionnel. La contrainte jauge_respectee
  --    refuserait de toute façon une place de trop.
  update public.evenements
  set places_prises = places_prises + 1
  where id = p_evenement and places_prises < capacite;
  if not found then
    perform interne.refuser(409, 'complet');
  end if;

  insert into public.reservations (evenement_id, canal_id, participant_id, cle_idempotence, expire_le)
  values (p_evenement, p_canal, p_participant, p_cle, now() + interval '10 minutes')
  returning * into v_res;

  return interne.en_json(v_res, false);
end
$$;

-- Retrouve une réservation du demandeur, puis la verrouille dans le bon ordre.
create or replace function interne.verrouiller_reservation(p_reservation uuid, p_canal text, p_participant uuid)
returns public.reservations
language plpgsql
set search_path = ''
as $$
declare
  v_res public.reservations;
begin
  select * into v_res from public.reservations
  where id = p_reservation
    and canal_id = p_canal
    and participant_id is not distinct from p_participant;
  if not found then
    perform interne.refuser(404, 'reservation_inconnue');
  end if;

  perform 1 from public.evenements where id = v_res.evenement_id for update;
  select * into v_res from public.reservations where id = p_reservation;
  return v_res;
end
$$;

-- -----------------------------------------------------------------------------
-- Confirmer : la place devient définitive et un billet est commandé
-- -----------------------------------------------------------------------------
create or replace function interne.confirmer_place(p_reservation uuid, p_canal text, p_participant uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_res public.reservations := interne.verrouiller_reservation(p_reservation, p_canal, p_participant);
begin
  if v_res.statut = 'confirmee' then
    return interne.en_json(v_res, true);
  end if;
  if v_res.statut = 'expiree' or (v_res.statut = 'en_attente' and v_res.expire_le <= now()) then
    perform interne.refuser(410, 'reservation_expiree', 'délai de 10 minutes dépassé : la place a été remise en vente');
  end if;
  if v_res.statut <> 'en_attente' then
    perform interne.refuser(409, 'reservation_' || v_res.statut);
  end if;

  update public.reservations
  set statut = 'confirmee', confirmee_le = now()
  where id = p_reservation
  returning * into v_res;

  -- Le billet naît « en_generation » ; son insertion déclenche la fonction OpenFaaS (migration 5).
  insert into public.billets (reservation_id, titulaire_id, canal_id)
  values (v_res.id, v_res.participant_id, v_res.canal_id);

  return interne.en_json(v_res, false);
end
$$;

-- -----------------------------------------------------------------------------
-- Annuler : la place revient dans le stock, le billet est invalidé
-- -----------------------------------------------------------------------------
create or replace function interne.annuler_place(p_reservation uuid, p_canal text, p_participant uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_res public.reservations := interne.verrouiller_reservation(p_reservation, p_canal, p_participant);
begin
  if v_res.statut in ('annulee', 'expiree') then
    return interne.en_json(v_res, true);
  end if;

  update public.reservations
  set statut = 'annulee', terminee_le = now()
  where id = p_reservation
  returning * into v_res;

  update public.evenements set places_prises = places_prises - 1 where id = v_res.evenement_id;
  update public.billets set statut = 'annule' where reservation_id = v_res.id;

  return interne.en_json(v_res, false);
end
$$;

-- -----------------------------------------------------------------------------
-- Balayage périodique (pg_cron, migration 7) : rafraîchit le stock affiché
-- -----------------------------------------------------------------------------
create or replace function interne.remettre_en_vente()
returns int
language plpgsql
set search_path = ''
as $$
declare
  v_evenement uuid;
  v_total int := 0;
begin
  for v_evenement in
    select distinct evenement_id from public.reservations
    where statut = 'en_attente' and expire_le <= now()
    order by evenement_id
  loop
    perform 1 from public.evenements where id = v_evenement for update;
    v_total := v_total + interne.liberer_expirees(v_evenement);
  end loop;
  return v_total;
end
$$;

-- =============================================================================
-- Canal « site » : fonctions RPC appelées par le front avec le JWT du participant
-- =============================================================================
create or replace function public.reserver(p_evenement uuid, p_cle text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select public.mon_role()) is distinct from 'participant' then
    perform interne.refuser(403, 'reserve_aux_participants');
  end if;
  if p_cle is null or char_length(p_cle) not between 8 and 100 then
    perform interne.refuser(422, 'cle_idempotence_invalide', 'entre 8 et 100 caractères');
  end if;
  -- La clé est préfixée par l'identifiant du participant : un autre utilisateur
  -- qui enverrait la même clé ne récupérerait jamais cette réservation.
  return interne.reserver_place(p_evenement, 'site', auth.uid(), auth.uid()::text || ':' || p_cle);
end
$$;

create or replace function public.confirmer_reservation(p_reservation uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select interne.confirmer_place(p_reservation, 'site', auth.uid())
$$;

create or replace function public.annuler_reservation(p_reservation uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select interne.annuler_place(p_reservation, 'site', auth.uid())
$$;

revoke execute on function public.reserver(uuid, text) from public, anon;
revoke execute on function public.confirmer_reservation(uuid) from public, anon;
revoke execute on function public.annuler_reservation(uuid) from public, anon;
grant execute on function public.reserver(uuid, text) to authenticated;
grant execute on function public.confirmer_reservation(uuid) to authenticated;
grant execute on function public.annuler_reservation(uuid) to authenticated;
