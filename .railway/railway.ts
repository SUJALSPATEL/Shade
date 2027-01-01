import { defineRailway, github, project, service } from 'railway/iac';

/**
 * The API on Railway. Nothing here runs by itself: `railway config plan` shows
 * what would change and `railway config apply` changes it. Read the plan first,
 * because a service on Railway that is missing from this file would be deleted.
 *
 * Variables stay in Railway's dashboard and are never read or written from
 * here, so this file holds no secrets. The bucket is made by hand, because its
 * region cannot be changed later. See docs/DEPLOY_MODAL_RAILWAY.md.
 */
export default defineRailway(() =>
  project('shade', {
    variables: { managed: false },
    resources: [
      service('shade-api', {
        source: github('SUJALSPATEL/Shade', { branch: 'main' }),
        build: {
          builder: 'DOCKERFILE',
          dockerfilePath: 'apps/api/Dockerfile',
          watchPatterns: ['apps/api/**', 'packages/shared/**', 'package.json', 'package-lock.json', 'tsconfig.base.json'],
        },
        deploy: {
          // Runs before the new version takes over. If it fails, the old one stays.
          preDeployCommand: ['sh -c "cd /app/apps/api && node --import tsx src/db/migrate.ts"'],
          // Does not touch the database, so a sleeping Neon cannot fail a deployment.
          healthcheckPath: '/api/health/live',
          healthcheckTimeout: 120,
          sleepApplication: true,
          restartPolicyType: 'ON_FAILURE',
          restartPolicyMaxRetries: 5,
          // Time to finish open requests and hand started jobs to Modal.
          drainingSeconds: 30,
          limitOverride: { containers: { memoryBytes: 500_000_000 } },
        },
      }),
    ],
  }),
);
