-- =============================================================================
-- 3. Canaux de vente, réservations et billets (tables et cloisonnement)
--
-- Aucune écriture directe : réserver, confirmer, annuler passent par les
-- fonctions de la migration 4, identiques pour les trois canaux.
-- =============================================================================

create table public.canaux (
  id   text primary key check (id ~ '^[a-z0-9-]{2,40}$'),
  nom  text not null
);

insert into public.canaux (id, nom) values
  ('site', 'Site de l''association'),
  ('revendeur-a', 'Revendeur partenaire A'),
  ('revendeur-b', 'Revendeur partenaire B');

alter table public.canaux enable row level security;
revoke all on public.canaux from anon;
revoke insert, update, delete, truncate, references, trigger on public.canaux from authenticated;

create policy "les connectés voient la liste des canaux"
on public.canaux for select to authenticated
using (true);

-- -----------------------------------------------------------------------------
-- Réservations
-- -----------------------------------------------------------------------------
create table public.reservations (
  id               uuid primary key default gen_random_uuid(),
  evenement_id     uuid not null references public.evenements (id) on delete cascade,
  canal_id         text not null references public.canaux (id),
  participant_id   uuid references public.profils (id) on delete cascade,  -- null pour une vente revendeur
  cle_idempotence  text not null check (char_length(cle_idempotence) between 1 and 255),
  statut           text not null default 'en_attente'
                   check (statut in ('en_attente', 'confirmee', 'annulee', 'expiree')),
  expire_le        timestamptz not null,
  cree_le          timestamptz not null default now(),
  confirmee_le     timestamptz,
  terminee_le      timestamptz,  -- annulation ou expiration

  -- Pas de double vente : une même demande (canal + clé) ne crée qu'une réservation.
  constraint une_demande_une_reservation unique (canal_id, cle_idempotence),
  constraint participant_seulement_sur_le_site check ((canal_id = 'site') = (participant_id is not null))
);

-- Une seule place active par participant et par événement.
create unique index une_place_par_participant
  on public.reservations (evenement_id, participant_id)
  where statut in ('en_attente', 'confirmee');

create index reservations_bloquees_par_evenement
  on public.reservations (evenement_id, expire_le) where statut = 'en_attente';
create index reservations_bloquees
  on public.reservations (expire_le) where statut = 'en_attente';
create index reservations_evenement_canal on public.reservations (evenement_id, canal_id);
create index reservations_participant on public.reservations (participant_id) where participant_id is not null;

alter table public.reservations enable row level security;
revoke all on public.reservations from anon;
revoke insert, update, delete, truncate, references, trigger on public.reservations from authenticated;

create policy "un participant voit ses réservations"
on public.reservations for select to authenticated
using (participant_id = (select auth.uid()));

create policy "un organisateur voit les réservations de ses événements, tous canaux"
on public.reservations for select to authenticated
using (exists (
  select 1 from public.evenements e
  where e.id = reservations.evenement_id
    and e.organisateur_id = (select auth.uid())
));

-- L'organisateur voit l'e-mail des participants de SES événements, et seulement ceux-là.
create policy "un organisateur voit les participants de ses événements"
on public.profils for select to authenticated
using (exists (
  select 1 from public.reservations r
  join public.evenements e on e.id = r.evenement_id
  where r.participant_id = profils.id
    and e.organisateur_id = (select auth.uid())
));

-- Décompte par canal. security_invoker : la vue applique la RLS de celui qui la lit,
-- donc un organisateur n'y voit que ses événements.
create view public.ventes_par_canal
with (security_invoker = true)
as
select
  r.evenement_id,
  r.canal_id,
  count(*) filter (where r.statut = 'en_attente') as en_attente,
  count(*) filter (where r.statut = 'confirmee')  as confirmees,
  count(*) filter (where r.statut = 'annulee')    as annulees,
  count(*) filter (where r.statut = 'expiree')    as expirees
from public.reservations r
group by r.evenement_id, r.canal_id;

revoke all on public.ventes_par_canal from anon, authenticated;
grant select on public.ventes_par_canal to authenticated;

-- -----------------------------------------------------------------------------
-- Billets
-- -----------------------------------------------------------------------------
create table public.billets (
  id                     uuid primary key default gen_random_uuid(),
  -- Un seul billet par réservation, quel que soit le nombre de déclenchements reçus.
  reservation_id         uuid not null unique references public.reservations (id) on delete cascade,
  titulaire_id           uuid references public.profils (id) on delete cascade,  -- null : vente revendeur
  canal_id               text not null references public.canaux (id),
  code                   text not null unique default encode(extensions.gen_random_bytes(16), 'hex'),
  statut                 text not null default 'en_generation'
                         check (statut in ('en_generation', 'pret', 'annule', 'echec')),
  chemin                 text unique,  -- objet du bucket privé « billets »
  tentatives             int  not null default 0,
  derniere_tentative_le  timestamptz,
  genere_le              timestamptz,
  cree_le                timestamptz not null default now()
);

alter table public.billets enable row level security;
revoke all on public.billets from anon;
revoke insert, update, delete, truncate, references, trigger on public.billets from authenticated;

create policy "le titulaire voit ses billets"
on public.billets for select to authenticated
using (titulaire_id = (select auth.uid()));

-- « Mes billets » se met à jour en direct (Realtime applique la RLS de l'abonné).
alter publication supabase_realtime add table public.reservations, public.billets;
