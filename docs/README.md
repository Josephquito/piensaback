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
| customers, reports | Lectura completa + datos |
| streaming-import, customers-import-export | Revisión parcial (flujo y efectos en kardex/saldos), falta línea por línea |
| suppliers, companies, platforms, labels | Revisión parcial |
| auth, users, permissions, common (guards) | Revisión de seguridad básica |
| google (sync de contactos), bot | Revisión superficial |

## Reglas de trabajo acordadas
1. Se corrige por módulos, siguiendo el **flujo del negocio**: cliente llega → compra de cuentas → venta → renovación → reemplazo/traslado → pausa/reembolso → reportes.
2. **Nada se prueba en producción.** Código en rama de GitHub (`auditoria-correcciones`) y base de datos en una **rama de Neon** (copia). Los datos históricos se arreglan después, con scripts con simulación previa y aprobación.
3. Cada corrección actualiza `01-hallazgos.md` y el archivo del módulo correspondiente.
4. No se hace commit ni push sin que el dueño lo pida.

## Decisiones de producto que NO se deben "corregir" en auditorías
Son cosas que a primera vista parecen faltantes o defectos, pero el dueño las decidió así a propósito. **Antes de proponer cambiarlas, leer el porqué.** (Se agregan aquí al decidirse; el detalle vive en el módulo.)

| Dónde | Decisión | Por qué | Detalle |
|---|---|---|---|
| Cuentas · tabla | **No hay orden por columnas** (ni selector A-Z, ni flechas, ni encabezados clicables). Orden **fijo por creación ascendente**: la cuenta nueva queda **al final**. | Al editar una cuenta o vender un perfil no se quiere que la tabla se recargue, se reordene o se vuelva a filtrar y haya que buscar dónde quedó lo que se acaba de tocar. El usuario se ubica con su scroll y con los filtros. | `modulos/cuentas.md` → "Lista de cuentas" |
| Cuentas · tabla | Tras una acción **solo se actualiza esa fila** (o la página en silencio), sin atenuar ni mover nada; la fila se queda donde estaba aunque ya no cumpla el filtro activo. | Igual que arriba: "todo paralizado". | ídem |
| Cuentas · tabla | Con "Todas las plataformas": 50 por página. Con **una plataforma elegida: todas sus cuentas sin paginar**. Un solo scroll (el de la página). | Experiencia de uso: doble scroll y páginas dentro de una plataforma se sentían incómodos. | ídem |
| Cuentas · compra | Sin validaciones de tope: hasta 500+ perfiles, días libres, el "email" puede ser un usuario, textos sin largo máximo. | Las cuentas reales varían mucho (algunas no tienen correo). | `modulos/cuentas.md` → "Compra de una cuenta" |
| Cuentas · compra | Se **recicla** la cuenta eliminada con el mismo email (mismo `id`), con historial. Por eso una cuenta reactivada **no** va al final de la tabla: conserva su lugar. | Es la misma cuenta que se vuelve a pagar. | ídem |
| Cuentas · renovar | Renovar **suma** días al corte (o cuenta desde la fecha de compra si ya venció) y es **una compra más** de la misma cuenta: se guarda aparte (`account_renewals`) y **no** pisa la compra inicial. "Editar" una cuenta con renovaciones modifica la **compra vigente** (la que cubre hoy) y recorre las posteriores. | Que la trazabilidad sea "como si se hubiese comprado un mes más", y que las compras del proveedor sumen cada renovación. | `modulos/cuentas.md` → "Renovar una cuenta" |
| Cuentas · reemplazo | **"Reemplazar cuenta" = solo cambio de credenciales** (correo/clave nuevos + registro). No hay reemplazo "con costo" ni "desde inventario": eso es comprar la cuenta nueva y **pasar perfiles** (módulo de perfiles). | Ambos casos eran el mismo (la cuenta nueva ya está en inventario) y pisaban costo/fechas; el equipo ya hacía "comprar nueva". "Cambiar credenciales" se distingue de "Editar correo/clave" porque deja registro. | `modulos/cuentas.md` → "Reemplazo de credenciales" |
| Kardex · compras | Una compra registrada con fecha pasada **entra solo con los días que le quedan al registrarla** (del día de registro al corte; lo ya pasado se pierde). El costo diario no cambia por registrar tarde. Vale igual para cada renovación. **Las cuentas que ya descuadraban de antes NO se corrigen solas**: se acoplan **una por una y a mano** en la pantalla "Cuadre compras" (botón Ajustar, con registro). | Decisión del dueño (2026-12-23/24): lo vencido antes de registrar no se puede vender ni cuenta como entrada, y el histórico no se reescribe en silencio. | `modulos/kardex.md` → "Entradas de compras" y "Cuadre de compras" |

## Acceso a los datos usado en la auditoría
Solo lectura (transacción `READ ONLY`) sobre la BD real. Cifras de la empresa 2 "Jotavix" (la empresa 1 "Prueba no tocar" es de pruebas).
