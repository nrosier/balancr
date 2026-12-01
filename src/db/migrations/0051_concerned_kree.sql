ALTER TABLE `tenant_integrations` ADD `portfolio_provider` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_integrations` ADD `wealthfolio_url` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_integrations` ADD `wealthfolio_pat_enc` text DEFAULT '' NOT NULL;--> statement-breakpoint
-- Backfill (#657): a tenant whose Ghostfolio connection is complete keeps using it.
-- The predicate mirrors integrationAvailability().ghostfolio exactly (URL and an
-- encrypted token both non-empty); every other row stays on the none default.
-- The migration only adds columns plus this one UPDATE; rolling back means dropping
-- the three columns, and no existing column changes.
UPDATE `tenant_integrations` SET `portfolio_provider` = 'ghostfolio' WHERE `ghostfolio_url` <> '' AND `ghostfolio_security_token_enc` <> '';
