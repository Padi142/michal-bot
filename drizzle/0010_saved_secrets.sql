CREATE TABLE `saved_secrets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`origin` text NOT NULL,
	`target` text NOT NULL,
	`label` text NOT NULL,
	`sealed` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `saved_secrets_scope_unique` ON `saved_secrets` (`kind`,`origin`,`target`);--> statement-breakpoint
ALTER TABLE `tool_approvals` ADD `secret` integer DEFAULT false NOT NULL;