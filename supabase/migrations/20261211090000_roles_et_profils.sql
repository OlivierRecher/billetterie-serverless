-- =============================================================================
-- 1. Rôles applicatifs et profils
--
-- Le rôle (organisateur | participant) est choisi à l'inscription, puis figé :
-- un trigger le recopie dans public.profils, table que personne ne peut modifier
-- par l'API (aucun droit d'écriture, aucune politique d'écriture).
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- Schéma « interne » : fonctions et tables techniques. PostgREST n'expose que
-- public : rien de ce qui est ici n'est appelable depuis le navigateur.
create schema if not exists interne;
revoke all on schema interne from public, anon, authenticated;

-- Par défaut, Postgres donne EXECUTE à PUBLIC sur toute fonction, et Supabase
-- donne tout à anon et authenticated dans public. On renverse ces défauts :
-- chaque fonction appelable sera ouverte explicitement, à la bonne personne.
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;

create table public.profils (
  id       uuid primary key references auth.users (id) on delete cascade,
  email    text not null,
  role     text not null check (role in ('organisateur', 'participant')),
  cree_le  timestamptz not null default now()
);

alter table public.profils enable row level security;
revoke all on public.profils from anon;
revoke insert, update, delete, truncate, references, trigger on public.profils from authenticated;

create policy "chacun lit son profil"
on public.profils for select to authenticated
using (id = (select auth.uid()));
-- Aucune politique insert / update / delete : on ne change pas de rôle soi-même.

-- Rôle de l'utilisateur courant, utilisé par les politiques et les fonctions.
-- security definer : lit profils sans repasser par sa RLS (pas de récursion).
create or replace function public.mon_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select role from public.profils where id = (select auth.uid())
$$;

revoke execute on function public.mon_role() from public, anon;
grant execute on function public.mon_role() to authenticated;

-- À l'inscription : signUp({ email, password, options: { data: { role } } }).
-- Un rôle absent ou inconnu fait échouer l'inscription.
create or replace function interne.creer_profil()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text := new.raw_user_meta_data ->> 'role';
begin
  if v_role is null or v_role not in ('organisateur', 'participant') then
    raise exception 'rôle invalide à l''inscription : « % » (attendu : organisateur ou participant)',
      coalesce(v_role, 'absent')
      using errcode = '22023';
  end if;

  insert into public.profils (id, email, role) values (new.id, new.email, v_role);
  return new;
end
$$;

-- Seul ce trigger lit user_metadata, et seulement à la création du compte :
-- modifier ensuite user_metadata (ce que tout utilisateur peut faire) ne change rien.
create trigger creer_profil
after insert on auth.users
for each row execute function interne.creer_profil();
