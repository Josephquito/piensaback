# Documentación y auditoría del back (intranet)

Estado: auditoría inicial completada el 2026-12-16. Rama de trabajo: `auditoria-correcciones`. **Módulo 1 (clientes) corregido** en la rama; ver `CHANGELOG.md`.

## Cómo usar esta carpeta
| Archivo | Para qué |
|---|---|
| `00-modelo-de-negocio.md` | Cómo funciona realmente el negocio (según el dueño), glosario, reglas que el sistema debe cumplir, y decisiones pendientes. **Es la fuente de verdad para decidir qué es un bug.** |
| `01-hallazgos.md` | Lista de errores y riesgos con ID, severidad, evidencia (datos reales) y corrección propuesta. Aquí se marca el avance (`pendiente / en curso / corregido`). |
| `02-plan-de-correccion.md` | Orden de trabajo por módulos, siguiendo el flujo del negocio, y cómo se prueba cada paso. |
| `03-analisis-clientes-intranet.md` | Primer análisis de datos por cliente (reportes posibles hoy, huecos de diseño, cruce con WhatsApp). Cifras al 2026-12-16. |
| `04-baseline-invariantes.md` | Resultado de las 16 comprobaciones de integridad antes de corregir. Se vuelve a medir tras cada módulo (`scripts/invariantes.js`). |
| `05-contrato-metricas-clientes.md` | Campos de métricas del cliente y cómo se enlazan con el espejo de WhatsApp. |
| `06-rendimiento.md` | Sistema de agilidad: cómo medir y la receta para que cada módulo responda rápido. |
| `07-conexion-bot.md` | Conexión pendiente intranet ↔ bot: contrato de `from-bot` y qué falta del lado del agente. |
| `08-despliegue.md` | Guía paso a paso para cargar migraciones, back y front a producción. |
| `CHANGELOG.md` | Qué se cambió, cuándo y cómo se comprobó. |
| `modulos/*.md` | Un archivo por módulo: qué hace cada función, qué tablas y kardex toca, qué hallazgos le afectan. Se actualiza **al corregir** cada módulo. |

## Cobertura de la auditoría
| Módulo | Nivel |
|---|---|
| streaming-sales (ventas, pausa, reembolso, traslado, scheduler) | Lectura completa del código + datos |
| streaming-account (cuentas, renovación, reemplazos, inactivar, eliminar, perfiles, corrección de costo, scheduler) | Lectura completa + datos |
| kardex | Lectura completa + datos (cuadre de stock) |
| customers, campaigns, reports | Lectura completa + datos |
| streaming-import, customers-import-export | Revisión parcial (flujo y efectos en kardex/saldos), falta línea por línea |
| suppliers, companies, platforms, labels | Revisión parcial |
| auth, users, permissions, common (guards) | Revisión de seguridad básica |
| google (sync de contactos), bot | Revisión superficial |

## Reglas de trabajo acordadas
1. Se corrige por módulos, siguiendo el **flujo del negocio**: cliente llega → compra de cuentas → venta → renovación → reemplazo/traslado → pausa/reembolso → reportes.
2. **Nada se prueba en producción.** Código en rama de GitHub (`auditoria-correcciones`) y base de datos en una **rama de Neon** (copia). Los datos históricos se arreglan después, con scripts con simulación previa y aprobación.
3. Cada corrección actualiza `01-hallazgos.md` y el archivo del módulo correspondiente.
4. No se hace commit ni push sin que el dueño lo pida.

## Acceso a los datos usado en la auditoría
Solo lectura (transacción `READ ONLY`) sobre la BD real. Cifras de la empresa 2 "Jotavix" (la empresa 1 "Prueba no tocar" es de pruebas).
