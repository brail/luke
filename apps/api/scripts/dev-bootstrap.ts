/**
 * Bootstrap script for the Luke API development database
 *
 * Responsibilities:
 * 1. Verify master key (fail-fast if missing)
 * 2. Full database reset (drop + migrations)
 * 3. Idempotent seed (admin user + base configurations)
 * 4. Post-seed sanity checks
 * 5. Single-use link to set the admin password (`db:grant-local-access`): there is no default one
 * 6. Exit code 0 on success, 1 on failure
 *
 * Prerequisites: docker-compose -f docker-compose.dev.yml up -d
 */

import { execSync } from 'child_process';

import { getMasterKey } from '@luke/core/server';
import { PRISMA_PACKAGE_ROOT } from '@luke/db';

import { runGrantLocalAccess } from './lib/grantLocalAccessCli.js';
import { createScriptPrismaClient } from './lib/prisma.js';


/**
 * Main bootstrap function
 */
async function bootstrap() {
  console.log('🚀 Luke API development bootstrap...\n');

  // 1. Verify master key
  try {
    getMasterKey();
    console.log('✅ Master key valid\n');
  } catch (error) {
    console.error('❌ Master key not accessible:', error);
    process.exit(1);
  }

  // 2. Reset the database
  console.log('🗑️  Reset database...');
  try {
    execSync('pnpm prisma migrate reset --force', {
      cwd: PRISMA_PACKAGE_ROOT,
      stdio: 'inherit',
    });
  } catch (error) {
    console.error(
      '\n❌ Database reset failed. This may be due to:'
    );
    console.error('   1. Prisma AI safety check (dangerous command detected)');
    console.error('   2. Database in use by other processes');
    console.error('\n🔧 Solutions:');
    console.error(
      '   - Run manually from packages/db, with apps/api/.env loaded: pnpm prisma migrate reset --force'
    );
    console.error('   - Or stop all processes and retry');
    console.error(
      '   - To bypass the AI check: PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes" pnpm prisma migrate reset --force'
    );
    throw error;
  }

  // 4. Seed the database
  console.log('\n🌱 Running seed...');
  const prisma = createScriptPrismaClient();

  try {
    // Import and run seed functions
    const { seedAdminUser, seedAppConfigs } = await import('../prisma/seed.js');

    await seedAdminUser(prisma);
    await seedAppConfigs(prisma);

    // 5. Sanity checks
    console.log('\n🔍 Sanity checks...');
    const [userCount, configCount, adminUser, criticalConfigs] =
      await Promise.all([
        prisma.user.count(),
        prisma.appConfig.count(),
        prisma.user.findFirst({ where: { username: 'admin' } }),
        prisma.appConfig.findMany({
          where: {
            key: {
              in: [
                'auth.nextAuthSecret',
                'security.password.minLength',
              ],
            },
          },
        }),
      ]);

    console.log(`   - User count: ${userCount}`);
    console.log(`   - Config count: ${configCount}`);
    console.log(`   - Admin user: ${adminUser ? '✅' : '❌'}`);
    console.log(`   - Critical configs: ${criticalConfigs.length}/2`);

    if (!adminUser || criticalConfigs.length < 2) {
      throw new Error('Sanity checks failed');
    }

    // 6. The admin has no password: issue its link through the recovery command, warnings included
    console.log('\n🔑 Admin password link (admin / admin@luke.local):');
    const exitCode = await runGrantLocalAccess(
      ['--username', 'admin', '--yes'],
      {
        out: line => console.log(line),
        err: line => console.error(line),
        interactive: false,
        ask: () => Promise.resolve(''),
      },
      prisma,
      process.env.DATABASE_URL
    );
    if (exitCode !== 0) {
      throw new Error('Admin password link not issued');
    }

    console.log('\n🎉 Bootstrap completed successfully!\n');
  } catch (error) {
    console.error('\n❌ Bootstrap failed:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

// Run bootstrap
bootstrap();
