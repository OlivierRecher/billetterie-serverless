-- =============================================================================
-- 7. Tâches planifiées (pg_cron, dans la base)
--
-- - remise-en-vente : libère les blocages de plus de 10 minutes. La réservation
--   le fait déjà « paresseusement » ; ce balayage sert à ce que l'écran affiche
--   la place libérée sans attendre la prochaine demande.
-- - relance-billets : redemande la génération des billets restés en attente.
-- =============================================================================

create extension if not exists pg_cron;

select cron.schedule('remise-en-vente', '30 seconds', $$select interne.remettre_en_vente()$$);
select cron.schedule('relance-billets', '20 seconds', $$select interne.relancer_billets()$$);
