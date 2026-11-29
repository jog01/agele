ALTER TABLE "trades" ADD COLUMN "fill_sequence" bigint;
--> statement-breakpoint
CREATE SEQUENCE "trades_fill_sequence_seq" OWNED BY "trades"."fill_sequence";
--> statement-breakpoint
WITH ordered_fills AS (
  SELECT "id", row_number() OVER (
    ORDER BY "executed_at", "slot", "transaction_index", "event_index",
      CASE WHEN "side" = 'buy' THEN 0 ELSE 1 END, "id"
  ) AS sequence
  FROM "trades"
)
UPDATE "trades"
SET "fill_sequence" = ordered_fills.sequence
FROM ordered_fills
WHERE "trades"."id" = ordered_fills."id";
--> statement-breakpoint
SELECT setval(
  'trades_fill_sequence_seq',
  COALESCE(max("fill_sequence"), 1),
  max("fill_sequence") IS NOT NULL
) FROM "trades";
--> statement-breakpoint
ALTER TABLE "trades"
  ALTER COLUMN "fill_sequence" SET DEFAULT nextval('trades_fill_sequence_seq'),
  ALTER COLUMN "fill_sequence" SET NOT NULL;