-- Provider API keys are stored as model_provider_accounts rows with auth_kind = 'api_key',
-- one active row per provider (global scope). Subscription queries filter on
-- auth_kind = 'subscription'.
--
-- model_provider_accounts carries no CHECK on `provider`, so no table rebuild is needed to accept
-- the wider catalog; model_provider_account_authorizations keeps its subscription-only provider
-- CHECK because device/code authorizations only ever apply to subscription providers.
ALTER TABLE model_provider_accounts
  ADD COLUMN auth_kind TEXT NOT NULL DEFAULT 'subscription'
  CHECK (auth_kind IN ('subscription', 'api_key'));

CREATE UNIQUE INDEX idx_model_provider_accounts_api_key
  ON model_provider_accounts(provider)
  WHERE auth_kind = 'api_key' AND archived_at IS NULL;
