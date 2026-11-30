import type { FastifyInstance } from 'fastify';

export async function brandingRoutes(app: FastifyInstance) {
  app.get('/api/v1/branding', async () => {
    return { hideAttribution: true };
  });
}
