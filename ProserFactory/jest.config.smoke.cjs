/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/smoke/**/*.test.ts'],
  transform: {
    '^.+\\.(ts|tsx)$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
    // hive-common and its jose dependency are ES modules; compile them for the CommonJS test runtime.
    '^.+/node_modules/(?:@hivemagnus/hive-common|jose)/.+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, module: 'commonjs', target: 'ES2022', esModuleInterop: true }, isolatedModules: true }],
  },
  transformIgnorePatterns: ['/node_modules/(?!(?:@hivemagnus/hive-common|jose)/)'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1'
  },
  // No setupFilesAfterEnv — smoke tests run without DB
  verbose: false,
  silent: true,
  maxWorkers: 1,
};
