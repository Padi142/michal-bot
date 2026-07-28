ALTER TABLE `pi_questions` ADD `telegram_closed_at` text;--> statement-breakpoint
ALTER TABLE `pi_questions` ADD `telegram_edit_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pi_questions` ADD `next_telegram_edit_at` text;--> statement-breakpoint
CREATE INDEX `pi_questions_terminal_edit_idx` ON `pi_questions` (`state`,`telegram_closed_at`,`next_telegram_edit_at`);