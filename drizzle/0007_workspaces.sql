CREATE TABLE `workspace_next_steps` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` integer NOT NULL,
	`title` text NOT NULL,
	`details` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'todo' NOT NULL,
	`priority` text DEFAULT 'normal' NOT NULL,
	`created` text DEFAULT (CURRENT_DATE),
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_next_steps_workspace_idx` ON `workspace_next_steps` (`workspace_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE TABLE `workspace_notes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` integer NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`content` text NOT NULL,
	`pinned` integer DEFAULT false NOT NULL,
	`created` text DEFAULT (CURRENT_DATE),
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_notes_workspace_idx` ON `workspace_notes` (`workspace_id`,`pinned`,`updated_at`);--> statement-breakpoint
CREATE TABLE `workspace_sources` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` integer NOT NULL,
	`title` text NOT NULL,
	`url` text DEFAULT '' NOT NULL,
	`kind` text DEFAULT 'other' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`created` text DEFAULT (CURRENT_DATE),
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_sources_workspace_idx` ON `workspace_sources` (`workspace_id`,`updated_at`);--> statement-breakpoint
CREATE TABLE `workspaces` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`tags` text DEFAULT '' NOT NULL,
	`created` text DEFAULT (CURRENT_DATE),
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspaces_slug_unique` ON `workspaces` (`slug`);--> statement-breakpoint
CREATE INDEX `workspaces_status_updated_idx` ON `workspaces` (`status`,`updated_at`);--> statement-breakpoint
-- Hand-written from here on: drizzle-kit can't generate virtual tables or triggers.
-- remove_diacritics lets "prilis" find "příliš".
CREATE VIRTUAL TABLE `workspaces_fts` USING fts5(name, summary, tags, content='workspaces', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
--> statement-breakpoint
CREATE TRIGGER `workspaces_fts_insert` AFTER INSERT ON `workspaces` BEGIN
	INSERT INTO `workspaces_fts` (rowid, name, summary, tags) VALUES (new.id, new.name, new.summary, new.tags);
END;
--> statement-breakpoint
CREATE TRIGGER `workspaces_fts_delete` AFTER DELETE ON `workspaces` BEGIN
	INSERT INTO `workspaces_fts` (`workspaces_fts`, rowid, name, summary, tags) VALUES ('delete', old.id, old.name, old.summary, old.tags);
END;
--> statement-breakpoint
CREATE TRIGGER `workspaces_fts_update` AFTER UPDATE OF `name`, `summary`, `tags` ON `workspaces` BEGIN
	INSERT INTO `workspaces_fts` (`workspaces_fts`, rowid, name, summary, tags) VALUES ('delete', old.id, old.name, old.summary, old.tags);
	INSERT INTO `workspaces_fts` (rowid, name, summary, tags) VALUES (new.id, new.name, new.summary, new.tags);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `workspace_notes_fts` USING fts5(title, content, content='workspace_notes', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
--> statement-breakpoint
CREATE TRIGGER `workspace_notes_fts_insert` AFTER INSERT ON `workspace_notes` BEGIN
	INSERT INTO `workspace_notes_fts` (rowid, title, content) VALUES (new.id, new.title, new.content);
END;
--> statement-breakpoint
CREATE TRIGGER `workspace_notes_fts_delete` AFTER DELETE ON `workspace_notes` BEGIN
	INSERT INTO `workspace_notes_fts` (`workspace_notes_fts`, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
END;
--> statement-breakpoint
CREATE TRIGGER `workspace_notes_fts_update` AFTER UPDATE OF `title`, `content` ON `workspace_notes` BEGIN
	INSERT INTO `workspace_notes_fts` (`workspace_notes_fts`, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
	INSERT INTO `workspace_notes_fts` (rowid, title, content) VALUES (new.id, new.title, new.content);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `workspace_sources_fts` USING fts5(title, url, summary, content='workspace_sources', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
--> statement-breakpoint
CREATE TRIGGER `workspace_sources_fts_insert` AFTER INSERT ON `workspace_sources` BEGIN
	INSERT INTO `workspace_sources_fts` (rowid, title, url, summary) VALUES (new.id, new.title, new.url, new.summary);
END;
--> statement-breakpoint
CREATE TRIGGER `workspace_sources_fts_delete` AFTER DELETE ON `workspace_sources` BEGIN
	INSERT INTO `workspace_sources_fts` (`workspace_sources_fts`, rowid, title, url, summary) VALUES ('delete', old.id, old.title, old.url, old.summary);
END;
--> statement-breakpoint
CREATE TRIGGER `workspace_sources_fts_update` AFTER UPDATE OF `title`, `url`, `summary` ON `workspace_sources` BEGIN
	INSERT INTO `workspace_sources_fts` (`workspace_sources_fts`, rowid, title, url, summary) VALUES ('delete', old.id, old.title, old.url, old.summary);
	INSERT INTO `workspace_sources_fts` (rowid, title, url, summary) VALUES (new.id, new.title, new.url, new.summary);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `workspace_next_steps_fts` USING fts5(title, details, content='workspace_next_steps', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
--> statement-breakpoint
CREATE TRIGGER `workspace_next_steps_fts_insert` AFTER INSERT ON `workspace_next_steps` BEGIN
	INSERT INTO `workspace_next_steps_fts` (rowid, title, details) VALUES (new.id, new.title, new.details);
END;
--> statement-breakpoint
CREATE TRIGGER `workspace_next_steps_fts_delete` AFTER DELETE ON `workspace_next_steps` BEGIN
	INSERT INTO `workspace_next_steps_fts` (`workspace_next_steps_fts`, rowid, title, details) VALUES ('delete', old.id, old.title, old.details);
END;
--> statement-breakpoint
CREATE TRIGGER `workspace_next_steps_fts_update` AFTER UPDATE OF `title`, `details` ON `workspace_next_steps` BEGIN
	INSERT INTO `workspace_next_steps_fts` (`workspace_next_steps_fts`, rowid, title, details) VALUES ('delete', old.id, old.title, old.details);
	INSERT INTO `workspace_next_steps_fts` (rowid, title, details) VALUES (new.id, new.title, new.details);
END;
