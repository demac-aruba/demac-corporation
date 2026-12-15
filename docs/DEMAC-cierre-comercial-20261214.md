# DEMAC · Prueba del cierre comercial

Versión de revisión para Dirección, Finanzas, Oficina y Almacén. Los ejemplos usan datos ficticios y florines. Las pantallas requieren la activación del módulo comercial en un entorno de prueba.

## Accesos en el menú Finance

- **Finance Center** abre el reporte contable. Selecciona las fechas y pulsa **Generar reporte**. Desde las pestañas puedes consultar los gastos, la distribución de cobros, la reposición y los saldos iniciales.
- **Payments** abre **Cobros y anticipos**. Elige **Facturas** o **Cotizaciones** y usa el número completo o selecciona el documento en la lista. Comprueba el cliente y el saldo antes de cobrar. Las cotizaciones requieren aprobación para recibir anticipos. Las facturas vinculadas a una cita conservan el cobro en esa cita.
- **Banking Monitor** abre la conciliación de la cuenta principal. Descarga la plantilla, introduce los saldos y compara el CSV con el ERP. Exporta el resultado antes de salir de la página.

Oficina tiene acceso a **Payments**. Los reportes y la conciliación se reservan para los perfiles financieros autorizados. Si se interrumpe un cobro, pulsa **Recuperar resultado** en la misma pestaña antes de volver a registrar el dinero.

## Antes del primer cierre

En **Gastos y cuentas → Saldos iniciales**, descarga la plantilla CSV. Compara las cuentas por cobrar por cliente y factura. Un saldo negativo identifica un importe a favor del cliente. Repite la revisión de inventario por artículo, ubicación y unidad. Cuenta los metros de los rollos una sola vez. Revisa por separado las transferencias en tránsito, las existencias sin ubicación y los anticipos sin factura. Exporta la comparación antes de salir. Esta operación consulta el saldo actual y conserva intactos los registros.

## Operación diaria

| Caso | Qué registrar | Qué comprobar |
| --- | --- | --- |
| Compra con varios empaques | En la factura de proveedor, usa **Añadir otra presentación del mismo artículo** y elige cuál servirá de base para el catálogo. | Cada línea conserva sus cantidades y su costo. El inventario aumenta al confirmar la recepción. |
| Despacho a una van | Selecciona los rollos por identificador y confirma el envío y la recepción. | Dos rollos de 50 m y uno de 100 m suman 200 m. Las cajas se convierten en piezas. |
| Venta con desperdicio | Desde la oficina, entrega la cantidad facturable del rollo en la factura y registra el desperdicio en Inventario con su motivo. | De 50 m, una entrega de 8 m y un desperdicio de 2 m dejan 40 m. El cliente paga por 8 m. Evita registrar el mismo corte en una orden y en una entrega. |
| Identificación de equipos | Vincula el serial a la recepción o entrega e indica la garantía que figure en el comprobante. | Comprueba el historial del serial. Los traslados entre ubicaciones siguen controlándose por cantidad. |
| Devolución de un cliente | Busca la entrega en Inventario. Solo reintegra al depósito el producto inspeccionado y apto para venta. Copia la referencia del movimiento. | Las piezas aumentan una vez. El material cortado vuelve como metros sueltos. |
| Corrección de factura | En **Invoices**, abre una factura directa o convertida de un estimate. En **Nueva nota de crédito**, indica el importe por línea, el comprobante y el motivo. Si hubo una devolución, vincula su movimiento. | Conserva la factura original. Usa una nota por referencia de devolución en cada línea. Si la factura procede de una cita, revisa el saldo desde la cita. |
| Reembolso | Registra el importe efectivamente devuelto, su método y la referencia del comprobante. | El importe reduce el crédito del cliente. El ERP registra la evidencia y no envía dinero. |

## Cierre semanal

1. En **Conciliación bancaria**, elige el período del extracto de la cuenta principal. Introduce ambos saldos de apertura, el saldo bancario final y la referencia del cierre contable. Usa el archivo CSV en AWG. Confirma las coincidencias, revisa las diferencias y exporta el resultado antes de cerrar la pestaña. El archivo y las decisiones de cruce se procesan en esa pestaña.
2. En **Reposición**, revisa la apertura, los despachos, las devoluciones y los apartados registrados. Los insumos generales se provisionan al salir del depósito. Los rollos identificados se valoran al consumirlos. Para las piezas sueltas se usa la última recepción documentada. La presentación base del catálogo puede tener otro costo.
3. En **Distribución de cobros**, selecciona las mismas fechas. El botón **Semana anterior con domingo** permite incluir el domingo. Genera el reporte. Cash muestra cobros menos reembolsos. Accrued muestra facturación menos notas de crédito. Un anticipo recibido antes se asigna al facturar sin volver a sumarlo al efectivo de la semana.
4. En **Comprobar efectivo disponible**, introduce el saldo libre tras descontar compromisos y dinero a favor de clientes. Indica cuánto se transfirió ya para impuestos, marketing y ganancia. La reposición pendiente se consulta al mismo corte. Si aparece un faltante, confirma con Dirección cómo cubrirlo antes de mover fondos. Regenera el reporte cuando cambie algún movimiento.
5. En **Reporte contable**, revisa los importes pendientes de clasificación o costo. Exporta resultados, resumen y detalle CSV. Puedes guardar el estado operativo en PDF con **Imprimir / PDF**. La utilidad solo incluye gastos e impuestos registrados. Una compra de inventario y su posterior costo de venta no se descuentan dos veces.

## Ejemplo de control

Dos equipos suman Afl 2.000. Con Afl 200 de descuento se facturan y cobran Afl 1.800. Se devuelve un equipo, se vincula la devolución a una nota de crédito por Afl 900 y se registra el reembolso de Afl 900. El cierre debe mostrar lo siguiente.

| Concepto | Afl |
| --- | ---: |
| Venta neta | 900 |
| Efectivo neto | 900 |
| Costo de los dos equipos entregados | 1.200 |
| Costo recuperado por la devolución | 600 |
| Costo de venta neto | 600 |
| Utilidad bruta | 300 |
| Reserva de impuestos según la configuración del ejemplo | 63 |

La reserva de impuestos es parte de la distribución de los Afl 900. El cierre bancario y los libros deben verificarse con la contadora antes de activar el módulo con información real.
