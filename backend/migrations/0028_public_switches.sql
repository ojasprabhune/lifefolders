-- Whether people without the password can see this one by name (public.rs).
ALTER TABLE cadences ADD COLUMN public boolean NOT NULL DEFAULT false;
ALTER TABLE tasks ADD COLUMN public boolean NOT NULL DEFAULT false;
