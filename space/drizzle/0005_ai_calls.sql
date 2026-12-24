CREATE TABLE `ai_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`ok` integer NOT NULL,
	`ms` integer NOT NULL,
	`at` integer NOT NULL
);
