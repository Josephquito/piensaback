/**
 * Normalización de teléfonos (módulo clientes, hallazgo C-06).
 *
 * Formato canónico: `+<código país><número>` sin espacios ni símbolos.
 *  - `0991234567`, `991234567`, `593991234567`, `+593 99 123 4567` → `+593991234567`
 *  - Números de otros países con `+` se conservan (`+1 555…` → `+1555…`).
 *  - Si el contacto parece un correo se deja tal cual (en minúsculas).
 *  - Si no se puede deducir el país, se devuelven solo los dígitos (no se adivina).
 */
export function normalizeContact(raw: string | null | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) return '';
  if (value.includes('@')) return value.toLowerCase().replace(/\s+/g, '');

  // Texto mezclado ("0991234567 Juan", "dos números", etc.): no se toca para no perder datos
  if (/[A-Za-z\u00C0-\u024F]/.test(value) || /[\/,;]/.test(value)) return value;

  const hadPlus = value.startsWith('+') || value.startsWith('00');
  let digits = value.replace(/\D+/g, '');
  if (value.startsWith('00')) digits = digits.slice(2);
  if (!digits) return value.replace(/\s+/g, '');

  if (hadPlus) return `+${digits}`;
  if (digits.startsWith('593') && digits.length === 12) return `+${digits}`;
  if (digits.startsWith('09') && digits.length === 10)
    return `+593${digits.slice(1)}`;
  if (digits.startsWith('9') && digits.length === 9) return `+593${digits}`;
  return digits;
}

/** Clave de comparación: últimos 9 dígitos (iguala `09…`, `593…` y `+593…`). */
export function phoneKey(raw: string | null | undefined): string {
  const digits = (raw ?? '').replace(/\D+/g, '');
  return digits.length >= 9 ? digits.slice(-9) : digits;
}
