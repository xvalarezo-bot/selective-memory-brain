-- Fix-1: a friend request by email reaches only an account whose email is
-- confirmed.
--
-- Anyone can sign up with someone else's address and never confirm it. A
-- request sent to that address must not land in the unconfirmed account. An
-- unconfirmed address now resolves to no account, which the sender already
-- can't tell apart from a real one (friend_request_send answers 'quiet' and
-- the server answers sent and quiet alike). Same signature, same grants.

create or replace function public.social_account_by_email(p_email text) returns uuid
language sql stable security definer set search_path = '' as $$
  select u.id from auth.users u
  where lower(u.email) = lower(trim(p_email)) and u.deleted_at is null
    and u.email_confirmed_at is not null
  order by u.created_at limit 1
$$;

revoke execute on function public.social_account_by_email(text) from public, anon, authenticated;
grant execute on function public.social_account_by_email(text) to service_role;
