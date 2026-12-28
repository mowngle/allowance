ALTER TABLE `families` ADD `training_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Hand-written backfill: the column defaults to off for households created from
-- here on, but every family that already exists had the tracker before this
-- migration and keeps it.
UPDATE `families` SET `training_enabled` = 1;
