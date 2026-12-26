CREATE TABLE `owner_notices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`message_id` integer NOT NULL,
	`kind` text NOT NULL,
	`friend_id` integer NOT NULL,
	`friend_chat_id` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `owner_notices_lookup` ON `owner_notices` (`chat_id`,`message_id`);