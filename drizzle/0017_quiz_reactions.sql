CREATE TABLE `quiz_reactions` (
	`quiz_id` integer NOT NULL,
	`chat_id` integer NOT NULL,
	`status` text NOT NULL,
	`text` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`quiz_id`, `chat_id`),
	FOREIGN KEY (`quiz_id`) REFERENCES `quizzes`(`id`) ON UPDATE no action ON DELETE cascade
);
