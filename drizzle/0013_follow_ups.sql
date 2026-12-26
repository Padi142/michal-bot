CREATE TABLE `follow_up_checks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`follow_up_id` integer NOT NULL,
	`checked_at` integer NOT NULL,
	`report` text,
	`feedback` text,
	FOREIGN KEY (`follow_up_id`) REFERENCES `follow_ups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `follow_up_checks_follow_up_idx` ON `follow_up_checks` (`follow_up_id`,`checked_at`);--> statement-breakpoint
CREATE TABLE `follow_ups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`topic` text NOT NULL,
	`look_for` text NOT NULL,
	`until` text,
	`active` integer DEFAULT true NOT NULL,
	`misses` integer DEFAULT 0 NOT NULL,
	`dislikes` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`checked_at` integer,
	`next_check_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `follow_ups_due_idx` ON `follow_ups` (`active`,`next_check_at`);