-- =============================================================================
-- 8. Droits minimaux sur le stockage : un compte de service pour la fonction « billet »
--
-- Avant : la fonction écrivait avec les clés S3 du projet, qui ouvrent TOUS les
-- buckets et contournent les règles de stockage. Désormais, elle s'authentifie
-- en S3 avec le JWT d'un compte de service dédié (« jeton de session »). Les
-- politiques ci-dessous ne lui permettent que d'écrire des PNG au format attendu
-- dans le bucket « billets ». Rien d'autre.
--
-- Le compte est créé par scripts/installer.sh via l'API d'administration, avec
-- app_metadata.compte_service = 'generateur-billets'. Un utilisateur ne peut pas
-- écrire dans son app_metadata : personne ne peut s'attribuer ce statut.
-- =============================================================================

-- Liste blanche, écrite uniquement par l'installeur (schéma interne, invisible pour l'API).
-- Auth ne renseigne app_metadata qu'APRÈS l'insertion : le trigger ne peut pas s'y fier.
create table interne.comptes_service (
  email    text primary key,
  nom      text not null,
  cree_le  timestamptz not null default now()
);
alter table interne.comptes_service enable row level security;  -- aucune politique

-- Les comptes de service autorisés n'ont pas de profil (ni organisateur, ni participant).
create or replace function interne.creer_profil()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text := new.raw_user_meta_data ->> 'role';
begin
  -- Seuls les e-mails déclarés par l'installeur échappent à l'obligation de rôle.
  if exists (select 1 from interne.comptes_service where email = new.email) then
    return new;
  end if;

  if v_role is null or v_role not in ('organisateur', 'participant') then
    raise exception 'rôle invalide à l''inscription : « % » (attendu : organisateur ou participant)',
      coalesce(v_role, 'absent')
      using errcode = '22023';
  end if;

  insert into public.profils (id, email, role) values (new.id, new.email, v_role);
  return new;
end
$$;

-- Vrai si le JWT courant est celui du compte de service demandé.
create or replace function public.est_compte_service(p_nom text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((select auth.jwt()) -> 'app_metadata' ->> 'compte_service', '') = p_nom
$$;

revoke execute on function public.est_compte_service(text) from public, anon;
grant execute on function public.est_compte_service(text) to authenticated;

-- Chemins autorisés : <uuid titulaire>/<uuid billet>.png ou revendeurs/<canal>/<uuid billet>.png
create or replace function public.chemin_de_billet_valide(p_chemin text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_chemin ~ '^([0-9a-f-]{36}|revendeurs/[a-z0-9-]{2,40})/[0-9a-f-]{36}\.png$'
$$;

revoke execute on function public.chemin_de_billet_valide(text) from public, anon;
grant execute on function public.chemin_de_billet_valide(text) to authenticated;

create policy "le générateur dépose les billets"
on storage.objects for insert to authenticated
with check (
  bucket_id = 'billets'
  and public.est_compte_service('generateur-billets')
  and public.chemin_de_billet_valide(name)
);

-- Un dépôt rejoué réécrit le même objet (upsert) : il faut aussi pouvoir le lire et le mettre à jour.
create policy "le générateur relit les billets"
on storage.objects for select to authenticated
using (bucket_id = 'billets' and public.est_compte_service('generateur-billets'));

create policy "le générateur réécrit les billets"
on storage.objects for update to authenticated
using (bucket_id = 'billets' and public.est_compte_service('generateur-billets'))
with check (
  bucket_id = 'billets'
  and public.est_compte_service('generateur-billets')
  and public.chemin_de_billet_valide(name)
);

-- Pour retirer le fichier d'un billet annulé pendant sa génération.
create policy "le générateur supprime les billets"
on storage.objects for delete to authenticated
using (bucket_id = 'billets' and public.est_compte_service('generateur-billets'));
