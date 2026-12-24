ALTER TABLE `scheduled_messages` ADD `kind` text DEFAULT 'reminder' NOT NULL;--> statement-breakpoint
ALTER TABLE `scheduled_messages` ADD `cron` text;--> statement-breakpoint
ALTER TABLE `scheduled_messages` ADD `failures` integer DEFAULT 0 NOT NULL;