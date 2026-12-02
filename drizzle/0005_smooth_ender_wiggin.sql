CREATE TABLE `activity_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`person_id` text NOT NULL,
	`local_date` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`alarmed_at` integer,
	FOREIGN KEY (`family_id`) REFERENCES `families`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `families` ADD `dog_name` text DEFAULT 'Amos' NOT NULL;--> statement-breakpoint
ALTER TABLE `families` ADD `cap_minutes` integer DEFAULT 15 NOT NULL;--> statement-breakpoint
ALTER TABLE `families` ADD `target_min` integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE `families` ADD `target_max` integer DEFAULT 3 NOT NULL;--> statement-breakpoint
CREATE INDEX `activity_sessions_family_date_idx` ON `activity_sessions` (`family_id`,`local_date`);--> statement-breakpoint
CREATE UNIQUE INDEX `activity_sessions_one_open_per_family` ON `activity_sessions` (`family_id`) WHERE "ended_at" is null;