ALTER TABLE "trades" ADD COLUMN "slot" bigint;--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "transaction_index" bigint;--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "event_index" bigint;