CREATE TABLE `mcp_servers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`host` text NOT NULL,
	`tools` text NOT NULL,
	`trusted` integer DEFAULT false NOT NULL,
	`needs_sign_in` integer DEFAULT false NOT NULL,
	`secrets` text NOT NULL,
	`created` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_servers_name_unique` ON `mcp_servers` (`name`);