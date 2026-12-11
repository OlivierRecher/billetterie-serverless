-- =============================================================================
-- 9. Intégrité du stock et billets annulés
--
-- a) Supprimer un compte participant efface ses réservations en cascade
--    (profils → reservations). Sans ce trigger, les places restaient comptées
--    dans places_prises et étaient perdues définitivement.
-- b) Annuler une réservation supprime désormais le fichier PNG du billet :
--    une URL signée déjà distribuée cesse de fonctionner. La suppression passe
--    par la fonction « billet » (elle seule écrit dans le stockage), avec la
--    même outbox que la génération : pg_cron relance tant que ce n'est pas fait.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- a) Rendre les places des réservations supprimées
-- -----------------------------------------------------------------------------
create or replace function interne.rendre_places_supprimees()
returns trigger
language plpgsql
security definer  -- la suppression peut venir d'Auth (supabase_auth_admin), qui n'a aucun droit sur evenements
set search_path = ''
as $$
begin
  -- Un UPDATE par événement touché. Si l'événement lui-même est en cours de suppression
  -- (cascade evenements → reservations), il est déjà invisible : rien à rendre.
  update public.evenements e
  set places_prises = e.places_prises - s.nombre
  from (
    select evenement_id, count(*)::int as nombre
    from supprimees
    where statut in ('en_attente', 'confirmee')
    group by evenement_id
  ) s
  where e.id = s.evenement_id;
  return null;
end
$$;

create trigger rendre_places_supprimees
after delete on public.reservations
referencing old table as supprimees
for each statement execute function interne.rendre_places_supprimees();

-- -----------------------------------------------------------------------------
-- b) Supprimer le fichier d'un billet annulé
-- -----------------------------------------------------------------------------
alter table public.billets add column fichier_supprime_le timestamptz;

-- Envoi signé générique vers la fonction « billet » (génération ou suppression).
create or replace function interne.notifier_fonction_billet(p_billet uuid, p_type text)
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
    raise warning 'fonction billet non configurée (Vault vide) : % du billet % relancé plus tard', p_type, p_billet;
    return;
  end if;

  v_horodatage := floor(extract(epoch from clock_timestamp()))::bigint::text;
  v_corps      := jsonb_build_object('type', p_type, 'billet_id', p_billet);
  v_signature  := encode(extensions.hmac(v_horodatage || '.' || v_corps::text, v_secret, 'sha256'), 'hex');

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

create or replace function interne.demander_generation(p_billet uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  select interne.notifier_fonction_billet(p_billet, 'billet.a_generer')
$$;

create or replace function interne.demander_suppression(p_billet uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  select interne.notifier_fonction_billet(p_billet, 'billet.a_supprimer')
$$;

-- Annuler : même règle de stock qu'avant, plus la suppression du fichier s'il existe.
create or replace function interne.annuler_place(p_reservation uuid, p_canal text, p_participant uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_res    public.reservations := interne.verrouiller_reservation(p_reservation, p_canal, p_participant);
  v_billet public.billets;
begin
  if v_res.statut in ('annulee', 'expiree') then
    return interne.en_json(v_res, true);
  end if;

  update public.reservations
  set statut = 'annulee', terminee_le = now()
  where id = p_reservation
  returning * into v_res;

  update public.evenements set places_prises = places_prises - 1 where id = v_res.evenement_id;

  update public.billets set statut = 'annule', tentatives = 0
  where reservation_id = v_res.id
  returning * into v_billet;

  -- Fichier déjà déposé : on demande sa suppression (après commit, comme la génération).
  -- Billet encore en génération : la fonction verra « annule » et ne déposera rien.
  if v_billet.chemin is not null then
    perform interne.demander_suppression(v_billet.id);
  end if;

  return interne.en_json(v_res, false);
end
$$;

-- Outbox : générations en attente ET suppressions en attente, avec le même délai croissant.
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
    select id, tentatives, statut from public.billets
    where (statut = 'en_generation'
           or (statut = 'annule' and chemin is not null and fichier_supprime_le is null))
      and derniere_tentative_le < now() - interval '20 seconds' * power(2, least(greatest(tentatives - 1, 0), 5))
    order by derniere_tentative_le
    limit 200
  loop
    if v_billet.tentatives >= 8 then
      if v_billet.statut = 'en_generation' then
        update public.billets set statut = 'echec' where id = v_billet.id;
      else
        raise warning 'fichier du billet annulé % non supprimé après 8 essais', v_billet.id;
      end if;
    elsif v_billet.statut = 'en_generation' then
      perform interne.demander_generation(v_billet.id);
      v_relances := v_relances + 1;
    else
      perform interne.demander_suppression(v_billet.id);
      v_relances := v_relances + 1;
    end if;
  end loop;
  return v_relances;
end
$$;

-- Ce que voit la fonction « billet » : on ajoute l'état du fichier.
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
    'chemin', coalesce(b.titulaire_id::text, 'revendeurs/' || b.canal_id) || '/' || b.id || '.png',
    'fichier_supprime', b.fichier_supprime_le is not null,
    'evenement', jsonb_build_object('titre', e.titre, 'debut', e.debut, 'lieu', e.lieu)
  )
  from public.billets b
  join public.reservations r on r.id = b.reservation_id
  join public.evenements e on e.id = r.evenement_id
  where b.id = p_billet
$$;

-- Annulé pendant la génération : on enregistre quand même le chemin, pour que la
-- suppression du fichier soit relancée si la fonction échoue à l'effacer.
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
    update public.billets set chemin = p_chemin
    where id = p_billet and statut = 'annule' and chemin is null;
    select statut into v_statut from public.billets where id = p_billet;
  end if;
  return v_statut;
end
$$;

-- Vrai une fois le fichier d'un billet annulé effacé (y compris s'il l'était déjà).
create or replace function generation.fichier_supprime(p_billet uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.billets
  set fichier_supprime_le = coalesce(fichier_supprime_le, now())
  where id = p_billet and statut = 'annule';
  return found;
end
$$;

revoke execute on function generation.fichier_supprime(uuid) from public;
grant execute on function generation.fichier_supprime(uuid) to fn_billet;
