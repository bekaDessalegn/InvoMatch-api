-- Every store has its own plan and scans. Before this, an owner's other
-- stores used the plan of the first one. The first store keeps its plan and
-- its scans. The others get 14 free days, so the owner has time to choose.
--
-- Run this once, right before the server that goes with it is deployed. The
-- server that is live before that ignores these fields on the other stores.

-- Free access an admin gave to an owner covered all of their stores. It stays.
update stores s
set subscription_override = first.subscription_override
from stores first
where first.id = s.account_id
  and s.id <> s.account_id
  and s.subscription_override is null
  and first.subscription_override is not null;

-- While stores do not need a plan, the 14 days wait: they are given when
-- subscriptions are turned on (Settings on the admin site).
update stores s
set grace_until = greatest(first.grace_until, now() + interval '14 days')
from stores first, platform_settings settings
where first.id = s.account_id
  and s.id <> s.account_id
  and s.grace_until is null
  and s.subscription_status <> 'active'
  and (settings.subscription_mode or s.subscription_override = 'on');
