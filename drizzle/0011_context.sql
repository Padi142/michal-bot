CREATE TABLE `owner_checkpoint` (
	`id` integer PRIMARY KEY NOT NULL,
	`first_id` integer NOT NULL,
	`through_id` integer NOT NULL,
	`summary` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `owner_telegram_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`message_id` integer NOT NULL,
	`history_id` integer NOT NULL,
	FOREIGN KEY (`history_id`) REFERENCES `owner_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `owner_telegram_lookup` ON `owner_telegram_messages` (`chat_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `owner_telegram_history` ON `owner_telegram_messages` (`history_id`);--> statement-breakpoint
ALTER TABLE `owner_messages` ADD `automation` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `owner_messages` ADD `question_id` integer;--> statement-breakpoint
CREATE INDEX `owner_messages_question_idx` ON `owner_messages` (`question_id`);--> statement-breakpoint
ALTER TABLE `scheduled_messages` ADD `result_history_id` integer;--> statement-breakpoint
-- Older runs wrote the scheduled title and reply as adjacent rows.
UPDATE owner_messages SET question_id = id - 1
WHERE role = 'assistant' AND EXISTS (
    SELECT 1 FROM owner_messages AS previous
    WHERE previous.id = owner_messages.id - 1 AND previous.role = 'user'
);
--> statement-breakpoint
UPDATE owner_messages SET automation = 1
WHERE role = 'user' AND content LIKE '[Scheduled automation] %';
--> statement-breakpoint
UPDATE owner_messages SET automation = 1
WHERE question_id IN (SELECT id FROM owner_messages WHERE automation = 1);
