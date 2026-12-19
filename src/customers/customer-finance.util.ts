import { Prisma } from '@prisma/client';

type Num = Prisma.Decimal | number | string | null | undefined;
const n = (v: Num) => Number(v ?? 0);
const r2 = (v: number) => Number(v.toFixed(2));

export interface FinanceSale {
  salePrice: Num;
  costAtSale?: Num;
  creditAmount?: Num;
  creditRefunded?: boolean | null;
  status: string;
}

/**
 * Resumen de dinero de un cliente. Definiciones (docs/05-contrato-metricas-clientes.md §2):
 *  - totalPurchased: suma de precios de TODAS sus ventas (obsequios aportan 0).
 *  - totalRefunded: crédito que ya se le devolvió como saldo (ventas reembolsadas).
 *  - pendingCredit: crédito que se le debe por ventas pausadas y aún no pasa a saldo.
 *  - netConsumed: lo que realmente consumió = comprado − reembolsado.
 *  - balance: saldo a favor hoy.
 *  - estimatedTransferred: lo que habría transferido = comprado + pagos de más que
 *    quedaron como saldo (saldo − reembolsos). ESTIMADO hasta que exista el libro de
 *    movimientos del saldo (hoy el saldo no se puede gastar, por eso la cuenta cuadra).
 *  - refundRate: parte de lo comprado que se devolvió por problemas (0–1).
 */
export function computeFinance(sales: FinanceSale[], balance: Num) {
  const totalPurchased = sales.reduce((a, s) => a + n(s.salePrice), 0);
  const totalRefunded = sales
    .filter((s) => s.creditRefunded)
    .reduce((a, s) => a + n(s.creditAmount), 0);
  const pendingCredit = sales
    .filter((s) => !s.creditRefunded && s.status !== 'CLOSED')
    .reduce((a, s) => a + n(s.creditAmount), 0);
  const totalCost = sales.reduce((a, s) => a + n(s.costAtSale), 0);
  const bal = n(balance);
  const netConsumed = totalPurchased - totalRefunded;
  const overpaid = Math.max(0, bal - totalRefunded);
  const estimatedTransferred = totalPurchased + overpaid;
  return {
    totalPurchased: r2(totalPurchased),
    totalRefunded: r2(totalRefunded),
    pendingCredit: r2(pendingCredit),
    netConsumed: r2(netConsumed),
    balance: r2(bal),
    estimatedTransferred: r2(estimatedTransferred),
    refundRate:
      totalPurchased > 0
        ? Number((totalRefunded / totalPurchased).toFixed(4))
        : null,
    refundRateWithPending:
      totalPurchased > 0
        ? Number(((totalRefunded + pendingCredit) / totalPurchased).toFixed(4))
        : null,
    totalCost: r2(totalCost),
    margin: r2(netConsumed - totalCost),
  };
}
