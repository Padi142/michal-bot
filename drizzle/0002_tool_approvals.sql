CREATE TABLE `tool_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`approval_ids` text NOT NULL,
	`messages` text NOT NULL,
	`created_at` integer NOT NULL
);
