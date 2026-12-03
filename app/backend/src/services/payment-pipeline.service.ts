/**
 * RecoverAI — Payment Pipeline Service
 *
 * Phase 3, 4, 5 & 7: Payment Event Pipeline, Automatic Failure Analysis,
 * Recovery Intelligence & Recovery Recommendation
 *
 * Core service responsible for:
 * 1. Validating CanonicalPaymentEvents.
 * 2. Enforcing idempotency (preventing duplicate events from creating duplicate business records).
 * 3. Automatically triggering Failure Analysis for failed payments.
 * 4. Automatically generating Recovery Assessments (worthiness & estimated recoverable amount).
 * 5. Automatically generating Recovery Recommendations (Phase 7).
 * 6. Persisting payment events, failure records, recovery assessments, and recommendations in PostgreSQL.
 *
 * Strictly provider-agnostic. Operates only on CanonicalPaymentEvents.
 */

import { PrismaClient, Prisma } from "@prisma/client";
import {
  CanonicalPaymentEvent,
  CanonicalPaymentEventSchema,
  FailureAnalysisResult,
  PaymentPipelineResult,
  RecoveryAssessmentResult,
  RecoveryRecommendationResult,
} from "@recoverai/contracts";
import { prisma as defaultPrisma } from "../lib/prisma.js";
import { FailureAnalysisService } from "./failure-analysis.service.js";
import { RecoveryIntelligenceService } from "./recovery-intelligence.service.js";
import { RecoveryRecommendationService } from "./recovery-recommendation.service.js";
import { dashboardEventService } from "./dashboard-event.service.js";

export class PaymentPipelineService {
  constructor(
    private readonly db: PrismaClient = defaultPrisma,
    private readonly failureAnalysisService: FailureAnalysisService = new FailureAnalysisService(),
    private readonly recoveryIntelligenceService: RecoveryIntelligenceService = new RecoveryIntelligenceService(),
    private readonly recoveryRecommendationService: RecoveryRecommendationService = new RecoveryRecommendationService()
  ) {}

  /**
   * Processes an incoming canonical payment event through validation,
   * idempotency check, automatic failure analysis, recovery intelligence assessment, and persistence.
   */
  async processEvent(
    rawCanonicalEvent: unknown
  ): Promise<PaymentPipelineResult> {
    // 1. Validation against Canonical Contract
    const event: CanonicalPaymentEvent =
      CanonicalPaymentEventSchema.parse(rawCanonicalEvent);

    // 2. Idempotency Check: Query existing by compound unique [providerId, externalPaymentId]
    const existing = await this.db.paymentEvent.findUnique({
      where: {
        provider_external_unique: {
          providerId: event.providerId,
          externalPaymentId: event.externalPaymentId,
        },
      },
      include: {
        failure: true,
        assessment: true,
      },
    });

    if (existing) {
      // Check if this is a legitimate state transition (e.g. FAILED -> COMPLETED or PENDING -> COMPLETED)
      if (existing.status !== event.status) {
        const failureArtifacts =
          event.status === "FAILED" && !existing.failure
            ? await this.analyzeFailedEvent(event)
            : null;
        const transitionFailure = failureArtifacts?.failureAnalysis ?? null;

        const updated = await this.db.$transaction(async (tx) => {
          const updPayment = await tx.paymentEvent.update({
            where: { id: existing.id },
            data: {
              status: event.status,
              eventType: event.eventType,
              updatedAt: new Date(),
              ...(transitionFailure
                ? {
                    failureCode:
                      transitionFailure.originalFailureCode || event.failureCode || null,
                    failureMessage:
                      transitionFailure.originalFailureMessage || event.failureMessage || null,
                    metadata: {
                      ...((existing.metadata as Record<string, unknown> | null) ?? {}),
                      ...(event.metadata ?? {}),
                    } as Prisma.InputJsonValue,
                  }
                : {}),
            },
          });

          let btStatus: import("@prisma/client").BusinessTransactionStatus | undefined;
          let btAttribution: import("@prisma/client").RecoveryAttribution | undefined;

          if (updPayment.businessTransactionId) {
            const bt = await tx.businessTransaction.findUnique({
              where: { id: updPayment.businessTransactionId },
            });

            if (bt) {
              if (event.status === "COMPLETED") {
                if (bt.status !== "SUCCESSFUL" && bt.status !== "RECOVERED") {
                  const updatedBt = await tx.businessTransaction.update({
                    where: { id: bt.id },
                    data: {
                      status: "RECOVERED",
                      recoveryAttribution: "CUSTOMER",
                    },
                  });
                  btStatus = updatedBt.status;
                  btAttribution = updatedBt.recoveryAttribution;
                } else {
                  btStatus = bt.status;
                  btAttribution = bt.recoveryAttribution;
                }
              } else if (event.status === "FAILED") {
                const isResolved = bt.status === "SUCCESSFUL" || bt.status === "RECOVERED";
                const btAfter = isResolved
                  ? bt
                  : await tx.businessTransaction.update({
                      where: { id: bt.id },
                      data: { status: "FAILED" },
                    });
                btStatus = btAfter.status;
                btAttribution = btAfter.recoveryAttribution;
              }
            }
          }

          if (failureArtifacts && transitionFailure) {
            await this.persistFailureArtifacts(
              tx,
              updPayment.id,
              event,
              failureArtifacts,
              btStatus === "SUCCESSFUL" || btStatus === "RECOVERED"
            );
          }

          return { updPayment, btStatus, btAttribution };
        });

        dashboardEventService.emitDashboardEvent({
          type: "PAYMENT_PROCESSED",
          companyId: event.companyId,
          paymentEventId: updated.updPayment.id,
          businessTransactionId: updated.updPayment.businessTransactionId || undefined,
          status: updated.updPayment.status,
          timestamp: new Date().toISOString(),
        });

        return {
          status: "CREATED",
          isDuplicate: false,
          paymentEventId: updated.updPayment.id,
          externalPaymentId: updated.updPayment.externalPaymentId,
          companyId: event.companyId,
          providerId: updated.updPayment.providerId,
          businessTransactionId: updated.updPayment.businessTransactionId || undefined,
          businessTransactionStatus: updated.btStatus,
          recoveryAttribution: updated.btAttribution,
          amount: updated.updPayment.amount.toString(),
          currency: updated.updPayment.currency,
          paymentStatus: updated.updPayment.status,
          message: `Payment status transitioned from ${existing.status} to ${event.status}.`,
          failureAnalysis: transitionFailure
            ? {
                category: transitionFailure.category,
                reason: transitionFailure.reason,
                classification: transitionFailure.classification,
                isTemporary: transitionFailure.isTemporary,
              }
            : undefined,
        };
      }

      // Exact same status: Idempotent duplicate
      const existingRec = await this.db.recoveryRecommendation.findUnique({
        where: { paymentEventId: existing.id },
      });

      return {
        status: "DUPLICATE",
        isDuplicate: true,
        paymentEventId: existing.id,
        externalPaymentId: existing.externalPaymentId,
        companyId: event.companyId,
        providerId: existing.providerId,
        businessTransactionId: existing.businessTransactionId || undefined,
        amount: existing.amount.toString(),
        currency: existing.currency,
        paymentStatus: existing.status,
        message: "Duplicate payment event detected. Existing record preserved (idempotent).",
        failureAnalysis: existing.failure
          ? {
              category: existing.failure.category,
              reason: existing.failure.failureMessage || "No reason recorded",
              classification: "UNKNOWN",
              isTemporary: null,
            }
          : undefined,
        recoveryAssessment: existing.assessment
          ? {
              worthiness: existing.assessment.worthiness,
              estimatedRecoverableAmount: (
                existing.assessment.estimatedRecoverableAmount ?? 0
              ).toString(),
              confidence: existing.assessment.confidence,
              reasoning:
                existing.assessment.reasoning || "No reasoning recorded",
            }
          : undefined,
        recoveryRecommendation: existingRec
          ? {
              action: existingRec.action as import("@recoverai/contracts").RecoveryAction,
              status: existingRec.status as import("@recoverai/contracts").RecommendationStatus,
              reason: existingRec.reason || "No reason recorded",
              confidence: existingRec.confidence,
              ruleSource: "deterministic-rules-v1",
              mlUsed: false,
              mlProbability: null,
            }
          : undefined,
      };
    }

    // 3. Verify Provider Existence
    const provider = await this.db.provider.findUnique({
      where: { id: event.providerId },
    });
    if (!provider) {
      const error = new Error(`Provider not found: '${event.providerId}'`);
      (error as unknown as { code: string }).code = "PROVIDER_NOT_FOUND";
      throw error;
    }

    // 4. Automatic Failure Analysis, Recovery Intelligence & Recommendation (for failed payments)
    const isFailed = event.status === "FAILED";
    const { failureAnalysis, recoveryAssessment, recommendation } = isFailed
      ? await this.analyzeFailedEvent(event)
      : { failureAnalysis: null, recoveryAssessment: null, recommendation: null };

    // 5. Persist Payment Event, BusinessTransaction, PaymentFailure, and RecoveryAssessment in a Transaction
    try {
      const created = await this.db.$transaction(async (tx) => {
        // Resolve or create BusinessTransaction
        let businessTransaction = null;

        // Priority 1: Match by merchantReference
        if (event.merchantTransactionReference) {
          businessTransaction = await tx.businessTransaction.findFirst({
            where: {
              merchantReference: event.merchantTransactionReference,
            },
          });
        }

        // Priority 2: Match by orderReference
        if (!businessTransaction && event.orderReference) {
          businessTransaction = await tx.businessTransaction.findFirst({
            where: {
              orderReference: event.orderReference,
            },
          });
        }

        const isPaymentSuccess = event.status === "COMPLETED";

        if (!businessTransaction) {
          businessTransaction = await tx.businessTransaction.create({
            data: {
              merchantReference: event.merchantTransactionReference || null,
              orderReference: event.orderReference || null,
              amount: new Prisma.Decimal(event.amount),
              currency: event.currency,
              status: isPaymentSuccess
                ? "SUCCESSFUL"
                : event.status === "FAILED"
                ? "FAILED"
                : "PENDING",
              customerReference: event.customerReference || null,
              recoveryAttribution: "NONE",
              metadata: event.metadata
                ? (event.metadata as Prisma.InputJsonValue)
                : Prisma.JsonNull,
            },
          });
        } else {
          // Existing BusinessTransaction found!
          if (isPaymentSuccess) {
            // Customer or RecoverAI succeeded on this attempt!
            if (
              businessTransaction.status === "FAILED" ||
              businessTransaction.status === "PENDING"
            ) {
              const meta = event.metadata as Record<string, unknown> | undefined;
              const metaNotes = meta?.notes as Record<string, unknown> | undefined;
              const isRecoverAiAttribution = Boolean(
                metaNotes?.recoveryAttemptId ||
                  meta?.recoveryAttemptId ||
                  meta?.action === "RETRY_PAYMENT"
              );

              businessTransaction = await tx.businessTransaction.update({
                where: { id: businessTransaction.id },
                data: {
                  status: "RECOVERED",
                  recoveryAttribution: isRecoverAiAttribution
                    ? "RECOVERAI"
                    : "CUSTOMER",
                },
              });
            }
          } else if (event.status === "FAILED") {
            // If already successful or recovered, do not downgrade business transaction
            if (
              businessTransaction.status !== "SUCCESSFUL" &&
              businessTransaction.status !== "RECOVERED"
            ) {
              businessTransaction = await tx.businessTransaction.update({
                where: { id: businessTransaction.id },
                data: {
                  status: "FAILED",
                },
              });
            }
          }
        }

        const paymentRecord = await tx.paymentEvent.create({
          data: {
            externalPaymentId: event.externalPaymentId,
            providerId: event.providerId,
            businessTransactionId: businessTransaction.id,
            orderReference: event.orderReference || null,
            customerReference: event.customerReference || null,
            amount: new Prisma.Decimal(event.amount),
            currency: event.currency,
            status: event.status,
            paymentMethod: event.paymentMethod,
            eventType: event.eventType,
            failureCode: failureAnalysis
              ? failureAnalysis.originalFailureCode || event.failureCode || null
              : event.failureCode || null,
            failureMessage: failureAnalysis
              ? failureAnalysis.originalFailureMessage || event.failureMessage || null
              : event.failureMessage || null,
            eventTimestamp: new Date(event.eventTimestamp),
            metadata: event.metadata
              ? (event.metadata as Prisma.InputJsonValue)
              : Prisma.JsonNull,
          },
        });

        const isTxResolved =
          businessTransaction.status === "SUCCESSFUL" ||
          businessTransaction.status === "RECOVERED";

        const { assessment: createdAssessment, recommendation: createdRecommendation } =
          failureAnalysis
            ? await this.persistFailureArtifacts(
                tx,
                paymentRecord.id,
                event,
                { failureAnalysis, recoveryAssessment, recommendation },
                isTxResolved
              )
            : { assessment: null, recommendation: null };

        return {
          payment: paymentRecord,
          businessTransaction,
          failure: failureAnalysis,
          assessment: createdAssessment,
          recommendation: createdRecommendation,
        };
      }, {
        timeout: 30000,
        maxWait: 15000,
      });

      dashboardEventService.emitDashboardEvent({
        type: "PAYMENT_PROCESSED",
        companyId: event.companyId,
        paymentEventId: created.payment.id,
        businessTransactionId: created.businessTransaction.id,
        status: created.payment.status,
        timestamp: new Date().toISOString(),
      });

      return {
        status: "CREATED",
        isDuplicate: false,
        paymentEventId: created.payment.id,
        externalPaymentId: created.payment.externalPaymentId,
        companyId: event.companyId,
        providerId: created.payment.providerId,
        businessTransactionId: created.businessTransaction.id,
        businessTransactionStatus: created.businessTransaction.status,
        recoveryAttribution: created.businessTransaction.recoveryAttribution,
        amount: created.payment.amount.toString(),
        currency: created.payment.currency,
        paymentStatus: created.payment.status,
        message: isFailed
          ? "Failed payment event processed, analyzed, and recovery assessment persisted."
          : "Payment event processed and persisted successfully.",
        failureAnalysis: failureAnalysis
          ? {
              category: failureAnalysis.category,
              reason: failureAnalysis.reason,
              classification: failureAnalysis.classification,
              isTemporary: failureAnalysis.isTemporary,
            }
          : undefined,
        recoveryAssessment: recoveryAssessment
          ? {
              worthiness: recoveryAssessment.worthiness,
              estimatedRecoverableAmount:
                recoveryAssessment.estimatedRecoverableAmount.toString(),
              confidence: recoveryAssessment.confidence,
              reasoning: recoveryAssessment.reasoning,
            }
          : undefined,
        recoveryRecommendation: recommendation
          ? {
              action: recommendation.action,
              status: recommendation.status,
              reason: recommendation.reason,
              confidence: recommendation.confidence,
              ruleSource: recommendation.ruleSource,
              mlUsed: recommendation.mlUsed,
              mlProbability: recommendation.mlProbability,
            }
          : undefined,
      };

    } catch (err: unknown) {
      // Safe race-condition idempotency handler: if concurrent duplicate triggered P2002
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        const duplicate = await this.db.paymentEvent.findUnique({
          where: {
            provider_external_unique: {
              providerId: event.providerId,
              externalPaymentId: event.externalPaymentId,
            },
          },
          include: {
            failure: true,
            assessment: true,
            recommendation: true,
          },
        });

        if (duplicate) {
          return {
            status: "DUPLICATE",
            isDuplicate: true,
            paymentEventId: duplicate.id,
            externalPaymentId: duplicate.externalPaymentId,
            companyId: event.companyId,
            providerId: duplicate.providerId,
            businessTransactionId: duplicate.businessTransactionId || undefined,
            amount: duplicate.amount.toString(),
            currency: duplicate.currency,

            paymentStatus: duplicate.status,
            message: "Concurrent duplicate payment event detected. Existing record preserved.",
            failureAnalysis: duplicate.failure
              ? {
                  category: duplicate.failure.category,
                  reason: duplicate.failure.failureMessage || "No reason recorded",
                  classification: "UNKNOWN",
                  isTemporary: null,
                }
              : undefined,
            recoveryAssessment: duplicate.assessment
              ? {
                  worthiness: duplicate.assessment.worthiness,
                  estimatedRecoverableAmount: (
                    duplicate.assessment.estimatedRecoverableAmount ?? 0
                  ).toString(),
                  confidence: duplicate.assessment.confidence,
                  reasoning:
                    duplicate.assessment.reasoning || "No reasoning recorded",
                }
              : undefined,
            recoveryRecommendation: duplicate.recommendation
              ? {
                  action: duplicate.recommendation.action as import("@recoverai/contracts").RecoveryAction,
                  status: duplicate.recommendation.status as import("@recoverai/contracts").RecommendationStatus,
                  reason: duplicate.recommendation.reason || "No reason recorded",
                  confidence: duplicate.recommendation.confidence,
                  ruleSource: "deterministic-rules-v1",
                  mlUsed: false,
                  mlProbability: null,
                }
              : undefined,
          };
        }
      }

      throw err;
    }
  }

  private async analyzeFailedEvent(event: CanonicalPaymentEvent): Promise<{
    failureAnalysis: FailureAnalysisResult;
    recoveryAssessment: RecoveryAssessmentResult;
    recommendation: RecoveryRecommendationResult;
  }> {
    const failureAnalysis = this.failureAnalysisService.analyzeFailure(event);
    const recoveryAssessment = this.recoveryIntelligenceService.assessRecovery(
      event,
      failureAnalysis
    );
    const recommendation = await this.recoveryRecommendationService.recommend(
      event,
      failureAnalysis,
      recoveryAssessment
    );
    return { failureAnalysis, recoveryAssessment, recommendation };
  }

  private async persistFailureArtifacts(
    tx: Prisma.TransactionClient,
    paymentEventId: string,
    event: CanonicalPaymentEvent,
    artifacts: {
      failureAnalysis: FailureAnalysisResult;
      recoveryAssessment: RecoveryAssessmentResult | null;
      recommendation: RecoveryRecommendationResult | null;
    },
    isTxResolved: boolean
  ) {
    const { failureAnalysis, recoveryAssessment, recommendation } = artifacts;

    await tx.paymentFailure.create({
      data: {
        paymentEventId,
        category: failureAnalysis.category,
        failureCode: failureAnalysis.originalFailureCode || event.failureCode || null,
        failureMessage: failureAnalysis.originalFailureMessage || event.failureMessage || null,
        explanation: failureAnalysis.reason,
        failureSource: failureAnalysis.failureSource ?? null,
        failureStep: failureAnalysis.failureStep ?? null,
        failedAt: new Date(event.eventTimestamp),
      },
    });

    if (isTxResolved) {
      return { assessment: null, recommendation: null };
    }

    const assessment = recoveryAssessment
      ? await tx.recoveryAssessment.create({
          data: {
            paymentEventId,
            worthiness: recoveryAssessment.worthiness,
            estimatedRecoverableAmount:
              recoveryAssessment.estimatedRecoverableAmount > 0
                ? new Prisma.Decimal(recoveryAssessment.estimatedRecoverableAmount)
                : null,
            confidence: recoveryAssessment.confidence,
            reasoning: recoveryAssessment.reasoning,
            assessedAt: new Date(recoveryAssessment.assessedAt),
          },
        })
      : null;

    const createdRecommendation = recommendation
      ? await tx.recoveryRecommendation.create({
          data: {
            paymentEventId,
            action: recommendation.action,
            status: recommendation.status as import("@prisma/client").RecommendationStatus,
            reason: recommendation.reason,
            confidence: recommendation.confidence,
          },
        })
      : null;

    return { assessment, recommendation: createdRecommendation };
  }
}
