ALTER TABLE "payment_failures" ADD COLUMN "explanation" TEXT,
ADD COLUMN "failure_source" TEXT,
ADD COLUMN "failure_step" TEXT;

UPDATE "payment_failures" pf
SET "explanation" = pf."failure_message",
    "failure_message" = NULLIF(pe."metadata"->'razorpayError'->>'description', ''),
    "failure_source" = NULLIF(pe."metadata"->'razorpayError'->>'source', ''),
    "failure_step" = NULLIF(pe."metadata"->'razorpayError'->>'step', '')
FROM "payment_events" pe
WHERE pe."id" = pf."payment_event_id";

UPDATE "payment_events" pe
SET "failure_message" = COALESCE(NULLIF(pe."metadata"->'razorpayError'->>'description', ''), pe."failure_message")
WHERE pe."status" = 'FAILED';
