/**
 * Test to validate the idempotency and functionality of the seed
 *
 * Verifies:
 * - seedAdminUser creates admin if it doesn't exist, with no identity and no password
 * - seedAdminUser is idempotent (no duplication) and leaves any existing account unchanged
 * - seedAppConfigs creates base configurations
 * - seedAppConfigs is idempotent (no duplication)
 * - No LDAP configuration in the seed
 * - seedContextData creates a usable brand, season, and pricing parameter set
 */

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';

import { classifyMargin } from '@luke/core';
import { PrismaClient } from '@luke/db';

import { seedAdminUser, seedAppConfigs, seedContextData } from '../prisma/seed';
import { calculateForward, toCalcParams } from '../src/services/pricing.service';

import { setupTestDb } from './helpers/database';

describe('Bootstrap & Seed', () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = await setupTestDb();
  });

  beforeEach(async () => {
    // Clean the database before each test
    await prisma.localCredential.deleteMany();
    await prisma.identity.deleteMany();
    await prisma.user.deleteMany();
    await prisma.appConfig.deleteMany();
  });

  it('seedAdminUser creates the admin if it does not exist', async () => {
    await seedAdminUser(prisma);

    const admin = await prisma.user.findFirst({
      where: { username: 'admin' },
      include: {
        identities: {
          include: {
            localCredential: true,
          },
        },
      },
    });

    expect(admin).toBeTruthy();
    expect(admin?.email).toBe('admin@luke.local');
    expect(admin?.role).toBe('admin');
    expect(admin?.isActive).toBe(true);
    // No default credential: the password is set through a single-use link.
    expect(admin?.identities).toHaveLength(0);
  });

  it('seedAdminUser leaves an existing account unchanged: inactive, matched by email only', async () => {
    const existing = await prisma.user.create({
      data: {
        email: 'admin@luke.local',
        username: 'someone',
        role: 'admin',
        timezone: 'Europe/Rome',
        isActive: false,
      },
    });

    await seedAdminUser(prisma);

    expect(await prisma.user.count()).toBe(1);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: existing.id } })).toEqual(existing);
    expect(await prisma.identity.count()).toBe(0);
    expect(await prisma.userToken.count()).toBe(0);
  });

  it('seedAdminUser is idempotent', async () => {
    // First run
    await seedAdminUser(prisma);
    const count1 = await prisma.user.count();
    const admin1 = await prisma.user.findFirst({
      where: { username: 'admin' },
    });

    // Second run
    await seedAdminUser(prisma);
    const count2 = await prisma.user.count();
    const admin2 = await prisma.user.findFirst({
      where: { username: 'admin' },
    });

    expect(count2).toBe(count1); // No duplication
    expect(admin1?.id).toBe(admin2?.id); // Same user
  });

  it('seedAppConfigs crea configurazioni base', async () => {
    await seedAppConfigs(prisma);

    const [nextAuthSecret, appName, appEnvironment, passwordMinLength, authStrategy] =
      await Promise.all([
        prisma.appConfig.findUnique({ where: { key: 'auth.nextAuthSecret' } }),
        prisma.appConfig.findUnique({ where: { key: 'app.name' } }),
        prisma.appConfig.findUnique({ where: { key: 'app.environment' } }),
        prisma.appConfig.findUnique({
          where: { key: 'security.password.minLength' },
        }),
        prisma.appConfig.findUnique({ where: { key: 'auth.strategy' } }),
      ]);

    expect(nextAuthSecret).toBeTruthy();
    expect(nextAuthSecret?.isEncrypted).toBe(true);
    // Deprecated keys with no reader: no longer seeded (ADR-033 keeps them registered).
    expect(appName).toBeNull();
    expect(appEnvironment).toBeNull();
    expect(passwordMinLength?.value).toBe('12');
    expect(authStrategy?.value).toBe('local-first');
  });

  it('seedAppConfigs is idempotent', async () => {
    // First run
    await seedAppConfigs(prisma);
    const count1 = await prisma.appConfig.count();

    // Second run
    await seedAppConfigs(prisma);
    const count2 = await prisma.appConfig.count();

    expect(count2).toBe(count1); // No duplication
  });

  it('no LDAP configuration in the seed', async () => {
    await seedAppConfigs(prisma);

    const ldapConfigs = await prisma.appConfig.findMany({
      where: { key: { startsWith: 'auth.ldap.' } },
    });

    expect(ldapConfigs.length).toBe(0);
  });

  it('critical configuration keys are present', async () => {
    await seedAppConfigs(prisma);

    const criticalKeys = [
      'auth.nextAuthSecret',
      'security.password.minLength',
      'auth.strategy',
      'app.locale',
      'app.defaultTimezone',
    ];

    const configs = await prisma.appConfig.findMany({
      where: { key: { in: criticalKeys } },
    });

    expect(configs).toHaveLength(criticalKeys.length);

    // Verify specific values
    const authStrategy = configs.find(c => c.key === 'auth.strategy');
    const locale = configs.find(c => c.key === 'app.locale');

    expect(authStrategy?.value).toBe('local-first');
    expect(locale?.value).toBe('it-IT');
  });

  it('rateLimit is valid JSON', async () => {
    await seedAppConfigs(prisma);

    const rateLimitConfig = await prisma.appConfig.findUnique({
      where: { key: 'rateLimit' },
    });

    expect(rateLimitConfig).toBeTruthy();
    expect(rateLimitConfig?.isEncrypted).toBe(false);

    const rateLimit = JSON.parse(rateLimitConfig!.value);
    expect(rateLimit).toHaveProperty('login');
    expect(rateLimit).toHaveProperty('passwordChange');
    expect(rateLimit).toHaveProperty('configMutations');
    expect(rateLimit).toHaveProperty('userMutations');

    expect(rateLimit.login).toEqual({ max: 5, timeWindow: '1m', keyBy: 'ip' });
  });

  /**
   * `seedContextData` wasn't covered by anything, and the seed had already broken
   * once silently (an `isMain` field left behind after its removal from the
   * schema): a fresh install failed with no test to say so.
   */
  describe('seedContextData', () => {
    beforeEach(async () => {
      await prisma.pricingParameterSet.deleteMany();
      await prisma.brand.deleteMany();
      await prisma.season.deleteMany();
    });

    it('creates brand, season and pricing parameter set', async () => {
      await seedContextData(prisma);

      const brand = await prisma.brand.findUnique({ where: { code: 'ACME' } });
      const season = await prisma.season.findUnique({ where: { code: 'PE00' } });
      expect(brand?.isActive).toBe(true);
      expect(season?.isActive).toBe(true);

      // The parameter set is the precondition for the calculator: without it, the
      // Costi e Prezzi page shows the empty state and the E2E smoke test skips the
      // calculation instead of verifying it.
      const sets = await prisma.pricingParameterSet.findMany();
      expect(sets).toHaveLength(1);
      expect(sets[0]).toMatchObject({
        brandId: brand!.id,
        seasonId: season!.id,
        isDefault: true,
      });
    });

    it('is idempotent', async () => {
      await seedContextData(prisma);
      await seedContextData(prisma);

      expect(await prisma.brand.count()).toBe(1);
      expect(await prisma.season.count()).toBe(1);
      expect(await prisma.pricingParameterSet.count()).toBe(1);
    });

    it('the parameter set produces a consistent forward calculation', async () => {
      await seedContextData(prisma);
      const set = await prisma.pricingParameterSet.findFirstOrThrow();

      // `toCalcParams` also refuses a currency the seed should not write.
      const result = calculateForward(100, toCalcParams(set));

      // Doesn't assert the exact number — that would be a tautological test of the
      // formula. Asserts what makes the seed *usable*: retail exceeds the purchase
      // cost, the wholesale price carries the declared target margin (within the
      // multiplier's 2-decimal rounding, under half a point), and the rounded
      // retail price keeps the margin out of red. A set with inconsistent
      // values would still pass the two tests above and would only break the smoke
      // test, downstream.
      expect(result.retailPrice).toBeGreaterThan(100);
      expect(
        ((result.wholesalePrice - result.landedCost) / result.wholesalePrice) * 100
      ).toBeCloseTo(set.optimalMargin, 0);
      expect(classifyMargin(result.companyMargin * 100, set.optimalMargin)).not.toBe('red');
    });
  });
});
