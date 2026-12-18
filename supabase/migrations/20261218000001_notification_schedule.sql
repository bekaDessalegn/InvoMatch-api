-- Asks the server every hour to send the notifications that depend on time
-- (unchecked deliveries, unpaid credits, weekly summary and so on).
-- The address takes no input and returns nothing, and every event is only
-- told once, so it needs no password.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'invomatch-notifications',
  '5 * * * *',
  $$ select net.http_post(url := 'https://invomatch-api.onrender.com/api/jobs/notifications', timeout_milliseconds := 60000) $$
);
