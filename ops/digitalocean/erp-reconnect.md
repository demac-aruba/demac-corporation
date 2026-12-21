# Reconexión de WhatsApp desde DEMAC ERP

## Operador

1. En **Communication Center**, abre **Conexión de WhatsApp**. También está en **Settings → Monitor de mensajería**.
2. Si el ERP indica que se perdió la vinculación y tienes permiso, pulsa **Reconectar WhatsApp → Generar código QR**. Con el teléfono principal de DEMAC abre **WhatsApp Business → Dispositivos vinculados → Vincular un dispositivo** y escanea el código que ves en el ERP.
3. Espera a que el ERP confirme la conexión y muestre la hora de reanudación de Aruba. El escaneo inicia la verificación. El horario mostrado al confirmarla es el corte para los envíos. Si caduca el intento, solicita otro desde el ERP. Si otro operador inició la reconexión, ese operador debe completar el escaneo.
4. Si el estado es desconocido, el administrador debe comprobar la comunicación del conector con Firebase. Si se escaneó otro número, la cuenta corporativa sigue sin verificar. Revisa los dispositivos vinculados en ese teléfono antes de repetir el intento con el teléfono de DEMAC.

Ejemplo: si el servicio cayó a las 08:00 y el ERP confirma la conexión a las 09:00, una confirmación originada a las 08:45 queda excluida, aunque aparezca en la cola a las 09:02. Una confirmación nueva creada a las 09:02 ya puede salir. Un envío que pudo llegar al destinatario antes de una caída queda registrado para revisión. Nunca uses **Retry pending messages** para completar una reconexión.

## Preparación del administrador para la primera activación

- Usar un despliegue aprobado de la misma revisión para el ERP, las funciones y el conector. Conservar el marcador `[merge-only]` en el mensaje del commit de integración en main. Así los workflows heredados de mensajería y tareas omiten sus migraciones y activaciones automáticas. La publicación acotada de las funciones y la habilitación del host se realizan por separado.
- Verificar que el proveedor configurado para este canal sea wacli. El número corporativo aprobado en el traspaso anterior es **2975642625**. La acción de publicación comprueba ese número y el enlace al secreto existente **WACLI_BRIDGE_TOKEN**. La clave privada del QR se conserva en **WHATSAPP_RECONNECT_QR_KEY** en Secret Manager.
- En la acción **Release WhatsApp operator reconnection**, seleccionar **main**, el alcance **full**, el SHA completo de la revisión aprobada y la confirmación `RELEASE_WHATSAPP_RECONNECT`. La tarea verifica en el droplet un cliente oficial de WhatsApp compatible con la vinculación por QR (wacli 0.27.0 para Linux amd64). Usa un directorio temporal para comprobar sus opciones de historial. También comprueba los archivos de origen en servicio y las identidades de ejecución antes de actualizar funciones. La opción **preflight** realiza esas comprobaciones por separado. El informe `summary.json` identifica cualquier función con diferencias pendientes de resolver.
- La publicación completa actualiza las fechas de origen en los once productores, el permiso de envío en **wacliOutboundPoll**, la confirmación en **wacliOutboundAck** y el monitor de mensajería. Preserva los disparadores, permisos, horarios y la fuente previa para recuperación. El nuevo secreto se prepara únicamente cuando falta. El host recibe el paquete oficial de wacli, el conector compilado y su manifiesto en un directorio de preparación. El cliente de WhatsApp actual continúa usando su ejecutable durante esta fase. La acción acaba antes de reiniciar servicios.
- Confirmar que el dominio de producción **demac-aruba.com** sirve la nueva interfaz y recargar las pestañas del ERP. Tras una ejecución **full** exitosa, ejecutar una sola vez, desde la consola root del droplet, la versión aprobada de `ops/digitalocean/install-erp-reconnect.sh activate-staged 2975642625`. El instalador comprueba las huellas SHA-256 del paquete y del ejecutable, la cuenta, el conector y el control de Firebase. Instala el cliente verificado en una ruta propia para el servicio del ERP. Conserva el ejecutable anterior en `/usr/local/bin/wacli`. Tras confirmar la pausa de envíos y detener los procesos que usan el almacén, guarda una copia privada local de las bases de historial y de sesión antes del primer arranque del cliente nuevo. Cuando el conector confirma el número corporativo y la conexión viva, Firebase registra el instante de reanudación. Si la sesión requiere vinculación, el operador podrá completar ese paso desde el ERP.
- En la administración confiable de Firebase, para cada usuario de oficina u operaciones autorizado añadir el booleano **canReconnectWhatsapp** con valor **true** en su perfil existente **users/{uid}**. Verificar el UID con la persona y mantener el rol actual. Para retirar el permiso, eliminar el campo o cambiarlo a **false**. El control valida el perfil activo también al mostrar el QR. El administrador ya tiene el permiso.
- Como comprobación operativa posterior a la activación, verificar el estado y hora en el ERP y observar la primera comunicación nueva que salga por trabajo normal. Revisar los resultados de descarte y los ACK repetidos sin forzar envíos de prueba a clientes.

## Recuperación técnica

Ante una falla posterior a la inscripción, mantener el control y la cola en su estado registrado. Restaurar una revisión compatible con la comprobación de generación, confirmar el número corporativo y la conexión viva del host, y dejar que el servidor determine el siguiente corte. Un rollback que vuelva al modo anterior de entrega puede perder la protección frente a mensajes viejos. La primera activación conserva una copia local de las bases previas en `/opt/demac-whatsapp-bridge/backups/before-erp-wacli-0.27.0`, accesible para root. Puede contener credenciales de sesión. Conservarla en el servidor para diagnóstico o recuperación controlada. La restauración requiere comprobar el estado de vinculación con el teléfono y preservar el corte de envíos de Firebase. El historial de auditoría se consulta sin incluir material de vinculación. La expiración de un QR se aplica aunque el limpiador de Firestore tarde en retirar el documento cifrado.

## Inventario de publicación y comprobación previa del corte

La activación requiere el mismo cambio revisado en las once funciones que originan mensajes y en el cliente web servido por `demac-aruba.com`. Registrar el SHA, la ejecución que publicó cada componente y su revisión desplegada. La operación de publicación de los dos controles de reconexión tiene un alcance distinto.

| Funciones de Firebase | Ruta de publicación existente |
|---|---|
| `processCustomerAgentInbound`, `processCustomerAgentReactivation` | `customer-agent-production-deploy.yml` publica los dos disparadores activos de Maya. |
| `queueAppointmentConfirmation`, `sendDailyAppointmentReminders`, `sendDailyTechnicianSchedules` | El paso de despliegue de funciones en `whatsapp-transactional-production-deploy.yml` selecciona estas tres. El flujo completo también ejecuta una migración de la cola histórica y un ajuste de grupos. Para esta entrega usar exclusivamente la publicación acotada de las funciones. |
| `notifyBookingReferenceUpdate` | `booking-references-approved-release.yml` corresponde a una rama y una intervención históricas. Hace falta publicar la revisión nueva de esta función individualmente como parte de la entrega aprobada. |
| `notifyTaskAssigneeOnCreate`, `processTaskDeadlineReminders`, `sendDailyTaskSummaries`, `taskTrackerApi` | `task-tracker-production-activation.yml` enumera los cuatro. El flujo completo también activa la autoridad de tareas y despliega otras funciones. Limitar esta entrega a las cuatro revisiones de mensajería. |
| `officeBookingAuthority` | `office-booking-authority-deploy.yml` publica la fachada activa que recibe solicitudes manuales de citas y agendas de vans. |
| Cliente `apps/erp-next` | Vercel compila el ERP con la configuración del proyecto. En el despliegue de producción que atiende `demac-aruba.com`, verificar estado Ready, el SHA y la asignación de ese dominio. Recargar las pestañas de los operadores después de la publicación. |

El siguiente inventario de solo lectura consulta las revisiones en `demac-corporation`. Comparar la revisión, el origen del build y su fecha con el registro de publicación de cada función para el SHA aprobado. Una función activa por sí sola puede seguir sirviendo código anterior.

```bash
for fn in processCustomerAgentInbound processCustomerAgentReactivation \
  queueAppointmentConfirmation sendDailyAppointmentReminders sendDailyTechnicianSchedules \
  notifyBookingReferenceUpdate notifyTaskAssigneeOnCreate processTaskDeadlineReminders \
  sendDailyTaskSummaries taskTrackerApi officeBookingAuthority
do
  gcloud functions describe "$fn" --gen2 --region=us-central1 --project=demac-corporation \
    --format='table(name.basename(),state,buildConfig.entryPoint,serviceConfig.revision,buildConfig.build,updateTime)' || exit 1
done
```

Si falta una revisión, su procedencia verificable o el cliente actualizado en el dominio, dejar pendiente la activación del host hasta completar esa publicación. Si el control ya está inscrito, mantener el envío en pausa durante la recuperación y restaurar una revisión compatible con el corte. Un navegador anterior puede generar una orden sin fecha de origen comprobable y el conector la descartará.

Para un envío manual, el navegador mide el intervalo desde el clic hasta la lectura de Firestore con un reloj monotónico. Al restar ese intervalo de la hora del servidor, el ERP usa el inicio más temprano posible. Con una respuesta lenta, un clic nuevo muy cercano al corte puede descartarse de forma conservadora.

## Diagnóstico del conector cuando un intento vence sin QR

La señal de vida del conector solo indica que se comunica con Firebase. Para verificar los envíos se necesitan una conexión válida con la cuenta corporativa, el permiso de Firebase y actividad de consulta de la cola. Revisar después el primer mensaje nuevo y su confirmación de envío. El acuse del conector no demuestra que el destinatario lo haya leído.

La consulta local de salud incluye `reconnectDiagnostics`. Mostrar únicamente las categorías de diagnóstico. El informe completo de salud y los errores originales del cliente pueden contener información privada. Una lectura fallida de la cuenta nunca autoriza una sustitución de la sesión. Cuatro lecturas fallidas durante un intento, tres salidas inesperadas sucesivas de sincronización o un fallo al preparar el directorio de vinculación terminan ese intento sin esperar a que venza.

- `readonly_rollback` indica una transacción interrumpida que SQLite necesita revertir. Solo un intento vigente, en pausa y con una instrucción reciente de Firebase, puede iniciar la recuperación. El conector toma el bloqueo exclusivo, valida una copia de prueba y guarda un respaldo privado verificado en `.erp-session-before-sqlite-recovery-v1` junto a la sesión. El respaldo existente nunca se sobrescribe. SQLite realiza su propia recuperación al abrir la base para una consulta. No se modifican filas de forma manual. La cuenta y la integridad deben volver a verificarse.
- `readonly_recovery` puede indicar un lector del índice WAL. Requiere revisión local. No intentar una recuperación automática en este caso. Un error de permisos, identidad, integridad, espacio o bloqueo tampoco autoriza restaurar una sesión.
- Ante `recovery_unverified` o si existe `.erp-session-recovery-pending`, mantener el servicio en pausa. El marcador bloquea nuevos procesos incluso tras reiniciar. Conservar todos los archivos. Solicitar al administrador una comprobación del respaldo, la cuenta y la integridad bajo acceso exclusivo. Nunca restaurar una versión anterior que ignore el marcador mientras haya dudas sobre el estado de la recuperación.

La reanudación sigue bajo la regla WA-RECONNECT-001. El conector vuelve a consultar la cuenta y exige prueba de conexión viva y permiso del servidor. No cambiar el corte ni reintentar mensajes pendientes. Para probar sin datos reales, ejecutar `node --test ops/digitalocean/test/reconnect-*.test.mjs` y `python3 -I ops/digitalocean/test/session_check_test.py` con una cuenta local sin privilegios.

### Distinguish service status, dispatch readiness and receipt

Use the private health endpoint locally. Never publish its raw contents. Check
`operatorReconnect`, `outboundReady`, poll freshness and ACK count. The service
can answer HTTP while dispatch remains paused. Two recent successful polls on
the current permit are needed for readiness. A confirmed delivery also needs a
legitimate new queue item and its acknowledged result.

Compare the per-process counters in `reconnectDiagnostics` across samples.
`controlTimeouts` and `slowPolls` identify slow control responses. Compare
`providerDrops`, `proofTimeouts`, `expiredPermits`, `forcedStops` and
`ambiguous` to distinguish provider events, stalled worker startup and uncertain
writes. These counters reset on restart. An uncertain send stays withheld.
Do not replay it. On a prolonged pause check control latency, account and socket
verification and the protected recovery marker before requesting another link.
