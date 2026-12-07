import { isAbsolute } from 'node:path';
import { chromium, type LaunchOptions } from 'playwright';

function configuredExecutable(): string | undefined {
  const executable = process.env.PROSER_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (executable && !isAbsolute(executable))
    throw new Error('PROSER_CHROMIUM_EXECUTABLE_PATH must be absolute.');
  return executable || undefined;
}

export function chromiumExecutablePath(): string {
  return configuredExecutable() ?? chromium.executablePath();
}

export function launchChromium(options: Pick<LaunchOptions, 'timeout'> = {}) {
  const executablePath = configuredExecutable();
  return chromium.launch({ ...options, headless: true, ...(executablePath ? { executablePath } : {}) });
}
