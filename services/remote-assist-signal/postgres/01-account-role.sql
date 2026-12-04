-- Runs once on a fresh postgres volume as the bootstrap owner.
\getenv service_password ACCOUNT_DB_PASSWORD
CREATE ROLE ra_service LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'service_password';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA remote_assist AUTHORIZATION ra_service;
ALTER ROLE ra_service SET search_path = remote_assist;
