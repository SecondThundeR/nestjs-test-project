import { decoratorMetadata } from './test/typescript-decorator-metadata.js';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [decoratorMetadata()],
  resolve: { tsconfigPaths: true },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          setupFiles: ['./test/setup-env.ts'],
          include: ['{apps,libs}/**/*.unit.spec.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          globals: true,
          environment: 'node',
          setupFiles: ['./test/setup-env.ts'],
          include: ['{apps,libs,test}/**/*.integration-spec.ts'],
          // Includes pulling images on the first run.
          hookTimeout: 180_000,
          retry: 0,
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e',
          environment: 'node',
          include: ['test/e2e/**/*.e2e-spec.ts'],
          testTimeout: 30_000,
          retry: 0,
        },
      },
      {
        extends: true,
        test: {
          name: 'paypal-sandbox',
          environment: 'node',
          include: ['apps/orders/test/paypal.sandbox-spec.ts'],
          testTimeout: 30_000,
          retry: 0,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reportsDirectory: 'coverage/unit',
      include: ['{apps,libs}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
      exclude: [
        '**/test/**',
        '**/*.d.{ts,mts,cts}',
        '**/*.spec.ts',
        'apps/*/src/{*.module,main,data-source}.ts',
        'apps/*/src/entities/*.entity.ts',
        'apps/*/src/migrations/*.ts',
        'apps/cart/src/schemas/cart.schema.ts',
        'apps/users/src/scripts/create-admin.cli.ts',
        'libs/cache/src/cache.module.ts',
      ],
    },
  },
});
