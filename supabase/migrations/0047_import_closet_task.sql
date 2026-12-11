-- Add 'import_closet' task kind so a cloud browser node can read a seller's
-- active marketplace listings across channels (Depop, eBay, Poshmark, Mercari,
-- Vinted, Grailed) and import them into Flock.
--
-- Kept in its own single-statement migration because Postgres refuses to use a
-- newly added enum value in the same transaction that created it.

alter type node_task_kind add value if not exists 'import_closet';
