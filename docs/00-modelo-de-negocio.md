# Modelo de negocio (cómo debe comportarse el sistema)

Fuente: lo que explicó el dueño (2026-12-16) contrastado con el código y los datos reales.
Marcas: **[DECIDIDO]** confirmado por el dueño · **[PENDIENTE]** requiere decisión · **[INTERPRETADO]** lo entendí así y falta confirmar.

## 1. Cómo opera el negocio
Reventa de **perfiles** de cuentas de streaming. Se compra una **cuenta** a un **proveedor** (N perfiles, D días, costo C) y cada **perfil** se vende por separado a un **cliente** por X días a un precio. La unidad de medida es el **perfil-día** (1 perfil durante 1 día).

Glosario
- **Cuenta / lote** (`StreamingAccount`): lo que compramos. Costo por perfil-día `c = C / (N × D)`.
- **Perfil** (`AccountProfile`): `AVAILABLE`, `SOLD`, `BLOCKED` (cuenta vencida o inactiva).
- **Venta** (`StreamingSale`): **un solo perfil** a un cliente (un ítem por factura). Cada renovación o recompra es otra venta.
- **Cuenta caída**: la cuenta dejó de funcionar (la plataforma o el proveedor la perdió). Se pausan las ventas afectadas.
- **Kardex**: control de inventario y costo por plataforma.
- **Saldo del cliente** / **saldo del proveedor**.

## 2. Reglas confirmadas por el dueño

### 2.1 Ventas
1. **[DECIDIDO] Un cliente puede comprar la misma plataforma varias veces** (2, 3 o más perfiles, incluso de una misma cuenta), sin restricción; podría comprar todo el inventario. **Cada venta es independiente y de un solo perfil** (no se pueden meter 2 perfiles en una venta), para controlar el vencimiento de cada uno.
2. **[DECIDIDO] Precio 0 = obsequio.** A veces se regala una cuenta a clientes o amigos: el perfil queda ocupado pero sin precio. Es una **pérdida/gasto asumido por el negocio** (el perfil-día sí cuesta). Debe distinguirse de una venta normal en los reportes.
   - Aclarado después: además de los obsequios (precio 0), **también hay cuentas con costo 0** (regla 15), de modo que el costo 0 existe en dos situaciones distintas y legítimas.
3. **[DECIDIDO] Renovación = solo con la venta aún `ACTIVE`.** Al renovar, **los días se suman** (si le queda 1 día y renueva 30, tiene 31) y son dos ventas separadas en dinero y registro.
4. **[DECIDIDO] Si la venta ya venció** (por ejemplo ayer) y el cliente paga hoy, es una **venta nueva**. Muchas veces es otro perfil de otra cuenta; en Netflix, por políticas de la plataforma, a veces toca darle un perfil distinto aunque renueve. La función "renovar" existe para cuando se puede conservar el mismo perfil.
5. **[DECIDIDO] Para métricas:** si el cliente vuelve a comprar la **misma plataforma poco tiempo después de que venció**, cuenta como **renovación** (aunque en el sistema sea una venta nueva). **[PENDIENTE]** definir cuántos días es "poco tiempo" (ver §5).

### 2.2 Cuentas caídas, pausas y reemplazos
6. **[DECIDIDO] La pausa solo se usa cuando una cuenta cae.** Se pausan los perfiles para **no perder el registro de cuántos días le faltan al cliente** y garantizarle su tiempo completo.
7. **[DECIDIDO] La pausa puede durar lo que haga falta** (semanas si no hay stock), siempre que el cliente esté de acuerdo en esperar. No existe un tope.
8. **[DECIDIDO] Reemplazo de un cliente** (su perfil falló): en teoría se hace con **traslado**; a veces se **vacía el perfil y se crea una venta nueva** porque el traslado es incómodo. Deben dar el mismo resultado contable y de kardex. Hoy a veces el cliente queda en dos cuentas (la caída pausada y la nueva).
9. **[DECIDIDO] Reemplazo de una cuenta caída: pueden darse cuatro situaciones.**
   | Caso | Qué pasa realmente | Efecto contable esperado |
   |---|---|---|
   | R1 Garantía / reposición gratis | El proveedor cambia credenciales sin costo; a veces con los mismos días que quedaban, a veces con más (quedaban 28 y dan 30) | Sin costo nuevo. Si dan más días, esos días extra son ganancia de capacidad (sin costo) |
   | R2 Reembolso | El proveedor o la plataforma devuelve dinero porque no hubo garantía | Se recupera valor (proporcional a lo reembolsado); la pérdida es la diferencia |
   | R3 Sin garantía ni reembolso | Se perdió la cuenta | **Pérdida** de los perfil-días no entregados |
   | R4 Compra de reposición | Para seguir sirviendo a los clientes de la cuenta caída hay que **comprar una cuenta nueva** (casi siempre tras R3, a veces tras R2) | Costo nuevo: los clientes pasan a la cuenta nueva y su tiempo restante se sirve con ella. Es un costo adicional causado por la caída |
10. **[DECIDIDO] En la práctica casi nunca se usan las funciones oficiales de reemplazo** (por el trámite). Se **elimina la cuenta caída y se registra la nueva como compra nueva**. Se pierde la trazabilidad (cuántas veces se reemplazó una cuenta, por qué). **No es prioridad**, pero cualquier camino que se use debe dar **el mismo resultado contable y de kardex**, y la **bitácora** debe permitir entender lo ocurrido aunque no se usara el método oficial.

### 2.3 Saldos
11. **[DECIDIDO] Saldo del cliente** = crédito a favor. Nace de (a) reembolso de una venta pausada que no se pudo reemplazar, por los días faltantes, o (b) pago de más (transfirió $10, compró $5, quedan $5). **Debe poder usarse** en compras futuras (hoy no).
12. **[DECIDIDO] Saldo del proveedor:** se abona (ej. $100) y se va consumiendo, o se acumula consumo para pagar después. **No se controla** si la cuenta se compró con saldo, contado o crédito. **Baja prioridad.**

### 2.4 Trazabilidad
13. **[DECIDIDO] Todo debe dejar rastro: qué pasó, qué se hizo, quién y a qué hora** (bitácora/auditoría general). Aunque no se usen los métodos oficiales, la bitácora debe permitir deducir (por ejemplo: "se eliminó la cuenta X y se creó la Y" = reemplazo; "se pasó al cliente a otra cuenta" = traslado).
14. **[DECIDIDO] Toda venta cerrada debe tener su motivo** (renovada, vaciada, reembolsada, cuenta eliminada, etc.) y su registro de auditoría.

### 2.5 Cuentas gratis y autopay
15. **[DECIDIDO] Hay cuentas con costo 0, y es normal.** Dos casos:
    - **Autopay:** se compra una vez (ej. $1, dura 30 días) y la suscripción sigue activa de forma indefinida; los meses siguientes son gratis. No se conoce la fecha de corte real, así que **se pone un corte mes a mes** y se revisa si la suscripción sigue viva.
    - **Costo $0 real:** ofertas u otros métodos. Puede tener fecha de corte o ser autopay.
    Para no complicar, **ambas se tratan igual: con fecha de corte; si al llegar el corte sigue viva, se renueva con costo 0** y así cuadra y se puede seguir usándola. *(Hoy: 149 cuentas con costo 0, 77 activas.)*
16. **[DECIDIDO] Regla de sencillez.** El sistema debe ser muy sencillo. Reportar una caída o un reemplazo, **cualquiera sea el método que use el operador, no debe pedir muchas decisiones ni opciones**. La pérdida y el costo se calculan solos y de forma general. **No importa qué haga ni cómo lo haga: el kardex, las pérdidas y los costos deben quedar exactos.**
17. **[DECIDIDO] Trazabilidad con distinto nivel.** De las **cuentas** no hace falta saber si fueron reemplazadas, cuántas veces ni de qué forma. De los **perfiles/clientes sí**: cuántas veces se le reemplazó a un cliente y qué le pasó, para **medir la calidad del servicio** que recibe. Quien usa la intranet no debe ver tantas opciones que no sepa qué hace cada una.
18. **[DECIDIDO] Recompra = renovación si pasan hasta 15 días** desde que venció (para métricas). *(D-2 resuelta.)*

### 2.5b Estados del cliente
- **Activo:** tiene al menos una venta con días a su favor, incluidas las pausadas por cuenta caída.
- **En reposición** (sub-estado de activo): sus perfiles están pausados esperando que se le reactive el servicio; se le garantiza el tiempo completo. Aunque la pausa dure semanas sigue siendo activo.
- **Vencido** (solo ventas vencidas que no renovó) e **inactivo** (todo cerrado) son distintos.
- **Prospecto:** nunca compró.

### 2.6 Forma de trabajo
19. **[DECIDIDO]** Por módulos, en el orden del flujo del negocio, en una rama de código (`auditoria-correcciones`) y una rama de BD de Neon. Nada se prueba en producción.

## 3. Invariantes que el sistema debe cumplir siempre
Cada una se puede comprobar con una consulta y se usará como prueba de integridad.
- **I-1 Un perfil, una venta viva.** Un perfil `SOLD` tiene exactamente una venta viva (`ACTIVE`/`PAUSED`/`EXPIRED`); uno `AVAILABLE` no tiene ninguna. *(Hoy: 110 perfiles `AVAILABLE` con venta viva y 310 perfiles con 2+ ventas vivas.)*
- **I-2 Un cliente puede tener muchas ventas de la misma plataforma.** *(Regla eliminada: antes se pensaba que era un error. Ver V-03 para la parte que sí es sospechosa.)* Lo que no debe ocurrir: **una venta pausada por cuenta caída y, a la vez, su reemplazo activo** sin que la pausada se haya cerrado o trasladado.
- **I-3 Una sola forma de calcular la fecha de vencimiento al reanudar o renovar.** *(Explicado con ejemplo en §4 de este documento.)*
- **I-4 El stock del kardex es calculable desde las cuentas:** perfiles `AVAILABLE` × días restantes de cuentas `ACTIVE`. *(Hoy está muy inflado, K-01.)*
- **I-5 Costo y precio.** El **costo** de una venta es 0 **solo si la cuenta que la sirvió costó 0** (autopay / oferta). Si la cuenta tuvo costo, la venta nunca queda en 0. El **precio** sí puede ser 0 (obsequio) y queda marcado. *(Hoy: de 1.145 ventas con costo 0, 625 son legítimas y 520 son error por K-01/K-03; 61 ventas con precio 0 son obsequios.)*
- **I-6 Todo saldo tiene origen y destino:** cada reembolso o abono deja un movimiento enlazado a su venta; el saldo es la suma de sus movimientos.
- **I-7 Bitácora completa:** toda operación que cambie una cuenta, venta, saldo o kardex deja un registro con **qué, quién, cuándo y antes/después**.
- **I-8 Motivo de cierre:** toda venta `CLOSED` tiene motivo.
- **I-9 Pausa = días adeudados:** una venta `PAUSED` guarda los días que se le deben al cliente, y esos días son un **pasivo con el cliente** hasta que se le asigne otra cuenta, se le reembolse a saldo o el cliente renuncie.

## 4. Explicación de I-3 (la regla de fechas)
Cuando una venta pausada se reanuda, o cuando se renueva, hay que calcular **cuándo vence ahora**. Hoy el sistema lo calcula **de tres maneras distintas según el botón que se use**:
1. Reanudar la venta sola, o reactivar la cuenta: `vence = hoy + días que le faltaban` (el cliente recupera su tiempo completo).
2. Renovar la **cuenta** vencida (que reanuda las ventas pausadas): conserva la **fecha original** de la venta, aunque ya haya pasado parte; el cliente pierde los días pausados.
3. Renovar la venta: usa la fecha que se escriba a mano.

Ejemplo: a un cliente le faltaban 20 días cuando la cuenta cayó (pausa). Se repone 10 días después. Con (1) vence en 20 días desde la reposición (correcto: se le garantiza el tiempo completo, tal como describes en la regla 6). Con (2) ya perdió 10 de esos 20 días. **La regla correcta según tu negocio es la (1)**; la invariante pide que todas las rutas den ese resultado. Para la renovación anticipada (regla 3) la fecha correcta es `vence = vencimiento actual + días nuevos`.

## 5. Propuesta de modelo contable (reemplaza a la propuesta anterior)

### 5.1 Qué cambió respecto a la propuesta anterior
La primera propuesta no consideraba que (a) las cuentas caídas se reponen comprando otra, (b) puede haber reembolso del proveedor, (c) hay obsequios y (d) el cliente puede estar semanas en pausa esperando. Con eso el modelo debe responder: **¿cuánto me costó realmente dar el servicio a cada cliente y cuánto perdí por caídas?**

### 5.2 Principio: cada perfil-día termina en un destino
Cada cuenta es un **lote** con costo fijo por perfil-día `c`. Cada perfil-día de ese lote termina en **uno solo** de estos destinos:
| Destino | Significado | Resultado |
|---|---|---|
| Vendido y entregado | Un cliente lo usó (pagó o no) | **Costo de ventas** (si precio 0: **obsequio**) |
| Vencido sin vender | Pasó el día y estaba libre | **Pérdida por inventario no vendido** |
| Perdido por caída | La cuenta cayó antes de entregarlo | **Pérdida por caída** (menos lo recuperado por R1/R2) |
| Recuperado | Reembolso del proveedor o reposición | Reduce la pérdida |

### 5.3 Cómo se calcula cada cosa
- **Inventario** = perfiles `AVAILABLE` × días restantes de cuentas activas × `c`. Se **calcula** desde las cuentas; no es un número guardado que se descuadra.
- **Costo de una venta** = suma del costo de los perfil-días **realmente entregados** a ese cliente. Si el cliente fue trasladado, una parte se costea con el lote original y otra con el lote nuevo. Se registra como **tramos de servicio** (`venta, cuenta, desde, hasta, costo diario`).
- **Pausa:** no devenga costo; son **días adeudados** al cliente (pasivo).
- **Reposición (R1):** el tramo del cliente continúa en la misma cuenta (credenciales nuevas); si dan más días, no hay costo adicional.
- **Compra de reposición (R4):** el tramo restante del cliente se costea con la cuenta nueva. Los perfil-días **ya pagados y no entregados** de la cuenta caída se registran como **pérdida por caída**, de modo que el costo extra **se ve explícito** y no escondido dentro de la venta.
- **Reembolso del proveedor (R2):** se registra como **recuperación** y reduce la pérdida por caída.
- **Reembolso al cliente:** reduce el ingreso de esa venta y crea **saldo del cliente** (pasivo) que se consume al comprar.
- **Obsequio:** costo normal, ingreso 0, marcado como obsequio.

### 5.4 Ejemplo
Cuenta de $6, 5 perfiles, 30 días: `c = 6 / (5×30) = $0,04` por perfil-día.
- Un cliente compra 30 días a $3 → costo previsto $1,20.
- Al día 10 la cuenta cae sin garantía ni reembolso (R3). Ya entregó 10 días ($0,40 de costo). Se pausan sus 20 días restantes.
- **Pérdida por caída:** 20 días × $0,04 × 5 perfiles = **$4,00** (perfil-días pagados que no se pudieron usar; incluye los $0,80 del cliente afectado y los de perfiles sin vender).
- Se compra otra cuenta de $6 (R4). El cliente se pasa a la nueva: sus 20 días restantes se costean con la cuenta nueva (20 × $0,04 = $0,80).
- Costo total de esa venta: $0,40 + $0,80 = $1,20 (igual al previsto). El sobrecosto real de la caída **no está en la venta**: aparece como $4,00 de pérdida por caída, y el reporte lo muestra por causa (plataforma, proveedor).
Con el método anterior (promedio ponderado por plataforma) esa pérdida quedaba escondida en el inventario y nunca se reconocía.

### 5.5 Cuentas con costo 0 (autopay y ofertas)
No necesitan tratamiento especial: son lotes con `c = 0`. Su pérdida por caída o por días sin vender vale $0, y las ventas que sirven quedan con costo 0. El botón de renovar de una cuenta gratis viene **con costo $0 por defecto** y un solo clic ("sigue viva") la extiende un mes más. Ese momento (el corte mensual) es justamente cuando se detecta si la suscripción cayó.

## 6. Principio rector: **el sistema deduce, el operador no explica**
Para cumplir la regla 16, la contabilidad **no depende del método que use la persona**. Se calcula siempre **a partir del estado** (qué cuentas existen, qué perfiles están vendidos y en qué cuenta, qué días se entregaron), y los eventos se registran **automáticamente** (bitácora), sin que el operador los escriba.

### 6.1 Qué ve el operador (propuesta de acciones, muy pocas)
| Sobre | Acción | Qué hace sin preguntar nada más |
|---|---|---|
| Cuenta | **Comprar cuenta** | Crea el lote y sus perfiles. Costo 0 permitido |
| Cuenta | **Renovar** | Extiende la cuenta (costo anterior por defecto, o $0 si es gratis) |
| Cuenta | **Dar de baja** (cayó / ya no sirve) | Calcula **sola** la pérdida (perfil-días restantes × costo del lote), pausa las ventas afectadas (guarda los días que se les deben) y deja la bitácora. **Único dato opcional: "reembolso recibido $"** |
| Perfil vendido | **Pasar a otra cuenta** | Traslada con los mismos días y precio. Por defecto el sistema propone la cuenta destino (misma plataforma, perfil libre) |
| Perfil vendido | **Vender / Renovar** | Como hoy (renovar solo si está activa; suma días) |
| Perfil vendido | **Cerrar** | Una lista corta de motivos: Terminó / Cliente se fue / Reembolso a saldo / Otro |
Se **eliminan o esconden** como operaciones separadas (hoy confunden): reemplazar credenciales, reemplazo pagado, reemplazo desde inventario, inactivar vs eliminar vs vaciar todo, "corrección de costo" como paso aparte. Su efecto contable lo cubren las acciones de arriba.

### 6.2 Por qué da el mismo resultado sin importar el camino
- **Cuenta caída y se compra otra:** da igual si el operador usa "Dar de baja" y luego "Comprar cuenta", o solo elimina y compra: la pérdida se calcula de los perfil-días no entregados de la cuenta que dejó de existir, y la compra nueva es un lote más. La pérdida queda igual.
- **Cliente a otra cuenta:** con "Pasar a otra cuenta" o con "Cerrar + vender de nuevo", los días entregados se costean con la cuenta que los sirvió y el resto con la nueva. Si el operador vuelve a vender, el sistema detecta una **posible repetición** (mismo cliente, misma plataforma, pocos días después de una venta pausada o cerrada con días pendientes, o con precio 0) y la deja en una **bandeja de revisión** con un clic de confirmación ("sí, fue un reemplazo"). Así no se pregunta durante la operación, se confirma después.
- **Kardex:** el inventario y las pérdidas se **calculan** desde las cuentas y los tramos de servicio; no dependen de que cada operación haya llamado a la función correcta (esa dependencia es la causa de los descuadres actuales).

### 6.3 Calidad del servicio al cliente (la trazabilidad que sí importa)
La bitácora guarda por venta los eventos: **caída de cuenta, pausa, traslado, reposición, reembolso, cierre**. Con eso se calcula por cliente y por perfil: cuántas veces se le reemplazó, cuántos días estuvo en pausa y cuánto tardó en solucionarse, y una **tasa de incidencias** (eventos por cada 30 días de servicio). La trazabilidad de la **cuenta** (cuántas veces fue reemplazada y cómo) no se exige.

### 6.4 Ejemplo de reporte (qué verá el dueño)
Por plataforma y mes: ingresos · costo de ventas · obsequios · **pérdida por días sin vender** · **pérdida por caídas** (con lo recuperado por reembolso) · utilidad real. Por cliente: compras, gasto, renovaciones, incidencias.

## 7. Decisiones
| # | Decisión | Estado |
|---|---|---|
| D-1 | Modelo contable derivado del estado (lotes + tramos de servicio + pérdidas por causa), sin que el operador explique nada | **DECIDIDO en principio** (reglas 16 y 17). El detalle técnico se define al implementar el módulo de kardex |
| D-2 | Recompra cuenta como renovación si pasan ≤ 15 días de vencida | **DECIDIDO** |
| D-3 | Al trasladar o reponer, el costo restante pasa al de la cuenta nueva (por tramos), calculado automáticamente | **DECIDIDO** (implícito en la regla 16) |
| D-4 | "Costo de venta 0": existen **obsequios** (precio 0) **y** cuentas de **costo 0** (autopay/oferta) | **DECIDIDO** |
| D-5 | Ventas pausadas por cuenta caída | **DECIDIDO:** el cliente **sigue siendo activo** (aún le quedan días a favor), pero con la marca **"en reposición"** = pendiente de que se le reactive el servicio. **Nunca** se le llama inactivo |
| D-6 | Simplificar el flujo de cuenta caída/reemplazo a una acción sin preguntas (§6) | **DECIDIDO** (regla 16) |
| D-7 | Lista de acciones del operador de §6.1 (nombres y cuáles se eliminan) | **DIFERIDA:** se va viendo según avance el sistema |

Reglas 1 a 19 de §2: **decididas**.
