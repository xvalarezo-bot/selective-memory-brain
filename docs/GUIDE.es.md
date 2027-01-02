# Guía y herramientas

Última actualización: 2027-01-01

Selective Memory Brain es una memoria privada y a largo plazo para las apps de IA que usas. Lo que
guardas en un chat puede volver en el siguiente, en la misma app o en otra. Un recuerdo duerme hasta que
dices algo que toca una de sus pistas, así que solo entra al chat lo que importa.

## Conéctala a Claude

1. Crea una cuenta en la [página de inicio](/) y acepta los términos. Debes tener al menos 18 años.
2. En Claude, abre Ajustes, luego Conectores, y elige Añadir conector personalizado.
3. Pega la dirección que aparece en la pantalla Conectar apps. Termina en `/mcp`.
4. Inicia sesión cuando te lo pida, y elige leer y escribir, o solo leer.
5. Si quieres que Claude use tu memoria en todos los chats, copia las instrucciones de la pantalla Conectar apps en tus preferencias de Claude. Puedes cambiarlas como quieras.

Otras apps que aceptan un servidor MCP remoto se conectan con la misma dirección. Puedes desconectar
cualquier app en la pantalla Conectar apps.

## Cosas para probar

- **Guardar un dato**: "Recuerda que soy alérgico al cacahuate y que mi hermana Ana elige los restaurantes". Claude guarda dos recuerdos y te dice qué guardó.
- **Que vuelva**: en un chat nuevo, pregunta "¿Puedo comer la salsa satay?". Despierta el recuerdo del cacahuate, porque la pregunta se acerca a sus pistas.
- **Preguntar qué hay guardado**: "¿Qué tienes guardado sobre mi viaje a Lisboa?". Claude busca en tus recuerdos y muestra lo que coincide.
- **Corregir algo**: "El dentista cambió del martes al viernes a las 9". Claude guarda la hora nueva y archiva la anterior.
- **Seguir un trabajo entre apps**: "Abre un proyecto para vaciar el garaje. La meta es tenerlo vacío en marzo". Cualquier app que conectes puede leer el tablero y continuar.
- **Anotar un pendiente**: "Recuérdame comprar aceite de pescado antes del viernes". Aparece al empezar cada chat hasta que digas que está hecho.

## Las herramientas

Claude las elige solo; nunca tienes que nombrar una. **Lee** no cambia nada de lo que guardaste.
**Añade** pone algo nuevo. **Cambia** puede reemplazar, archivar, cerrar o borrar algo que ya
estaba. Las que llevan la cuenta del chat anotan cuándo empezó y qué se le mostró, y a tu próxima
app se le dice cuándo fue el último chat y con qué app. Con acceso de escritura, también gastan un
recordatorio cuando lo dan y hacen un poco más fuerte el recuerdo que vuelve. Una conexión de solo lectura recibe las
herramientas que leen, y puede pedirte la lista de toda tu biblioteca. Nunca cambia un recuerdo ni
gasta un recordatorio.

### Recuerdos

| Herramienta | Qué hace | Acceso |
|---|---|---|
| `brain_wake` | Abre tu memoria al empezar un chat: la hora, las reglas que aprobaste, recordatorios, pendientes y proyectos activos | Lee, y lleva la cuenta del chat |
| `brain_sweep` | Encuentra los recuerdos que toca tu mensaje. El mensaje se usa para buscar y no se guarda | Lee, y lleva la cuenta del chat |
| `brain_recall` | Busca en tus recuerdos, o lee uno completo | Lee |
| `brain_recall_deep` | Lee un recuerdo con su historia: primera versión, fuerza y qué lo reemplazó | Lee |
| `brain_timeline` | Lista los recuerdos hechos cerca de una fecha | Lee |
| `brain_library_list` | Lista todos los recuerdos activos y archivados, por páginas. Dices que sí cada vez, en Revisar | Te pide permiso antes |
| `brain_write` | Guarda recuerdos, uno por dato. Puede sumar a un recuerdo que ya tienes, o archivar uno que corrige | Cambia |
| `brain_checkpoint` | Guarda en qué punto va un chat largo, cuando dices que sí | Cambia |
| `brain_forget` | Archiva un recuerdo. Puedes restaurarlo en la app web | Cambia |
| `brain_memory_archive` | Archiva un recuerdo que ya no vale, e indica cuál lo reemplaza | Cambia |
| `brain_memory_cues_commit` | Añade pistas a los recuerdos, para que despierten con más facilidad | Añade |

### Mantenimiento

| Herramienta | Qué hace | Acceso |
|---|---|---|
| `brain_status` | Cuenta tus recuerdos y muestra cómo va el mantenimiento | Lee |
| `brain_memory_cue_audit` | Lista los recuerdos que no tienen pistas propias | Lee |
| `brain_sleep` | Debilita los recuerdos sin usar en una semana, cuando dices que sí. Nunca borra ni archiva uno | Cambia |
| `brain_consolidate_commit` | Termina un sueño: une recuerdos que dicen lo mismo y archiva los que quedaron desmentidos | Cambia |
| `brain_dream` | Propone pares de recuerdos que quizá van juntos. Cada uno te espera en Revisar | Añade |
| `brain_link_add` | Enlaza dos recuerdos y dice por qué | Añade |
| `brain_link_list` | Lista los enlaces de un recuerdo | Lee |
| `brain_link_remove` | Quita un enlace. Los recuerdos se quedan | Cambia |

### Pendientes y proyectos

| Herramienta | Qué hace | Acceso |
|---|---|---|
| `brain_todo_add` | Añade un pendiente, con fecha si la das | Añade |
| `brain_todo_list` | Lista tus pendientes | Lee |
| `brain_todo_complete` | Marca un pendiente como hecho | Cambia |
| `brain_project_open` | Abre un tablero para un trabajo que abarca varios chats | Añade |
| `brain_project_list` | Lista tus proyectos | Lee |
| `brain_project_read` | Lee un tablero | Lee |
| `brain_project_update` | Hace un cambio en un tablero | Cambia |
| `brain_project_close` | Guarda el resultado como recuerdo y vacía el tablero | Cambia |

### Salas de reuniones

| Herramienta | Qué hace | Acceso |
|---|---|---|
| `brain_room_open` | Abre una sala donde varias apps de IA discuten una pregunta, contigo al frente | Añade |
| `brain_room_post` | Publica en la sala | Añade |
| `brain_room_read` | Lee la sala | Lee, y lleva la cuenta del chat |
| `brain_room_close` | Guarda un resumen como recuerdo y borra lo publicado, cuando lo permites en la app web | Cambia |

### Amigos y recuerdos compartidos

| Herramienta | Qué hace | Acceso |
|---|---|---|
| `brain_friends_list` | Lista tus amigos por nombre de usuario | Lee |
| `brain_friend_request` | Pide enviar una solicitud de amistad. Espera hasta que la apruebes en la app web | Añade |
| `brain_shares_list` | Lista los recuerdos que te enviaron y los que enviaste | Lee |
| `brain_share_preview` | Muestra el texto de un recuerdo que te envió un amigo | Lee |
| `brain_share_send` | Pide enviar a un amigo una copia de un recuerdo. Espera hasta que la apruebes en la app web | Añade |
| `brain_share_accept` | Acepta un recuerdo de un amigo, cuando dices que sí | Cambia |
| `brain_share_decline` | Rechaza uno | Cambia |
| `brain_share_undo` | Quita un recuerdo que aceptaste en los últimos 7 días | Cambia |

## Tú mandas

- **Revisión**: actívala, y cada recuerdo nuevo espera tu aprobación antes de que una app pueda usarlo.
- **Pausa**: con la memoria en pausa, las apps no reciben ni guardan nada.
- **Editar, archivar, restaurar, borrar y exportar**: todo en la app web.
- **Qué no guardar**: contraseñas, códigos de acceso y números de tarjeta. Las herramientas piden a las apps que los dejen fuera, pero nada lo impide, así que no lo pidas.
- **Qué guardamos**: los recuerdos, no tus chats. La [Política de privacidad](PRIVACY.es.md) tiene la lista completa, quién puede verla y cuánto tiempo se queda.

## Si algo no funciona

- **Claude dice que no puede llegar al conector**: abre los ajustes de Conectores de Claude, desconéctalo y vuelve a conectarlo. Cambiar tu contraseña también desconecta todas las apps.
- **No recuerda**: comprueba que el conector esté activado en ese chat. Luego mira en la app web: la memoria puede estar en pausa, o el recuerdo puede estar esperando en Revisar.
- **Guarda muy poco**: pídele que guarde, o pega las instrucciones de la pantalla Conectar apps en tus preferencias de Claude.
- **Se niega a cambiar algo**: con la revisión activada, las apps no pueden archivar recuerdos, añadir pistas, quitar enlaces ni completar pendientes. Lo haces tú en la app web.
- **"Too many requests"** (demasiadas solicitudes): espera los segundos que indica y vuelve a intentarlo.

¿Sigues sin poder, o encontraste un problema de seguridad? Mira [Ayuda](SUPPORT.es.md). Los [Términos](TERMS.es.md) cubren el uso del servicio.
