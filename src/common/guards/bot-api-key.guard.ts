import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';

const digest = (v: string) => createHash('sha256').update(v).digest();

@Injectable()
export class BotApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const apiKey = request.headers['x-api-key'];
    const expected = process.env.BOT_API_KEY;

    // Comparación en tiempo constante (evita deducir la llave por tiempos de respuesta)
    if (
      !expected ||
      typeof apiKey !== 'string' ||
      !timingSafeEqual(digest(apiKey), digest(expected))
    ) {
      throw new UnauthorizedException('API key inválida');
    }

    return true;
  }
}
