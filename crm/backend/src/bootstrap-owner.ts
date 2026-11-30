import { checkSetupStatus, setup } from './modules/auth/auth-service.js';
import { prisma } from './shared/database/prisma-client.js';

try {
  if ((await checkSetupStatus()).needsSetup) {
    const org = process.env.CRM_INITIAL_ORG?.trim();
    const name = process.env.CRM_INITIAL_OWNER_NAME?.trim();
    const email = process.env.CRM_INITIAL_OWNER_EMAIL?.trim();
    const password = process.env.CRM_INITIAL_OWNER_PASSWORD;
    if (!org || !name || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
        !password || password.length < 16 || Buffer.byteLength(password) > 72) {
      throw new Error('First deploy requires CRM_INITIAL_ORG, CRM_INITIAL_OWNER_NAME, CRM_INITIAL_OWNER_EMAIL and CRM_INITIAL_OWNER_PASSWORD (at least 16 characters and at most 72 bytes)');
    }
    await setup(org, name, email, password);
    console.log('Initial CRM owner created');
  }
} finally {
  await prisma.$disconnect();
}
