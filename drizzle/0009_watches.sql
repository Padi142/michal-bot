CREATE TABLE `watches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text NOT NULL,
	`target` text NOT NULL,
	`next_steps` text NOT NULL,
	`state` text DEFAULT 'watching' NOT NULL,
	`detail` text,
	`checks` integer DEFAULT 0 NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`checked_at` integer NOT NULL,
	`next_check_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `watches_state_idx` ON `watches` (`state`);--> statement-breakpoint
ALTER TABLE `background_tasks` ADD `watch_id` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `background_tasks_watch_unique` ON `background_tasks` (`watch_id`);