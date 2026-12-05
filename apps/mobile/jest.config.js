/**
 * Two projects:
 *  - logic: pure TypeScript (data layer, row mapping, view models, string scan) under ts-jest in
 *    Node, like the rest of the developer's projects.
 *  - ui: React Native component tests (*.test.tsx) under jest-expo.
 * The dose engine is imported from its real folder (packages/dose-engine) and compiled with it.
 */
const path = require('path');

const engineSrc = path.resolve(__dirname, '../../packages/dose-engine/src/index.ts');
const moduleNameMapper = {
  '^@/(.*)$': '<rootDir>/src/$1',
  '^@medweb/dose-engine$': engineSrc,
};

module.exports = {
  globalSetup: '<rootDir>/jest.tz.js',
  projects: [
    {
      displayName: 'logic',
      preset: 'ts-jest',
      testEnvironment: 'node',
      roots: ['<rootDir>/src'],
      testMatch: ['**/*.test.ts'],
      moduleNameMapper,
      transform: {
        '^.+\\.ts$': [
          'ts-jest',
          {
            tsconfig: {
              strict: true,
              noUncheckedIndexedAccess: true,
              esModuleInterop: true,
              module: 'commonjs',
              moduleResolution: 'node10',
              ignoreDeprecations: '6.0',
              rootDir: path.resolve(__dirname, '../..'),
              target: 'es2022',
              allowImportingTsExtensions: true,
              noEmit: true,
              isolatedModules: true,
              types: ['jest', 'node'],
            },
          },
        ],
      },
    },
    {
      displayName: 'ui',
      preset: 'jest-expo',
      // Files of the dose engine live outside this folder; their Babel helpers come from here.
      modulePaths: ['<rootDir>/node_modules'],
      roots: ['<rootDir>/src', '<rootDir>/app'],
      testMatch: ['**/*.test.tsx'],
      moduleNameMapper,
      transformIgnorePatterns: [
        'node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|@sentry/react-native|native-base|react-native-svg|@tanstack/.*)',
      ],
    },
  ],
};
