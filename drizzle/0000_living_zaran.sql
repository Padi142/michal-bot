CREATE TABLE IF NOT EXISTS `debtors` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`debtor_name` text NOT NULL,
	`amount_owed` integer NOT NULL,
	`payed` integer DEFAULT false NOT NULL,
	`currency` text DEFAULT 'CZK' NOT NULL,
	`reason` text DEFAULT '',
	`created` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `fridge_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`itemName` text NOT NULL,
	`quantity` integer DEFAULT 1 NOT NULL,
	`expiresOn` text,
	`added` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `friends` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`chatId` integer NOT NULL,
	`handle` text NOT NULL,
	`approved` integer DEFAULT false NOT NULL,
	`pronouns` text,
	`added` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pi_questions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`request_id` text NOT NULL,
	`protocol_version` integer,
	`tool_call_id` text,
	`session_id` text,
	`session_name` text,
	`cwd` text,
	`question` text,
	`options_json` text,
	`payload_json` text,
	`payload_hash` text,
	`state` text NOT NULL,
	`answer_kind` text,
	`answer_option_id` text,
	`answer_text` text,
	`close_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`telegram_chat_id` text,
	`telegram_message_id` integer,
	`custom_prompt_message_id` integer,
	`delivery_state` text,
	`delivery_attempts` integer DEFAULT 0 NOT NULL,
	`next_delivery_at` text,
	`last_delivery_error` text,
	`delivered_at` text,
	`answered_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `pi_questions_request_id_unique` ON `pi_questions` (`request_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pi_questions_state_expires_idx` ON `pi_questions` (`state`,`expires_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pi_questions_delivery_idx` ON `pi_questions` (`state`,`delivery_state`,`next_delivery_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pi_questions_custom_prompt_idx` ON `pi_questions` (`telegram_chat_id`,`custom_prompt_message_id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `scheduled_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chatId` integer NOT NULL,
	`message` text NOT NULL,
	`scheduledFor` text NOT NULL,
	`sent` integer DEFAULT false NOT NULL,
	`created` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `todos` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task` text NOT NULL,
	`category` text DEFAULT 'general',
	`completed` integer DEFAULT false NOT NULL,
	`created` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `video_ideas` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`idea` text NOT NULL,
	`filmed` integer DEFAULT false NOT NULL,
	`created` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `what_friends_want_from_me` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`friendId` integer NOT NULL,
	`request` text NOT NULL,
	`fulfilled` integer DEFAULT false NOT NULL,
	`created` text DEFAULT (CURRENT_DATE)
);
