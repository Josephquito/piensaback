import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * Con PRISMA_LOG_QUERIES=1 se imprime cada consulta SQL con su duración.
 * Sirve para contar cuántos viajes a la base hace una petición (ver docs/06-rendimiento.md).
 */
const LOG_QUERIES = process.env.PRISMA_LOG_QUERIES === '1';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  constructor() {
    super(
      LOG_QUERIES ? { log: [{ emit: 'event', level: 'query' }] } : undefined,
    );
    if (LOG_QUERIES) {
      const logger = new Logger('SQL');
      (this as any).$on('query', (e: { query: string; duration: number }) =>
        logger.log(
          `${e.duration}ms ${e.query.replace(/\s+/g, ' ').slice(0, 140)}`,
        ),
      );
    }
  }

  async onModuleInit() {
    await this.$connect();
  }
}
