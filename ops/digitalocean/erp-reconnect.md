# Reconexión de WhatsApp desde DEMAC ERP

## Operador

1. En **Communication Center**, abre **Conexión de WhatsApp**. También está en **Settings → Monitor de mensajería**.
2. Si el ERP indica que se perdió la vinculación y tienes permiso, pulsa **Reconectar WhatsApp → Generar código QR**. Con el teléfono principal de DEMAC abre **WhatsApp Business → Dispositivos vinculados → Vincular un dispositivo** y escanea el código que ves en el ERP.
3. Espera a que el ERP confirme la conexión y muestre la hora de reanudación de Aruba. El escaneo inicia la verificación. El horario mostrado al confirmarla es el corte para los envíos. Si caduca el intento, solicita otro desde el ERP. Si otro operador inició la reconexión, ese operador debe completar el escaneo.
4. Si el estado es desconocido, el administrador debe comprobar la comunicación del conector con Firebase. Si se escaneó otro número, la cuenta corporativa sigue sin verificar. Revisa los dispositivos vinculados en ese teléfono antes de repetir el intento con el teléfono de DEMAC.

Ejemplo: si el servicio cayó a las 08:00 y el ERP confirma la conexión a las 09:00, una confirmación originada a las 08:45 queda excluida, aunque aparezca en la cola a las 09:02. Una confirmación nueva creada a las 09:02 ya puede salir. Un envío que pudo llegar al destinatario antes de una caída queda registrado para revisión. Nunca uses **Retry pending messages** para completar una reconexión.

## Preparación del administrador para la primera activación

- Usar un despliegue aprobado de la misma revisión para el ERP, las funciones y el conector. Conservar el marcador `[merge-only]` en el mensaje del commit de integración en main. Así los workflows heredados de mensajería y tareas omiten sus migraciones y activaciones automáticas. La publicación acotada de las funciones y la habilitación del host se realizan por separado.
- Verificar que el proveedor configurado para este canal sea wacli. En el gestor de secretos de Google Cloud, preparar **WHATSAPP_RECONNECT_QR_KEY**, 32 bytes criptográficamente aleatorios codificados en base64. Mantener separado el secreto existente **WACLI_BRIDGE_TOKEN**. Confirmar con DEMAC el número corporativo, en dígitos internacionales, para **WACLI_EXPECTED_ACCOUNT** en ambos sistemas. Los valores sensibles nunca se copian al ERP, al repositorio o a incidencias.
- Publicar las fechas de origen en los productores, las comprobaciones de generación en **wacliOutboundPoll** y **wacliOutboundAck**, y el ERP con el nuevo botón. Incluir en la publicación de los productores **processCustomerAgentInbound**, **processCustomerAgentReactivation**, **queueAppointmentConfirmation**, **sendDailyAppointmentReminders**, **sendDailyTechnicianSchedules**, **notifyBookingReferenceUpdate**, **notifyTaskAssigneeOnCreate**, **processTaskDeadlineReminders**, **sendDailyTaskSummaries**, **taskTrackerApi** y **officeBookingAuthority**. Verificar revisiones activas, configuración, disparadores, colas y permisos antes del traspaso. Publicar la actualización del monitor para que reconozca las exclusiones. Recargar las pestañas de los operadores para que registren la hora de origen antes de subir archivos o tomar conversaciones.
- Ejecutar el workflow manual de las dos funciones de reconexión para la revisión aprobada. El navegador usa la función autenticada **whatsappReconnectOperator** y el host usa **wacliReconnectBridge**. El servidor acepta el dominio de producción de DEMAC. Verificar que la identidad de ejecución ya usada por el conector puede acceder al secreto correspondiente, a los documentos de control y a la comprobación de sesiones revocadas de Firebase Auth. El flujo no requiere abrir el puerto del droplet a internet.
- Instalar el artefacto de un solo archivo del workflow **DigitalOcean Remote Ops**. Verificar la misma suma SHA-256 en el host y el artefacto, conservar el respaldo del instalador y verificar el estado del conector. Una compilación que todavía no está inscrita puede mostrar **disabled** en el campo de salud **operatorReconnect**.
- En el droplet, usar la revisión aprobada de `ops/digitalocean/install-erp-reconnect.sh`. Ejecutar primero **preflight** con el número corporativo. Este paso debe confirmar compatibilidad del wacli instalado, identidad, rutas y control de Firebase. Si falla, resolver la incompatibilidad antes de habilitar. Ejecutar **enable** con el mismo número una sola vez durante la ventana de activación. El instalador traspasa la propiedad de la sincronización al proceso supervisado y conserva el almacén local. La primera confirmación en este modo fija la hora de corte. No restablecerla manualmente en Firestore.
- En la administración confiable de Firebase, para cada usuario de oficina u operaciones autorizado añadir el booleano **canReconnectWhatsapp** con valor **true** en su perfil existente **users/{uid}**. Verificar el UID con la persona y mantener el rol actual. Para retirar el permiso, eliminar el campo o cambiarlo a **false**. El control valida el perfil activo también al mostrar el QR. El administrador ya tiene el permiso.
- Como comprobación operativa posterior a la activación, verificar el estado y hora en el ERP y observar la primera comunicación nueva que salga por trabajo normal. Revisar los resultados de descarte y los ACK repetidos sin forzar envíos de prueba a clientes.

## Recuperación técnica

Ante una falla posterior a la inscripción, mantener el control y la cola en su estado registrado. Restaurar una revisión compatible con la comprobación de generación, confirmar el número corporativo y la conexión viva del host, y dejar que el servidor determine el siguiente corte. Un rollback que vuelva al modo anterior de entrega puede perder la protección frente a mensajes viejos. El historial de auditoría se consulta sin incluir material de vinculación. La expiración de un QR se aplica aunque el limpiador de Firestore tarde en retirar el documento cifrado.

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
