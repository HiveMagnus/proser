import pino from 'pino';
import { context, trace } from '@opentelemetry/api';
import fs from 'fs';
import path from 'path';
import { prepareOwnerOnlyLogFile, pruneDatedLogFiles, retentionHours, withDateSuffix } from './logFiles';
import { REDACTED, credentialRedactionPaths } from './requestRedaction';

const isTest = process.env.NODE_ENV === 'test';

// Resolve log directory and files from env
const LOG_DIR = process.env.PROSER_LOG_DIR || process.env.LOG_DIR || '/tmp/proser';
const APP_LOG_FILE = process.env.PROSER_APP_LOG_FILE || 'backend.log';
const PROMPT_LOG_FILE = process.env.PROSER_PROMPT_LOG_FILE || 'prompts.log';

// Ensure directory exists (best effort)
try { fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 }); } catch {}

// Both logs can hold request metadata or prompt content: create them readable
// by the service account only, before the asynchronous destinations open them.
const appLogName = withDateSuffix(APP_LOG_FILE);
const promptLogName = withDateSuffix(PROMPT_LOG_FILE);
const appLogPath = path.join(LOG_DIR, appLogName);
const promptLogPath = path.join(LOG_DIR, promptLogName);
prepareOwnerOnlyLogFile(appLogPath);
prepareOwnerOnlyLogFile(promptLogPath);
const appLogDest = pino.destination({ dest: appLogPath, sync: false, mode: 0o600 });
const promptLogDest = pino.destination({ dest: promptLogPath, sync: false, mode: 0o600 });
// CLI help/version may exit before asynchronous file descriptors open. Register
// all logger destinations at construction; services keep asynchronous logging.
const loggerDestinationReadiness: Promise<void>[] = [];
export function registerLoggerDestination(destination: ReturnType<typeof pino.destination>): void {
  const readyPromise = new Promise<void>((resolve, reject) => {
    const ready = () => { destination.off('error', failed); resolve(); };
    const failed = (error: Error) => { destination.off('ready', ready); reject(error); };
    destination.once('ready', ready);
    destination.once('error', failed);
  });
  void readyPromise.catch(() => undefined);
  loggerDestinationReadiness.push(readyPromise);
}
registerLoggerDestination(appLogDest);
registerLoggerDestination(promptLogDest);
export async function waitForLoggerDestinations(): Promise<void> {
  await Promise.all(loggerDestinationReadiness);
}

// Dated files from earlier days are removed at startup once they are older
// than the retention window. The application log keeps seven days by default.
pruneDatedLogFiles(LOG_DIR, PROMPT_LOG_FILE, retentionHours(process.env.AI_PROMPT_LOG_RETENTION_HOURS, 24), promptLogName);
pruneDatedLogFiles(LOG_DIR, APP_LOG_FILE, retentionHours(process.env.PROSER_APP_LOG_RETENTION_HOURS, 168), appLogName);

const baseConfig: pino.LoggerOptions = {
  level: isTest ? 'silent' : (process.env.LOG_LEVEL || 'info'),
  formatters: {
    level: (label) => ({ level: label })
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  // Credential headers never reach a log, whichever call logs the request.
  redact: { paths: credentialRedactionPaths, censor: REDACTED },
  mixin() {
    // Attach trace/span ids if a span is active
    try {
      const span = trace.getSpan(context.active());
      const spanContext = span?.spanContext();
      if (spanContext) {
        return {
          trace_id: spanContext.traceId,
          span_id: spanContext.spanId,
        };
      }
    } catch {
      // ignore if no context
    }
    return {};
  }
};

// Main application logger -> file
const logger = pino(baseConfig, appLogDest);

// Dedicated prompts logger -> separate file
const promptLogger = pino({ ...baseConfig, level: isTest ? 'silent' : 'info' }, promptLogDest);

export default logger;
export { promptLogger };
