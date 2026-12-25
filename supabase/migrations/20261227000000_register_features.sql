-- Register features (sales, voids and more from the store's register), one
-- store at a time. Off until an admin turns them on for a store.
--
-- Run this before the server that goes with it is deployed. It only adds a
-- column, so the server that is live before that keeps working.
alter table stores add column if not exists register_features boolean not null default false;

-- The server reads this column right away.
notify pgrst, 'reload schema';
