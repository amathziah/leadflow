import { prisma } from '../../db/prisma.js';
import { QueueService } from '../jobs/queueService.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { LEAD_STATUS_FILTERS } from '../leads/leadStatus.js';

export class AnalyticsService {
  /**
   * Sales Manager Executive Dashboard Metrics
   */
  static async getManagerDashboard(orgId?: string) {
    const context = await getOrCreateDefaultContext();

    /**
     * Scope for every count below.
     *
     * LeadFlow runs as a single workspace: no auth, and no other endpoint
     * filters by organisation. This dashboard used to scope to the default
     * context's org while `/leads` returned everything, so the dashboard
     * reported 0 leads while the pipeline listed 23. Unless a caller asks for
     * a specific org, count the whole workspace so the numbers agree with the
     * rest of the app.
     */
    const scope = orgId ? { orgId } : {};
    void context; // ensures the default workspace exists before counting

    const [
      totalCompanies,
      totalLeads,
      statusBreakdown,
      scores,
      outreachStats,
      responseStats,
      users,
      queueMetrics,
      contactedLeads,
      repliedLeads,
    ] = await Promise.all([
      prisma.company.count({ where: scope }),
      prisma.lead.count({ where: scope }),
      prisma.lead.groupBy({
        by: ['status'],
        where: scope,
        _count: { id: true },
      }),
      prisma.lead.aggregate({
        where: { ...scope, leadScore: { not: null } },
        _avg: { leadScore: true },
        _max: { leadScore: true },
        _min: { leadScore: true },
      }),
      prisma.outreachMessage.groupBy({
        by: ['state'],
        _count: { id: true },
      }),
      prisma.inboundResponse.groupBy({
        by: ['classification'],
        _count: { id: true },
      }),
      prisma.user.findMany({
        where: scope,
        include: {
          assignedLeads: { select: { id: true, status: true, leadScore: true } },
          reviewedMessages: { select: { id: true } },
        },
      }),
      QueueService.getQueueMetrics(),
      // Outreach and replies are counted from their own records, not from lead
      // status: a status can be wrong (it is one field, rewritten by several
      // stages), a sent message cannot. A reply counts only if the lead was
      // actually emailed, so the funnel is a true funnel.
      prisma.outreachMessage.groupBy({
        by: ['leadId'],
        where: { state: 'SENT', ...(orgId ? { lead: { orgId } } : {}) },
      }),
      prisma.inboundResponse.groupBy({
        by: ['leadId'],
        where: { lead: { ...scope, outreachMessages: { some: { state: 'SENT' } } } },
      }),
    ]);

    // Map lead status counts
    const statusMap: Record<string, number> = {};
    statusBreakdown.forEach((s) => {
      statusMap[s.status] = s._count.id;
    });

    // Count by lifecycle group, not by single status: a lead is QUALIFIED only
    // for seconds, so single-status counts read near zero (see leadStatus.ts).
    const countOf = (statuses: readonly string[]) =>
      statuses.reduce((sum, status) => sum + (statusMap[status] || 0), 0);

    const disqualified = statusMap['DISQUALIFIED'] || 0;
    const converted = statusMap['CONVERTED'] || 0;
    const qualifiedCount = countOf(LEAD_STATUS_FILTERS.PASSED_QUALIFICATION);
    const outreachedCount = contactedLeads.length;
    const respondedCount = repliedLeads.length;
    const discoveredCount = totalLeads;

    // Conversion rates. `null` means "no denominator yet", which the UI renders
    // as an em dash. Earlier these fell back to invented constants (82.5 / 24.3
    // / 8.5), so an empty pipeline displayed healthy-looking performance.
    const rate = (numerator: number, denominator: number): number | null =>
      denominator > 0 ? Number(((numerator / denominator) * 100).toFixed(1)) : null;

    // Share of *evaluated* leads that passed; leads not yet qualified are not
    // counted as passing.
    const qualificationRate = rate(qualifiedCount, qualifiedCount + disqualified);
    const responseRate = rate(respondedCount, outreachedCount);
    const conversionRate = rate(converted, totalLeads);

    /** Share of the previous stage lost, computed from the real counts. */
    const dropoff = (previous: number, current: number): number | null =>
      previous > 0 ? Number((((previous - current) / previous) * 100).toFixed(1)) : null;


    // Outreach state map
    const outreachMap: Record<string, number> = {};
    outreachStats.forEach((o) => {
      outreachMap[o.state] = o._count.id;
    });

    // Inbound response intent map
    const intentMap: Record<string, number> = {};
    responseStats.forEach((r) => {
      intentMap[r.classification] = r._count.id;
    });

    // Team Performance breakdown
    const teamPerformance = users.map((u) => ({
      userId: u.id,
      name: u.name,
      role: u.role,
      assignedLeadsCount: u.assignedLeads.length,
      reviewedMessagesCount: u.reviewedMessages.length,
      averageScore:
        u.assignedLeads.length > 0
          ? Math.round(
              u.assignedLeads.reduce((acc, l) => acc + (l.leadScore || 0), 0) /
                u.assignedLeads.length
            )
          : 0,
    }));

    return {
      overview: {
        totalCompanies,
        totalLeads,
        qualifiedLeads: qualifiedCount,
        // null when nothing has been scored yet — previously defaulted to 78.
        averageLeadScore:
          scores._avg.leadScore === null ? null : Math.round(scores._avg.leadScore),
        qualificationRatePercent: qualificationRate,
        responseRatePercent: responseRate,
        conversionRatePercent: conversionRate,
      },
      funnel: [
        { stage: 'Discovered', count: discoveredCount, dropoff: null },
        {
          stage: 'Qualified',
          count: qualifiedCount,
          dropoff: dropoff(discoveredCount, qualifiedCount),
        },
        {
          stage: 'Outreach sent',
          count: outreachedCount,
          dropoff: dropoff(qualifiedCount, outreachedCount),
        },
        {
          stage: 'Replied',
          count: respondedCount,
          dropoff: dropoff(outreachedCount, respondedCount),
        },
        {
          stage: 'Converted',
          count: converted,
          dropoff: dropoff(respondedCount, converted),
        },
      ],
      outreachPipeline: {
        draftsPendingReview: outreachMap['DRAFT'] || 0,
        inReviewQueue: outreachMap['REVIEW'] || 0,
        approvedReadyToSend: outreachMap['APPROVED'] || 0,
        dispatchedSent: outreachMap['SENT'] || 0,
      },
      responseClassifications: {
        interested: intentMap['INTERESTED'] || 0,
        followUp: intentMap['FOLLOW_UP'] || 0,
        notInterested: intentMap['NOT_INTERESTED'] || 0,
        unsubscribe: intentMap['UNSUBSCRIBE'] || 0,
      },
      teamPerformance,
      observability: queueMetrics,
    };
  }

  /**
   * Salesperson Lead 360 View
   */
  static async getSalespersonLead360(leadId: string) {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        company: {
          include: {
            signals: { orderBy: { detectedAt: 'desc' } },
            researchDossiers: { orderBy: { generatedAt: 'desc' }, take: 1 },
            enrichments: true,
          },
        },
        scores: { orderBy: { scoredAt: 'desc' }, take: 1 },
        outreachMessages: {
          orderBy: { createdAt: 'desc' },
          include: { responses: true },
        },
        memoryItems: { orderBy: { timestamp: 'desc' } },
        facts: { orderBy: { createdAt: 'asc' } },
      },
    });

    if (!lead) throw new Error(`Lead not found: ${leadId}`);

    const latestScore = lead.scores[0];
    const dossier = lead.company?.researchDossiers[0];
    const researchToolOutputs = dossier?.rawToolOutputs as unknown as Record<string, any> | null | undefined;
    const researchRun = researchToolOutputs?._agentRun;
    const pipelineJobs = await prisma.jobQueueItem.findMany({
      where: {
        jobType: 'PROCESS_LEAD_PIPELINE',
        ...(lead.orgId ? { orgId: lead.orgId } : {}),
        payload: { path: ['leadId'], equals: lead.id },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        payload: true,
        status: true,
        attempts: true,
        maxAttempts: true,
        lastError: true,
        deferrals: true,
        scheduledAt: true,
        startedAt: true,
        createdAt: true,
        updatedAt: true,
        processedAt: true,
      },
    });
    const leadPipelineJobs = pipelineJobs
      .filter((job) => (job.payload as Record<string, any>)?.leadId === lead.id)
      .map(({ payload: _payload, ...job }) => job);
    const agentStageEvents = lead.memoryItems
      .filter((item) => item.eventType === 'AGENT_STAGE')
      .map((item) => ({
        id: item.id,
        timestamp: item.timestamp,
        description: item.deltaDescription,
        metadata: item.metadata,
      }));
    const qualificationSnapshot = lead.memoryItems.find((item) => item.eventType === 'QUALIFICATION_EVALUATED');

    // The company's stored web pages and crawl state, for the evidence panel.
    const companyId = lead.companyId;
    const [documents, targetCounts, crawlTimes, renderedTargets] = companyId
      ? await Promise.all([
          prisma.evidenceDocument.findMany({
            where: { companyId },
            select: {
              id: true, url: true, title: true, sourceType: true, structuredType: true, publisher: true, publishedAt: true,
              fetchedAt: true, retiredAt: true, retiredReason: true, _count: { select: { chunks: true } },
            },
            orderBy: { fetchedAt: 'desc' },
            take: 40,
          }),
          prisma.crawlTarget.groupBy({ by: ['status'], where: { companyId }, _count: { id: true } }),
          prisma.crawlTarget.aggregate({ where: { companyId }, _max: { lastFetchedAt: true }, _min: { nextCrawlAt: true } }),
          prisma.crawlTarget.count({ where: { companyId, rendered: true } }),
        ])
      : [[], [], null, 0];

    return {
      lead: {
        id: lead.id,
        fullName: lead.fullName,
        email: lead.email,
        role: lead.role || lead.contactRole,
        companyName: lead.companyName,
        website: lead.website || lead.company?.website,
        industry: lead.industry || lead.company?.industry,
        country: lead.company?.country,
        employeeCount: lead.company?.employeeCount,
        technologies: lead.company?.technologies || [],
        fundingStage: lead.company?.fundingStage,
        status: lead.status,
        conversationStage: lead.conversationStage,
        statusReason: lead.disqualificationReason,
        recheckAt: lead.recheckAt,
      },
      facts: lead.facts,
      score: {
        totalScore: latestScore?.totalScore ?? lead.leadScore ?? null,
        formulaVersion: latestScore?.formulaVersion ?? null,
        scoredAt: latestScore?.scoredAt,
        explanation: latestScore?.explanation || [],
      },
      signals: lead.company?.signals || [],
      research: dossier
        ? {
            summary: dossier.summary,
            painPoints: dossier.painPoints,
            strategicSignals: dossier.strategicSignals,
            qualificationReasons: dossier.qualificationReasons,
            confidenceScore: dossier.confidenceScore,
            generatedAt: dossier.generatedAt,
            agentVersion: dossier.agentVersion,
            toolOutputs: dossier.rawToolOutputs,
            generatedBy: researchRun?.generatedBy,
            fallbackReason: researchRun?.fallbackReason,
            model: researchRun?.model,
          }
        : null,
      outreach: lead.outreachMessages.map((m) => ({
        id: m.id,
        channel: m.channel,
        state: m.state,
        subject: m.subject,
        body: m.body,
        usedSignals: m.usedSignals,
        createdAt: m.createdAt,
        approvedAt: m.approvedAt,
        sentAt: m.sentAt,
        holdReason: m.holdReason,
        generation: lead.memoryItems.find((item) =>
          item.eventType === 'OUTREACH_DRAFTED' &&
          (item.metadata as Record<string, any> | null)?.messageId === m.id
        )?.metadata,
        responses: m.responses,
      })),
      history: lead.memoryItems,
      evidence: {
        documents: documents.map(({ _count, ...doc }) => ({ ...doc, chunks: _count.chunks })),
        crawl: {
          targetsByStatus: Object.fromEntries(targetCounts.map((t) => [t.status, t._count.id])),
          rendered: renderedTargets,
          lastCrawledAt: crawlTimes?._max.lastFetchedAt ?? null,
          nextCrawlAt: crawlTimes?._min.nextCrawlAt ?? null,
        },
      },
      agentTrace: {
        events: agentStageEvents,
        runs: leadPipelineJobs,
        qualification: qualificationSnapshot
          ? { timestamp: qualificationSnapshot.timestamp, metadata: qualificationSnapshot.metadata }
          : null,
        enrichment: (lead.company?.enrichments || []).map((item) => ({
          field: item.field,
          value: item.value,
          source: item.source,
          confidence: item.confidence,
          // EnrichmentRecord stores this as `fetchedAt`; the UI reads `createdAt`.
          createdAt: item.fetchedAt,
        })),
      },
    };
  }
}
