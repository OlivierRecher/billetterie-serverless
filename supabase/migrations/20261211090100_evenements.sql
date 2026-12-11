-- =============================================================================
-- 2. Événements et jauge
--
-- places_prises est le stock partagé par les trois canaux. Personne ne l'écrit
-- directement : seules les fonctions de réservation (migration 4) le modifient.
-- =============================================================================

create or replace function interne.maj_horodatage()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.maj_le := now();
  return new;
end
$$;

create table public.evenements (
  id                uuid primary key default gen_random_uuid(),
  organisateur_id   uuid not null default auth.uid() references public.profils (id) on delete cascade,
  titre             text not null check (char_length(btrim(titre)) between 1 and 200),
  debut             timestamptz not null,
  lieu              text not null check (char_length(btrim(lieu)) between 1 and 200),
  capacite          int  not null check (capacite between 1 and 100000),
  places_prises     int  not null default 0,
  places_restantes  int  generated always as (capacite - places_prises) stored,
  cree_le           timestamptz not null default now(),
  maj_le            timestamptz not null default now(),
  -- Dernier rempart : même une fonction boguée ne peut pas survendre,
  -- et un organisateur ne peut pas baisser la jauge sous les places déjà prises.
  constraint jauge_respectee check (places_prises between 0 and capacite)
);

create index evenements_debut_idx on public.evenements (debut);
create index evenements_organisateur_idx on public.evenements (organisateur_id);

create trigger evenements_maj_le
before update on public.evenements
for each row execute function interne.maj_horodatage();

alter table public.evenements enable row level security;

-- Droits par colonne : un organisateur ne fournit que titre, date, lieu, capacité.
-- organisateur_id vient du JWT (valeur par défaut), places_prises reste inaccessible.
revoke all on public.evenements from anon;
revoke insert, update, delete, truncate, references, trigger on public.evenements from authenticated;
grant insert (titre, debut, lieu, capacite) on public.evenements to authenticated;
grant update (titre, debut, lieu, capacite) on public.evenements to authenticated;

create policy "tout utilisateur connecté voit les événements"
on public.evenements for select to authenticated
using (true);

create policy "un organisateur crée ses propres événements"
on public.evenements for insert to authenticated
with check (
  organisateur_id = (select auth.uid())
  and (select public.mon_role()) = 'organisateur'
);

create policy "un organisateur modifie ses propres événements"
on public.evenements for update to authenticated
using (organisateur_id = (select auth.uid()))
with check (organisateur_id = (select auth.uid()));

-- Places restantes en direct : chaque réservation met à jour la ligne, Realtime la diffuse.
alter publication supabase_realtime add table public.evenements;
