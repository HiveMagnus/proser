import { chromium } from 'playwright';
import { chromiumExecutablePath, launchChromium } from '@/lib/chromium';

jest.mock('playwright', () => ({
  chromium: {
    executablePath: jest.fn(() => '/fixture/playwright/chromium'),
    launch: jest.fn(async () => ({})),
  },
}));

describe('Chromium launcher', () => {
  const previous = process.env.PROSER_CHROMIUM_EXECUTABLE_PATH;

  afterEach(() => {
    if (previous === undefined) delete process.env.PROSER_CHROMIUM_EXECUTABLE_PATH;
    else process.env.PROSER_CHROMIUM_EXECUTABLE_PATH = previous;
    jest.clearAllMocks();
  });

  test('uses the Playwright-managed browser for native installs', async () => {
    delete process.env.PROSER_CHROMIUM_EXECUTABLE_PATH;
    expect(chromiumExecutablePath()).toBe('/fixture/playwright/chromium');
    await launchChromium();
    expect(chromium.launch).toHaveBeenCalledWith({ headless: true });
  });

  test('uses the same configured browser for discovery and launch', async () => {
    process.env.PROSER_CHROMIUM_EXECUTABLE_PATH = ' /fixture/chrome-headless-shell ';
    expect(chromiumExecutablePath()).toBe('/fixture/chrome-headless-shell');
    await launchChromium({ timeout: 5000 });
    expect(chromium.launch).toHaveBeenCalledWith({
      executablePath: '/fixture/chrome-headless-shell',
      headless: true,
      timeout: 5000,
    });
  });

  test('rejects a relative browser executable', () => {
    process.env.PROSER_CHROMIUM_EXECUTABLE_PATH = './chromium';
    expect(() => chromiumExecutablePath()).toThrow('must be absolute');
    expect(() => launchChromium()).toThrow('must be absolute');
    expect(chromium.launch).not.toHaveBeenCalled();
  });
});
