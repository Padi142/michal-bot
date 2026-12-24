CREATE TABLE `owner_facts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`fact` text NOT NULL,
	`created` text DEFAULT (CURRENT_DATE)
);
--> statement-breakpoint
CREATE TABLE `owner_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `owner_messages_archived_idx` ON `owner_messages` (`archived`);--> statement-breakpoint
-- Hand-written from here on: drizzle-kit can't generate virtual tables or triggers.
-- remove_diacritics lets "prilis" find "příliš".
CREATE VIRTUAL TABLE `owner_messages_fts` USING fts5(content, content='owner_messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
--> statement-breakpoint
CREATE TRIGGER `owner_messages_fts_insert` AFTER INSERT ON `owner_messages` BEGIN
	INSERT INTO `owner_messages_fts` (rowid, content) VALUES (new.id, new.content);
END;
--> statement-breakpoint
CREATE TRIGGER `owner_messages_fts_delete` AFTER DELETE ON `owner_messages` BEGIN
	INSERT INTO `owner_messages_fts` (`owner_messages_fts`, rowid, content) VALUES ('delete', old.id, old.content);
END;
--> statement-breakpoint
CREATE TRIGGER `owner_messages_fts_update` AFTER UPDATE OF `content` ON `owner_messages` BEGIN
	INSERT INTO `owner_messages_fts` (`owner_messages_fts`, rowid, content) VALUES ('delete', old.id, old.content);
	INSERT INTO `owner_messages_fts` (rowid, content) VALUES (new.id, new.content);
END;
