import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { SaleStatus, StreamingAccountStatus } from '@prisma/client';

@Injectable()
export class StreamingAccountSchedulerService {
  private readonly logger = new Logger(StreamingAccountSchedulerService.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron('0 5 * * *') // 05:00 UTC = 00:00 Ecuador (UTC-5)
  async runDailyTasks() {
    await this.markExpiredAccounts();
    await this.pauseSalesOfExpiredAccounts();
    await this.blockAvailableProfilesOfExpiredAccounts();
  }

  // 1) Cuentas ACTIVE cuya cutoffDate ya pasó → EXPIRED
  private async markExpiredAccounts() {
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);

    const result = await this.prisma.streamingAccount.updateMany({
      where: {
        status: StreamingAccountStatus.ACTIVE,
        cutoffDate: { lt: startOfToday },
      },
      data: { status: StreamingAccountStatus.EXPIRED },
    });

    if (result.count > 0) {
      this.logger.log(`${result.count} cuentas marcadas como EXPIRED`);
    }
  }

  // 2) Ventas ACTIVE en cuentas EXPIRED/INACTIVE → PAUSED
  private async pauseSalesOfExpiredAccounts() {
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);

    const activeSales = await this.prisma.streamingSale.findMany({
      where: {
        status: SaleStatus.ACTIVE,
        account: {
          status: {
            in: [
              StreamingAccountStatus.EXPIRED,
              StreamingAccountStatus.INACTIVE,
            ],
          },
        },
      },
      select: {
        id: true,
        cutoffDate: true,
        salePrice: true,
        daysAssigned: true,
      },
    });

    // Una venta con días por delante se pausa (se le deben esos días). Si ya no le quedan (su corte es hoy
    // o ya pasó, p. ej. vence el mismo día que la cuenta) NO se pausa: se vence, porque no se le debe nada.
    const expiredIds: number[] = [];
    let paused = 0;
    for (const sale of activeSales) {
      const cutoff = new Date(sale.cutoffDate);
      cutoff.setUTCHours(0, 0, 0, 0);
      const pausedDaysLeft = Math.ceil(
        (cutoff.getTime() - startOfToday.getTime()) / (1000 * 60 * 60 * 24),
      );

      if (pausedDaysLeft <= 0) {
        expiredIds.push(sale.id);
        continue;
      }

      const salePrice = sale.salePrice.toNumber();
      const daysAssigned = sale.daysAssigned ?? 1;
      const creditAmount = (
        (salePrice / daysAssigned) *
        pausedDaysLeft
      ).toFixed(4);

      await this.prisma.streamingSale.update({
        where: { id: sale.id },
        data: {
          status: SaleStatus.PAUSED,
          pausedAt: new Date(),
          pausedDaysLeft,
          creditAmount,
        },
      });
      paused++;
    }

    if (expiredIds.length > 0) {
      await this.prisma.streamingSale.updateMany({
        where: { id: { in: expiredIds } },
        data: { status: SaleStatus.EXPIRED },
      });
      this.logger.log(
        `${expiredIds.length} ventas vencidas junto con su cuenta (sin días pendientes)`,
      );
    }

    if (paused > 0) {
      this.logger.log(`${paused} ventas pausadas por cuenta expirada/inactiva`);
    }
  }

  // 3) Perfiles AVAILABLE en cuentas EXPIRED/INACTIVE → BLOCKED
  private async blockAvailableProfilesOfExpiredAccounts() {
    const result = await this.prisma.accountProfile.updateMany({
      where: {
        status: 'AVAILABLE',
        account: {
          status: {
            in: [
              StreamingAccountStatus.EXPIRED,
              StreamingAccountStatus.INACTIVE,
            ],
          },
        },
      },
      data: { status: 'BLOCKED' },
    });

    if (result.count > 0) {
      this.logger.log(`${result.count} perfiles bloqueados`);
    }
  }
}
