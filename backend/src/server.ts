import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import logger from './shared/logger.js';
import { requestLogger } from './http/middleware/requestLogger.js';
import { errorHandler } from './http/middleware/errorHandler.js';
import { connectDatabase, disconnectDatabase } from './db/prisma.js';
import apiRouter from './http/routes/index.js';
import { initTelemetry, shutdownTelemetry } from './shared/telemetry.js';

initTelemetry();

const app = express();

// 1. Security & Body Parsing
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({
  origin: env.NODE_ENV === 'development' ? '*' : false,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
// A CSV file arrives as text; everything else is small.
app.use(['/api/import', '/api/leadflow/import'], express.json({ limit: '10mb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


// 2. Request Telemetry
app.use(requestLogger);

// 3. API Routes
app.use('/api', apiRouter);

// Health shortcut
app.get('/health', (_req, res) => {
  res.status(200).json({
    success: true,
    status: 'UP',
    timestamp: new Date().toISOString(),
    service: 'leadflow-backend',
  });
});

// 4. 404
app.use((_req, res) => {
  res.status(404).json({ success: false, error: { message: 'API route not found', statusCode: 404 } });
});

// 5. Global Error Handler
app.use(errorHandler);

let server: any;

const bootstrap = async () => {
  try {
    logger.info('🚀 Starting LeadFlow AI Backend...');
    await connectDatabase();

    // Initialize Default Context & Seed Profile if needed
    const { getOrCreateDefaultContext } = await import('./modules/workspaces/seedService.js');
    await getOrCreateDefaultContext();

    // ICPs from before customer-defined rules: clear LeadFlow's old built-in
    // targets, keep anything a person chose (as rules). Runs once per ICP.
    const { IcpService } = await import('./modules/icp/icpService.js');
    await IcpService.migrateLegacyProfiles().catch((err) => logger.warn(`ICP migration skipped: ${err.message}`));

    // Start Asynchronous Queue Worker
    const { QueueService } = await import('./modules/jobs/queueService.js');
    QueueService.startWorker();

    // Watch for the model failing: one real call now, then the fallback rate
    // every few minutes. See modelHealthService.ts.
    const { ModelHealthService } = await import('./modules/health/modelHealthService.js');
    ModelHealthService.start();

    // Inboxes and parked leads, every few minutes.
    const { startMaintenance } = await import('./modules/jobs/maintenance.js');
    startMaintenance();

    const port = env.PORT;
    server = app.listen(port, () => {
      logger.info(`⚡ [Server] Running in ${env.NODE_ENV} mode on port ${port}`);
      logger.info(`🧠 LeadFlow AI Intelligence Engine ready on http://localhost:${port}`);
    });
  } catch (error) {
    logger.error('💥 Critical error during server bootstrap:', error);
    process.exit(1);
  }
};

process.on('uncaughtException', (error) => {
  logger.error('CRITICAL: Uncaught Exception:', error);
  gracefulShutdown(1);
});

process.on('unhandledRejection', (reason) => {
  logger.error('CRITICAL: Unhandled Rejection:', { reason });
  gracefulShutdown(1);
});

const gracefulShutdown = async (exitCode = 0) => {
  logger.info('🔌 Initiating graceful shutdown...');
  const { stopMaintenance } = await import('./modules/jobs/maintenance.js');
  stopMaintenance();
  const { QueueService } = await import('./modules/jobs/queueService.js');
  await QueueService.stopWorker();
  await shutdownTelemetry();
  const { ModelHealthService } = await import('./modules/health/modelHealthService.js');
  ModelHealthService.stop();
  if (server) server.close(() => logger.info('HTTP server closed.'));
  await disconnectDatabase();
  logger.info('Shutdown complete.');
  process.exit(exitCode);
};

process.on('SIGTERM', () => { logger.info('SIGTERM received.'); gracefulShutdown(0); });
process.on('SIGINT', () => { logger.info('SIGINT received.'); gracefulShutdown(0); });

bootstrap();
