import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../../prisma/prisma.service';
import { UserStatus } from '@prisma/client';

type FilaSesion = {
  id: number;
  email: string;
  status: string;
  role: 'SUPERADMIN' | 'ADMIN' | 'EMPLOYEE';
  permissions: string[] | null;
  company_ok: boolean | null;
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(private prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: process.env.JWT_SECRET as string,
      ignoreExpiration: false,
      passReqToCallback: true,
    });
  }

  /**
   * Revalida en la base de datos en cada petición (rol + permisos actuales: si se revoca un
   * permiso o se bloquea a alguien, rige de inmediato). Todo en UNA consulta:
   * usuario + permisos + (si viene x-company-id) si ese usuario puede acceder a esa empresa.
   * Antes eran 3 consultas, ejecutadas dos veces por petición, y luego otra para la empresa.
   */
  async validate(req: { headers: Record<string, any> }, payload: any) {
    if (!payload?.sub) {
      throw new UnauthorizedException('Token inválido');
    }

    const header = req.headers?.['x-company-id'];
    const companyId =
      typeof header === 'string' && /^[0-9]{1,9}$/.test(header)
        ? parseInt(header, 10)
        : null;

    const rows = await this.prisma.$queryRaw<FilaSesion[]>`
      SELECT u.id, u.email, u.status::text AS status, u.base_role::text AS role,
        COALESCE(
          (SELECT array_agg(p.key) FROM user_permissions up
             JOIN permissions p ON p.id = up.permission_id
            WHERE up.user_id = u.id), '{}') AS permissions,
        CASE
          WHEN ${companyId}::int IS NULL THEN NULL
          WHEN u.base_role::text = 'ADMIN' THEN EXISTS (
            SELECT 1 FROM companies c
             WHERE c.id = ${companyId}::int AND c.owner_user_id = u.id AND c.status::text = 'ACTIVE')
          WHEN u.base_role::text = 'EMPLOYEE' THEN EXISTS (
            SELECT 1 FROM companies c
             WHERE c.id = ${companyId}::int AND c.status::text = 'ACTIVE'
               AND EXISTS (SELECT 1 FROM company_users cu
                            WHERE cu.company_id = c.id AND cu.user_id = u.id
                              AND cu.status::text = 'ACTIVE'))
          ELSE FALSE
        END AS company_ok
      FROM users u
      WHERE u.id = ${Number(payload.sub)}::int`;

    const user = rows[0];
    if (!user) throw new UnauthorizedException('Usuario no existe');

    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Usuario inactivo o bloqueado');
    }

    return {
      id: user.id,
      email: user.email,
      role: user.role, // SUPERADMIN | ADMIN | EMPLOYEE
      permissions: user.permissions ?? [], // string[]
      companyAccess:
        companyId === null ? null : { companyId, ok: user.company_ok === true },
    };
  }
}
