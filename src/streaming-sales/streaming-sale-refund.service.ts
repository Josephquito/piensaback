import { BadRequestException, Injectable } from '@nestjs/common';
import { KardexRefType, Prisma, SaleStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { KardexService } from '../kardex/kardex.service';
import { StreamingSalesService, SALE_SELECT } from './streaming-sales.service';
import { daysRemainingFrom } from '../common/utils/date.utils';

@Injectable()
export class StreamingSaleRefundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly kardex: KardexService,
    private readonly sales: StreamingSalesService,
  ) {}

  async refund(id: number, companyId: number) {
    const sale = await this.sales.findAndAssert(id, companyId);

    if (sale.status !== SaleStatus.PAUSED)
      throw new BadRequestException(
        'Solo se pueden reembolsar ventas pausadas.',
      );

    if (!sale.creditAmount || sale.creditAmount.isZero())
      throw new BadRequestException('No hay saldo a reembolsar.');

    if (sale.creditRefunded)
      throw new BadRequestException('Esta venta ya fue reembolsada.');

    const customer = await this.prisma.customer.findFirst({
      where: { id: sale.customerId, companyId },
      select: { id: true, balance: true },
    });
    if (!customer) throw new BadRequestException('Cliente no encontrado.');

    const currentBalance = customer.balance ?? new Prisma.Decimal(0);
    const newBalance = new Prisma.Decimal(currentBalance)
      .add(sale.creditAmount)
      .toFixed(2);

    return this.prisma.$transaction(async (tx) => {
      // ← verificar estado de la cuenta (puede ser null si ya se eliminó físicamente)
      const account = sale.accountId
        ? await tx.streamingAccount.findUnique({
            where: { id: sale.accountId },
            select: { status: true },
          })
        : null;

      const profileStatus =
        account?.status === 'EXPIRED' || account?.status === 'INACTIVE'
          ? 'BLOCKED'
          : 'AVAILABLE';

      // Solo actualizamos el perfil si todavía existe (profileId no es null)
      if (sale.profileId) {
        await tx.accountProfile.update({
          where: { id: sale.profileId },
          data: { status: profileStatus },
        });
      }

      const updatedSale = await tx.streamingSale.update({
        where: { id: sale.id },
        data: {
          status: SaleStatus.CLOSED,
          creditRefunded: true,
          pausedAt: null,
          pausedDaysLeft: null,
        },
        select: SALE_SELECT,
      });

      await tx.customer.update({
        where: { id: sale.customerId },
        data: { balance: new Prisma.Decimal(newBalance) },
      });

      return updatedSale;
    });
  }

  async emptyAll(accountId: number, companyId: number, today: Date) {
    const account = await this.prisma.streamingAccount.findFirst({
      where: { id: accountId, companyId },
      select: { id: true, platformId: true, status: true },
    });
    if (!account) throw new BadRequestException('Cuenta no encontrada.');

    const profileStatus =
      account.status === 'EXPIRED' || account.status === 'INACTIVE'
        ? 'BLOCKED'
        : 'AVAILABLE';

    const activeSales = await this.prisma.streamingSale.findMany({
      where: {
        accountId: account.id,
        companyId,
        status: {
          in: [SaleStatus.ACTIVE, SaleStatus.EXPIRED, SaleStatus.PAUSED],
        },
      },
      select: {
        id: true,
        profileId: true,
        cutoffDate: true,
        dailyCost: true,
        status: true,
        pausedDaysLeft: true,
      },
    });

    if (activeSales.length === 0)
      throw new BadRequestException('No hay perfiles activos para vaciar.');

    await this.prisma.$transaction(async (tx) => {
      for (const sale of activeSales) {
        const daysLeft =
          sale.status === SaleStatus.PAUSED && sale.pausedDaysLeft != null
            ? Number(sale.pausedDaysLeft)
            : daysRemainingFrom(sale.cutoffDate, today);

        if (daysLeft > 0) {
          await this.kardex.registerIn(
            {
              companyId,
              platformId: account.platformId,
              qty: daysLeft,
              unitCost: sale.dailyCost,
              refType: KardexRefType.PROFILE_SALE,
              accountId: account.id,
            },
            tx,
          );
        }

        // Este filtro ya viene de accountId: account.id, así que profileId
        // siempre debería existir aquí (venta viva sobre cuenta viva),
        // pero protegemos igual por consistencia con el tipo Int? del schema
        if (sale.profileId) {
          await tx.accountProfile.update({
            where: { id: sale.profileId },
            data: { status: profileStatus },
          });
        }

        await tx.streamingSale.update({
          where: { id: sale.id },
          data: {
            status: SaleStatus.CLOSED,
            pausedAt: null,
            pausedDaysLeft: null,
            creditAmount: null,
          },
        });
      }
    });

    return { ok: true, emptied: activeSales.length };
  }
}
