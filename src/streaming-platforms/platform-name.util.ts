// src/streaming-platforms/platform-name.util.ts

/**
 * Normaliza el nombre de una plataforma: sin espacios sobrantes y en "Formato Título".
 * Reconoce letras con tilde y la ñ (la versión anterior usaba `\b\w` y convertía
 * "Música" en "MúSica" y "Pañales" en "PañAles").
 * Mayúscula después de: inicio, espacio, guion, "/", "+" o "(".
 */
export function normalizePlatformName(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(
      /(^|[\s\-/+(])(\p{L})/gu,
      (_m, sep: string, ch: string) => sep + ch.toUpperCase(),
    );
}
