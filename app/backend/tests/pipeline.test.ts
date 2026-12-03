import { describe, expect, it, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { PaymentPipelineService } from "../src/services/payment-pipeline.service.js";
import { CanonicalPaymentEvent } from "@recoverai/contracts";

const prisma = new PrismaClient();
const pipelineService = new PaymentPipelineService(prisma);

describe("Phase 3 — PaymentPipelineService", () => {
  const testExternalId = `pay_pipeline_test_${Date.now()}`;

  afterAll(async () => {
    // Cleanup records in FK-safe order: recommendation → assessment → failure → event
    await prisma.recoveryRecommendation.deleteMany({
      where: {
        paymentEvent: {
          externalPaymentId: { startsWith: "pay_pipeline_test_" },
        },
      },
    });
    await prisma.recoveryAssessment.deleteMany({
      where: {
        paymentEvent: {
          externalPaymentId: { startsWith: "pay_pipeline_test_" },
        },
      },
    });
    await prisma.paymentFailure.deleteMany({
      where: {
        paymentEvent: {
          externalPaymentId: { startsWith: "pay_pipeline_test_" },
        },
      },
    });
    await prisma.paymentEvent.deleteMany({
      where: {
        externalPaymentId: { startsWith: "pay_pipeline_test_" },
      },
    });
    await prisma.$disconnect();
  });

  it("persists a valid new canonical payment event", async () => {
    const event: CanonicalPaymentEvent = {
      externalPaymentId: testExternalId,
      providerId: "provider_demo_sandbox",
      customerReference: "cust_test_pipeline",
      amount: 3499.0,
      currency: "INR",
      status: "FAILED",
      paymentMethod: "UPI",
      eventType: "PAYMENT_FAILED",
      failureCode: "PSP_DEBIT_FAILED",
      failureMessage: "Bank server declined transaction",
      failureCategory: "BANK",
      eventTimestamp: new Date(),
      metadata: { isTest: true },
    };

    const result = await pipelineService.processEvent(event);

    expect(result.status).toBe("CREATED");
    expect(result.isDuplicate).toBe(false);
    expect(result.paymentEventId).toBeDefined();
    expect(result.externalPaymentId).toBe(testExternalId);

    // Verify record in PostgreSQL
    const saved = await prisma.paymentEvent.findUnique({
      where: { id: result.paymentEventId },
      include: { failure: true },
    });

    expect(saved).not.toBeNull();
    expect(saved?.externalPaymentId).toBe(testExternalId);
    expect(Number(saved?.amount)).toBe(3499);
    expect(saved?.failure).not.toBeNull();
    expect(saved?.failure?.category).toBe("BANK");
    expect(saved?.failure?.failureCode).toBe("PSP_DEBIT_FAILED");
  });

  it("safely handles duplicate payment events (idempotency)", async () => {
    const duplicateEvent: CanonicalPaymentEvent = {
      externalPaymentId: testExternalId,
      providerId: "provider_demo_sandbox",
      amount: 3499.0,
      currency: "INR",
      status: "FAILED",
      paymentMethod: "UPI",
      eventType: "PAYMENT_FAILED",
      eventTimestamp: new Date(),
    };

    // Re-submit the exact same event
    const result = await pipelineService.processEvent(duplicateEvent);

    expect(result.status).toBe("DUPLICATE");
    expect(result.isDuplicate).toBe(true);
    expect(result.externalPaymentId).toBe(testExternalId);
    expect(result.message).toContain("Duplicate payment event detected");

    // Verify no additional duplicate records were created
    const count = await prisma.paymentEvent.count({
      where: { externalPaymentId: testExternalId },
    });
    expect(count).toBe(1);
  });

  it("keeps the raw provider failure message separate from the analysis explanation", async () => {
    const result = await pipelineService.processEvent({
      externalPaymentId: `pay_pipeline_test_raw_${Date.now()}`,
      providerId: "provider_demo_sandbox",
      amount: 1200.0,
      currency: "INR",
      status: "FAILED",
      paymentMethod: "CARD",
      eventType: "PAYMENT_FAILED",
      failureCode: "card_declined",
      failureMessage: "Your card was declined by the issuing bank.",
      eventTimestamp: new Date(),
      metadata: {
        razorpayError: {
          code: "BAD_REQUEST_ERROR",
          description: "Your card was declined by the issuing bank.",
          source: "bank",
          step: "payment_authorization",
          reason: "card_declined",
        },
      },
    } satisfies CanonicalPaymentEvent);

    const saved = await prisma.paymentEvent.findUnique({
      where: { id: result.paymentEventId },
      include: { failure: true },
    });

    expect(saved?.failureMessage).toBe("Your card was declined by the issuing bank.");
    expect(saved?.failure?.failureMessage).toBe("Your card was declined by the issuing bank.");
    expect(saved?.failure?.explanation).toBeTruthy();
    expect(saved?.failure?.explanation).not.toBe(saved?.failure?.failureMessage);
    expect(saved?.failure?.failureSource).toBe("bank");
    expect(saved?.failure?.failureStep).toBe("payment_authorization");
  });

  it("analyzes the failure when an existing PENDING payment transitions to FAILED", async () => {
    const externalPaymentId = `pay_pipeline_test_transition_${Date.now()}`;
    const base = {
      externalPaymentId,
      providerId: "provider_demo_sandbox",
      amount: 999.0,
      currency: "INR",
      paymentMethod: "UPI" as const,
      eventTimestamp: new Date(),
    };

    await pipelineService.processEvent({
      ...base,
      status: "PENDING",
      eventType: "PAYMENT_CREATED",
    } satisfies CanonicalPaymentEvent);

    const result = await pipelineService.processEvent({
      ...base,
      status: "FAILED",
      eventType: "PAYMENT_FAILED",
      failureCode: "NETWORK_TIMEOUT",
      failureMessage: "Gateway timed out while contacting the bank",
    } satisfies CanonicalPaymentEvent);

    expect(result.paymentStatus).toBe("FAILED");
    expect(result.failureAnalysis).toBeDefined();

    const saved = await prisma.paymentEvent.findUnique({
      where: { id: result.paymentEventId },
      include: {
        failure: true,
        assessment: true,
        recommendation: true,
        businessTransaction: true,
      },
    });

    expect(saved?.failureCode).toBe("NETWORK_TIMEOUT");
    expect(saved?.failure?.failureMessage).toBe("Gateway timed out while contacting the bank");
    expect(saved?.failure?.explanation).toBeTruthy();
    expect(saved?.assessment).not.toBeNull();
    expect(saved?.recommendation).not.toBeNull();
    expect(saved?.businessTransaction?.status).toBe("FAILED");
  });

  it("rejects payment event when provider does not exist", async () => {
    const invalidProviderEvent: CanonicalPaymentEvent = {
      externalPaymentId: `pay_invalid_prov_${Date.now()}`,
      providerId: "non_existent_provider_9999",
      amount: 100.0,
      currency: "INR",
      status: "COMPLETED",
      paymentMethod: "CARD",
      eventType: "PAYMENT_COMPLETED",
      eventTimestamp: new Date(),
    };

    await expect(
      pipelineService.processEvent(invalidProviderEvent)
    ).rejects.toThrowError(/Provider not found/);
  });
});
