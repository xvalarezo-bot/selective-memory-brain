-- Run by backup/restore.sh inside the restore's transaction, after check.sql.
-- A backup is a copy of the past: an app token or invite link revoked after it
-- was made would work again once restored. So every app token (personal tokens,
-- app connections and their refresh tokens) and every open invite link from the
-- backup is revoked, and people reconnect their apps after a rebuild.
-- docs/BACKUP.md "After a rebuild" covers accounts and passwords.
update public.access_tokens set revoked_at = now() where revoked_at is null;
update public.friend_invites set revoked_at = now() where revoked_at is null and used_at is null;

-- Links already emailed from the backup's time (password reset, sign-up
-- confirmation, email change, reauthentication) stop working: their tokens are
-- cleared, to empty strings as Supabase Auth itself stores them. Supabase Auth
-- also keeps these in auth.one_time_tokens, which a backup never holds.
update auth.users set recovery_token = '', confirmation_token = '', email_change_token_new = '',
  email_change_token_current = '', reauthentication_token = '', phone_change_token = ''
where coalesce(recovery_token, '') <> '' or coalesce(confirmation_token, '') <> ''
   or coalesce(email_change_token_new, '') <> '' or coalesce(email_change_token_current, '') <> ''
   or coalesce(reauthentication_token, '') <> '' or coalesce(phone_change_token, '') <> '';

-- restore.sh --reset-passwords: nobody can sign in with a password from the
-- backup; each person sets a new one with "Forgot password".
\if :reset_passwords
update auth.users set encrypted_password = '' where coalesce(encrypted_password, '') <> '';
\endif

-- Reached only if everything above ran (psql stops at the first error).
select set_config('smb.restore_revoked', :'restore_nonce', true);
