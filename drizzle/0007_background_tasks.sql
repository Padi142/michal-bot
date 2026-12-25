CREATE TABLE `background_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`approval_id` text,
	`outside` integer DEFAULT false NOT NULL,
	`report` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `background_tasks_state_idx` ON `background_tasks` (`state`);