//current-user-jwt.type.ts
import { BaseRole } from '@prisma/client';

export type CurrentUserJwt = {
  id: number;
  email: string;
  role: BaseRole; // SUPERADMIN | ADMIN | EMPLOYEE
  permissions: string[]; // permission keys
  /**
   * Resultado de la validación de empresa hecha en la MISMA consulta que la sesión
   * (para el header x-company-id de la petición). Evita una consulta extra en CompanyScopeGuard.
   */
  companyAccess?: { companyId: number; ok: boolean } | null;
};
