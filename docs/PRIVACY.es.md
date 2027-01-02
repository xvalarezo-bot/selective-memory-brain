# Política de privacidad

Última actualización: 2027-01-03

Selective Memory es un servicio de memoria para tus apps de IA, ahora en beta. Esta política
explica qué guardamos, para qué, quién más lo trata, cuánto tiempo lo conservamos y qué puedes
hacer al respecto. "Nosotros" son las personas que operan este servicio de Selective Memory.
Puedes escribirnos a [xavierv@pantheonai.app](mailto:xavierv@pantheonai.app).

Selective Memory está hecho para que tus recuerdos sean tuyos: privados por defecto, cargados solo
cuando una pista los despierta, y fáciles de llevarte o borrar.

Esta es la traducción al español de la versión en inglés. Las dos dicen lo mismo; si alguna vez
no coincidieran, escríbenos y lo corregimos.

## En resumen

- Nunca vendemos ni compartimos tus datos personales, ni para publicidad ni para nada más.
- No usamos tus recuerdos, ni nada más que guardes, para entrenar modelos de IA, y no dejamos que
  nadie más lo haga con ellos.
- No hay anuncios, analítica de terceros ni cookies de seguimiento.
- Quien administra el servicio puede ver totales de cuentas, apps conectadas, actividad,
  registros, creación de recuerdos y tamaño de la base de datos. Las apps conectadas a la
  cuenta de administración pueden consultar cifras globales de cuentas, tamaño de la base
  de datos, rendimiento y uso de embeddings, incluidos los tokens de entrada y el costo
  estimado. Los contadores diarios
  guardan totales de llamadas, rechazos, fallos y tiempo por operación. Una clave
  aleatoria por proceso del servidor permite reintentos sin duplicar los totales.
  Los contadores no incluyen identificadores de cuenta, correos, nombres de apps,
  mensajes ni texto de los recuerdos. Cada actualización correcta de los contadores
  elimina los totales anteriores a los últimos 30 días UTC.
- Pedimos solo lo que el servicio necesita: un correo y una contraseña. Ni nombre, ni fecha de
  nacimiento, ni teléfono. Los datos de pago entran solo si compras el plan de pago, y se los das a Stripe, no a nosotros.
- Si borras un recuerdo o toda tu cuenta en la app, su texto desaparece del servicio en ese mismo momento.
  El @usuario de una cuenta queda reservado 90 días después, para que nadie más pueda tomarlo.
  El índice de búsqueda puede conservar por un tiempo algunos números hechos con él (mira "Cuánto tiempo lo
  conservamos"). Hacemos una copia de seguridad de la base de datos cada noche y guardamos cada una 35 días, así que puede
  quedar una copia en ellas hasta entonces.
- Debes tener al menos 18 años para crear una cuenta. Las cuentas de antes de esta regla pueden conservarse (mira "Menores").

## Qué se guarda

| Se guarda | No se guarda |
|---|---|
| Tu correo y tu inicio de sesión (Supabase Auth), con la dirección y el navegador de cada sesión que sigue abierta | Tus mensajes de chat. `brain_sweep` lee un mensaje para buscar pistas y guarda solo qué recuerdos despertó, para no repetirlos en el mismo chat |
| Recuerdos: resumen, detalles, tipo, importancia, quién los escribió, cuándo se recordaron | Contraseñas (las gestiona Supabase) |
| Pistas y sus embeddings (384 números cada una, y 3.072 más para recordar, para buscar por significado) | Tokens legibles. Solo se guarda un hash SHA-256 de cada token |
| Turnos de las salas de reunión, hasta que la sala se cierra | Nada de otras cuentas |
| Tus pendientes, tableros de proyecto, enlaces entre recuerdos, sueños y ajustes | |
| Apps conectadas y tokens personales (nombre, nivel de acceso, último uso) | |
| Tu nombre de usuario, tus amigos, los apodos que les pusiste, a quién bloqueaste, solicitudes y códigos. Tus amigos te encuentran por tu nombre de usuario y nunca ven tu correo; una solicitud por correo nunca dice si tienes cuenta | |
| Recuerdos compartidos: una copia del texto tal como se envió y, en los tuyos, quién lo compartió y cuándo | Códigos QR y enlaces para compartir legibles. Solo se guarda un hash de cada uno |
| Cada vez que aceptaste el aviso de beta: qué versión, cuándo, en qué pantalla y en qué idioma | |
| Tu aceptación de los Términos y de esta política: qué versiones, cuándo, que dijiste cumplir la edad mínima que piden (18 años o más en las actuales), en qué pantalla, en qué idioma y la dirección desde la que te conectaste | Tu fecha de nacimiento, que nunca pedimos |
| Cada respuesta que diste sobre OpenAI: sí o no, a qué texto, cuándo y en qué idioma | |
| Cada vez que una app pidió la lista de toda tu biblioteca: qué app, cuándo, qué respondiste y hasta dónde llegó | |
| Si tu cuenta es una de las primeras 10, que siguen gratis | |
| Si vas a comprar el plan de pago: tu número de cliente en Stripe y una copia del estado del plan (su precio, si está pagado y cuándo se renueva o termina) | El número de tu tarjeta, que escribes en la página de Stripe y nunca nos llega. Stripe puede mostrarnos sus últimos cuatro dígitos y tus datos de facturación; aquí no los guardamos |
| Registros del servidor: la dirección desde la que te conectas, la hora y la página o herramienta pedida | |
| Límites de uso: cuántas solicitudes hizo tu cuenta en el minuto o la hora actual, y cuánto texto envió a OpenAI en un día, en números. Los últimos se quedan hasta que otros los reemplazan. Nunca qué decía el texto | |

## Quién puede verlo

- **Tú.** Cada registro privado tiene un dueño. La seguridad a nivel de fila de Postgres deja que una
  persona con sesión iniciada lea solo sus propias filas, y nadie, ni siquiera el dueño, puede
  cambiar filas directamente con una clave del navegador: todo cambio pasa por el servidor, que
  aplica la pausa, los límites y las reglas de pistas. Las pruebas de extremo a extremo comprueban
  ambas cosas, con la clave de una segunda cuenta y con la del propio dueño.
- **El servidor** usa la clave secreta de Supabase y filtra los registros privados por la cuenta
  que los solicita. El panel del servicio solo muestra totales. Esa clave se queda en el servidor y nunca se envía al navegador.
- **Las apps de IA conectadas** ven lo que las herramientas devuelven para tu cuenta: recuerdos
  despertados, resultados de búsqueda, recuerdos activos hechos alrededor de una fecha, turnos de las
  salas, tu lista de pendientes y tus tableros de proyecto. Una conexión de solo lectura no puede guardar
  ni archivar nada, agregar ni completar un pendiente, ni abrir, cambiar o cerrar un proyecto.
  Una app también puede pedir la lista de toda tu biblioteca: el resumen, el tipo y la fecha de cada recuerdo
  activo y archivado. Recibe esa lista solo después de que digas que sí a esa solicitud en la pantalla Revisar. Tu sí vale
  para esa conexión, para recorrer la lista una vez y durante una hora; no hay un "permitir siempre". Durante esa hora puede
  volver a recibir su última página, y puedes detenerla en la pantalla Revisar en cualquier momento. Los
  recuerdos que esperan tu revisión nunca están en ella. Lo que una app haga con lo que leyó sigue sus propias condiciones.
- **Tus amigos** ven tu @usuario (y el apodo que ellos te pusieron), nunca tu correo. Cuando les
  envías un recuerdo, el aviso solo dice que es tuyo, de qué tipo es y cuándo caduca; pueden abrirlo y
  leer su texto antes de aceptarlo. Nunca ven un recuerdo que no les enviaste. Cuando aceptan uno, la copia es suya: no puedes
  recuperarla. No ven cuántos recuerdos tienes ni qué has estado haciendo. Sus apps nunca pueden
  leer tu cerebro: la búsqueda, el recuerdo, el barrido, la bandeja de revisión y la exportación
  solo llegan a la cuenta a la que pertenecen, y las pruebas de extremo a extremo intentan cada una
  desde la cuenta de un amigo y desde una tercera sin relación.
- **Las personas que operan este servicio** pueden ver la base de datos, como en cualquier
  servicio alojado. Solo miramos cuando hace falta: para mantener el servicio funcionando, para
  resolver un problema que nos reportes o para responder a una exigencia legal que nos obligue.

## Para qué lo usamos (base legal)

- **Para darte el servicio que contrataste** (ejecución de nuestro contrato contigo): guardar tus
  recuerdos, despertarlos para las apps que conectes, tus amigos y lo que compartes, la exportación
  y el borrado, y cobrar el pago si compras el plan de pago.
- **Para mantenerlo seguro y funcionando** (nuestro interés legítimo): el inicio de sesión, los
  límites de uso, los registros y la constancia de que aceptaste los Términos y esta política, con la hora y la
  dirección, para poder mostrarla si alguna vez se cuestiona. Los mantenemos lo más breves posible y nunca los usamos para
  perfilarte.
- **Para cumplir la ley** (obligación legal): por ejemplo, responder a una petición legal válida.

## Quién más lo trata (proveedores)

Usamos estos proveedores para operar Selective Memory. Tratan tus datos solo siguiendo nuestras
instrucciones, para prestarnos su servicio, y pueden guardarlos o tratarlos fuera de tu país,
incluso en Estados Unidos.

| Proveedor | Qué hace | Qué trata |
|---|---|---|
| Supabase | Base de datos, inicio de sesión y sus propias copias diarias | Todo lo que aparece en "Qué se guarda" |
| Google Cloud | Ejecuta el servidor (Cloud Run), guarda sus registros y nuestras copias de cada noche | Las peticiones mientras se atienden, los registros del servidor y una copia de la base de datos en cada copia de seguridad |
| Resend | Envía los correos de inicio de sesión, confirmación y contraseña | Tu correo, y el mensaje con su enlace de un solo uso |
| OpenAI | Convierte texto en embeddings para recordar (text-embedding-3-large), a través de su API, solo si lo aceptaste y desde la fecha que indica el aviso de la app | El texto de las pistas de tus recuerdos activos, que incluye el resumen de cada recuerdo (hasta 200 caracteres, guardado como pista automáticamente), y el de cada mensaje o búsqueda con el que se busca, para convertirlo en embeddings |
| Stripe | Cobra el pago del plan de pago, cuando lo hay, y solo si vas a comprarlo | Tu correo y el id de tu cuenta, que enviamos cuando vas a pagar, y los datos de tarjeta y facturación que escribes en su página |

Stripe también trata los pagos según su propia política de privacidad, y conserva los registros que la ley le exige,
también después de que borres tu cuenta aquí.

El texto de pistas y mensajes se envía a OpenAI solo para convertirlo en embeddings; lo que
vuelve es el embedding, que se guarda con la pista como dice "Qué se guarda", y los mensajes
siguen sin guardarse.

**Tú decides.** Si no aceptas en la app, nada de tu texto va a
OpenAI: un modelo más pequeño dentro de nuestro propio servidor busca por significado, y todo lo
demás funciona igual. Si no podemos leer tu respuesta, la tratamos como un no. Puedes cambiarla
cuando quieras en Privacidad y datos. Cuando lo detienes, no se envía nada más y se borran de
nuestra base de datos los embeddings que OpenAI hizo para ti, aunque el índice de búsqueda puede conservar
esos números por un tiempo (mira "Cuánto tiempo lo conservamos"); el texto ya enviado no se puede
recuperar. A unas pocas personas a quienes se lo habíamos contado nosotros antes de que existiera la
pregunta las pasamos como que aceptaron, y pueden detenerlo de la misma forma. Si un amigo acepta
un recuerdo que compartiste, la copia es suya y vale su propia respuesta.

No se envía nada antes de la fecha que anuncia la app, y nunca se envían
las pistas de recuerdos archivados ni de recuerdos que esperan tu revisión. Los embeddings de 384
números se hacen dentro de nuestro servidor. Las apps de IA que conectas no
son proveedores nuestros: tú las eliges, ven los recuerdos que se les dan y los tratan según sus
propias condiciones de privacidad.

Nunca vendemos ni compartimos tus datos personales, y no se los damos a nadie más salvo que la ley
lo exija.

## Entrenamiento de modelos de IA

No usamos tus recuerdos, pistas, pendientes, proyectos, salas ni nada más que guardes para
entrenar modelos de IA, y no dejamos que nuestros proveedores lo hagan con ellos. Las apps de IA
que conectas leen lo que tú les dejas leer; si entrenan con ello lo deciden sus propias
condiciones y tu configuración en ellas.

## Cuánto tiempo lo conservamos (plazo de conservación)

- **Tu cuenta y tus recuerdos**: hasta que los borres, o borres tu cuenta. Los recuerdos que
  archivas se conservan hasta que los borres.
- **Borrado**: cuando borras un recuerdo o tu cuenta en la app, su texto desaparece del servicio en ese mismo momento.
  El @usuario de una cuenta queda reservado 90 días, pueden quedar por un tiempo algunos números en el índice de búsqueda, y queda una copia en las copias de seguridad, como dicen las líneas siguientes.
- **Tu nombre de usuario, después de cambiarlo o de borrar tu cuenta**: el @usuario anterior queda reservado 90 días,
  para que nadie más pueda tomarlo y hacerse pasar por ti. Después de borrar tu cuenta se guarda sin el identificador de tu cuenta
  ni tu correo, y tú tampoco puedes recuperarlo durante esos 90 días. Pasado ese plazo cualquiera puede tomarlo, y el registro
  (el nombre y sus fechas) se queda hasta que alguien lo haga. Una solicitud de amistad que alguien te envió por tu nombre de
  usuario se queda en su cuenta con el nombre que escribió.
- **Índice de búsqueda**: para encontrar recuerdos por su significado, la base de datos convierte cada pista en una
  lista de números, una especie de huella numérica, y la guarda en un índice. Cuando borras un recuerdo o tu cuenta,
  o detienes el envío a OpenAI, esos números pueden quedar dentro del índice por un tiempo, hasta que se limpie o se
  reconstruya. No podemos dar una fecha fija. Se hicieron con tus palabras, pero no contienen texto, nombre ni
  cuenta, y la búsqueda no los devuelve.
- **Copias de seguridad**: hacemos una copia de la base de datos cada noche y guardamos cada una 35
  días. Lo que borras queda en las copias hechas antes hasta que se eliminan. Solo las usamos para
  reconstruir el servicio después de una falla, así que no podemos recuperarte un solo elemento:
  Exportar en la app es la forma de guardar tu propia copia. Google Cloud puede conservar un archivo de copia borrado
  alrededor de una semana más.
- **Copias propias de Supabase**: Supabase también hace una copia diaria de la base de datos y guarda cada una 7 días.
- **Registros de la base de datos y del inicio de sesión** (en Supabase): 7 días.
- **Registros del servidor** (en Google Cloud): hasta 30 días.
- **Límites de uso**: los últimos números de tu cuenta, hasta que otros los reemplazan o eliminas la cuenta.
- **Turnos de las salas de reunión**: hasta que la sala se cierra.
- **Las solicitudes de la lista de toda tu biblioteca**: hasta que elimines tu cuenta. Las de más de 30 días se borran
  la próxima vez que una app la pida.
- **Tu aceptación de los Términos y de esta política, con su dirección**: mientras exista tu cuenta.
- **Aceptaciones del aviso de beta y tus respuestas sobre OpenAI**: mientras exista tu cuenta.
- **Tu plan**: nuestra copia, mientras exista tu cuenta. Cuando borras tu cuenta borramos también tu ficha de
  cliente en Stripe, y con eso termina el plan. De un lugar entre las primeras 10 cuentas quedan el número y el día en que se dio, sin tu cuenta.

## Cookies y almacenamiento del navegador

Selective Memory no usa cookies, no muestra anuncios y no tiene analítica ni nada incrustado de otro
sitio: ni videos, ni mapas, ni botones de redes sociales, ni fuentes externas. La [página de cookies](COOKIES.es.md) dice lo mismo por separado. Guarda estos pocos elementos en el almacenamiento de tu navegador
para que la app funcione; ninguno te rastrea y ninguno se comparte con nadie.

| Nombre | Dónde | Para qué sirve | Cuánto dura |
|---|---|---|---|
| `lang` | Almacenamiento local | El idioma que elegiste | Hasta que lo borres |
| `memoriesView` | Almacenamiento local | Si Recuerdos muestra una lista, un grafo o una línea de tiempo | Hasta que lo borres |
| `memoriesGraphSize` | Almacenamiento local | Cuántos recuerdos muestra el grafo (200, 500 o todos) | Hasta que lo borres |
| `memorySkyMotion` | Almacenamiento local | Si el grafo se mueve, una vez que pulsaste su botón Movimiento: sí o no | Hasta que lo borres |
| `memorySkyLines` | Almacenamiento local | Si el grafo muestra todas las líneas de enlace, una vez que pulsaste su botón Líneas: sí o no | Hasta que lo borres |
| `theme` | Almacenamiento local | Aspecto claro u oscuro, si elegiste uno en vez del ajuste de tu dispositivo | Hasta que lo borres, o elijas Como el dispositivo |
| `pending-invite` | Almacenamiento local | El código de un amigo abierto antes de iniciar sesión | Hasta que se usa, o 24 horas. Después ya no cuenta, y la app lo borra la próxima vez que la abras o vuelvas a ella |
| `sb-<project>-auth-token` | Almacenamiento local | Mantiene tu sesión iniciada (Supabase Auth; `<project>` es el id del proyecto) | Hasta que cierres sesión |
| `sb-<project>-auth-token-code-verifier` | Almacenamiento local | Un código de un solo uso que se guarda cuando pides un correo de confirmación, de inicio de sesión o de contraseña. Hace que un enlace de inicio de sesión funcione solo en el navegador que lo pidió | Hasta que un enlace de inicio de sesión lo usa, o cierras sesión. Un enlace de confirmación o de contraseña no lo necesita, así que se queda después de uno de esos |
| `sb-<project>-auth-token-flow-<id>-code-verifier` | Almacenamiento local | El mismo código, para un correo concreto | Hasta que un enlace de inicio de sesión lo usa, cierras sesión o pides cinco correos más nuevos |
| `sb-<project>-auth-token-flows-code-verifier` | Almacenamiento local | Una lista de los identificadores de esos correos, hasta cinco | Hasta que no queda ninguno de sus códigos, o cierras sesión |
| `pending-disclaimer-accept` | Almacenamiento de sesión | El aviso de beta que aceptaste en el formulario de inicio de sesión y el correo que escribiste allí, hasta que se registra | Hasta que se envía, o se cierra la pestaña |
| `password-recovery` | Almacenamiento local | Que abriste un enlace para restablecer la contraseña: el identificador de tu cuenta y el de ese inicio de sesión, para que todas las ventanas pidan la contraseña nueva antes que nada | Hasta que se guarda la contraseña nueva, o cierras sesión |
| `pending-legal-accept` | Almacenamiento local | Las casillas que marcaste al crear la cuenta: el correo que escribiste, las versiones, el idioma y la hora, hasta que se registran con tu cuenta | Hasta que tu primer inicio de sesión con ese correo las registra, o 24 horas. Después ya no cuentan, y la app las borra mientras está abierta o la próxima vez que la abras |
| `pending-tour-done-<account id>` | Almacenamiento local | Que esta cuenta terminó o saltó la vuelta corta, cuando no se pudo guardar en ese momento | Hasta que se guarda: en cuanto la app está abierta con conexión |
| `openai-answers` | Almacenamiento de sesión | Una respuesta sobre OpenAI que va en camino o falló: el identificador de tu cuenta, si estabas deteniendo el envío, lo necesario para terminar una detención que se perdió, si aún podría guardarse y por qué falló | Hasta que se guarda, o pulsas Entendido en el aviso, o se cierra la pestaña |

## Tus derechos

Vivas donde vivas, puedes:

- **acceder** a tus datos y **exportarlos** (derecho a la portabilidad): Exportar en la app te da
  un archivo (en "Tus controles" ves qué incluye y qué deja fuera);
- **corregirlos** (derecho de rectificación): edita cualquier recuerdo en la app;
- **borrarlos** (derecho de supresión): borra cualquier recuerdo, o toda tu cuenta, en la app;
- **oponerte** a cómo los usamos o **limitarlo**, y **retirar** una elección que hiciste;
- **no ser discriminado** por ejercer ninguno de estos derechos.

Para lo que la app no haga por ti, escribe a [xavierv@pantheonai.app](mailto:xavierv@pantheonai.app).
Respondemos en un plazo de 30 días. Puede que necesitemos confirmar que la petición viene del
dueño de la cuenta.

## Reclamaciones

Si crees que tratamos mal tus datos, dínoslo primero en
[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app). También tienes derecho a presentar una
reclamación ante una autoridad de protección de datos, como la autoridad de control del lugar
donde vives o trabajas o, en Estados Unidos, la fiscalía general de tu estado.

## Menores

Debes tener al menos 18 años para crear una cuenta. Si aceptaste una versión anterior de los
[Términos](TERMS.es.md), cuando la edad mínima era menor, puedes conservar tu cuenta. En cualquiera
de los dos casos, si la ley de donde vives fija una edad mayor para usar por tu cuenta un servicio
como este, debes tener al menos esa edad. No conservamos a sabiendas una cuenta cuyo dueño no tenía
la edad mínima al crearla; si crees que lo hacemos, escríbenos y la borraremos.

## Cambios en esta política

Cuando cambiamos esta política actualizamos la fecha de arriba. Si un cambio es importante, te lo
decimos en la app antes de que se aplique.

## Tus controles (app web)

- **Pausar la memoria**: hasta que la reanudes, las apps conectadas no reciben nada ni cambian
  nada. El barrido, el recuerdo, escribir, olvidar y todas las herramientas de salas de reunión
  solo responden que la memoria está en pausa. Despertar responde con la hora y que la memoria
  está en pausa: sin número de recuerdos, última sesión, reglas, recordatorios ni salas, y no
  registra ninguna sesión. En la app web puedes seguir viendo y editando todo.
- **Conexiones**: ve cada app conectada y cada token personal, cuándo se usó por última vez, y
  desconéctalo. Desconectar termina sus tokens de acceso y de renovación al instante.
- **Revisión**: mientras está activada, lo que guarda una app te espera hasta que lo apruebes, edites
  o rechaces. Mientras está desactivada, entra directo a tu memoria. La pantalla Revisar muestra cómo
  está, y ahí la cambias. En los dos casos te esperan los sueños, y las solicitudes de amistad y lo que
  comparte una app, y una regla que guarda una app no es una regla permanente hasta que la apruebas. Cuando una app
  pide la lista de toda tu biblioteca, también te espera en los dos casos. Las apps no pueden
  cerrar una sala de reunión mientras la revisión está activada; la cierras tú en la pantalla de
  la sala. Cuando guardas, o apruebas, un recuerdo con el mismo resumen que uno que guardó una app
  y que nunca aprobaste, el recuerdo de la app no se aprueba con él: Revisar muestra los dos, y tú
  eliges si el tuyo lo reemplaza.
- **Las reglas permanentes** vuelven en cada despertar solo cuando las apruebas. Una regla que
  guarda una app sigue siendo un recuerdo normal, que se recuerda por sus pistas, hasta que la
  apruebes.
- **Amigos**: acepta una solicitud de amistad solo en la app web, después de una advertencia sobre
  desconocidos. Quita o bloquea a quien quieras cuando quieras; eso termina toda solicitud y todo
  lo compartido pendiente entre ustedes, en ambos sentidos. Activa "solicitudes solo por mi QR"
  para que escribir tu nombre de usuario o tu correo no llegue a ti. Desactiva un código QR o todos
  los enlaces para compartir a la vez.
- **Los recuerdos compartidos** esperan hasta que los leas y aceptes uno por uno, y una app solo
  puede aceptar uno después de que digas que sí; la próxima vez que una app despierte dirá qué app
  lo agregó, aunque lo haya quitado después, para que puedas deshacerlo en 7 días, mientras no lo
  hayas cambiado, aprobado, archivado o enlazado. Cuando lo cambias, pistas incluidas, ya no dice
  que lo compartió tu amigo, solo que empezó a partir de lo que compartió. Una
  solicitud de amistad o un recuerdo que envía una app siempre espera a que lo apruebes una vez, mostrándolo
  completo, sea cual sea tu ajuste de revisión; no existe un "permitir siempre". Con la revisión
  activada, lo que acepta una app también espera, y las apps no pueden rechazar ni deshacer por ti. Cuando rechazas
  algo, a quien lo envió nunca se le avisa: para esa persona sigue pareciendo pendiente, hasta que
  caduca.
- **Archivar, restaurar y borrar** cualquier recuerdo.
- **Exportar** tus datos como JSON, e **importarlos** en otro servidor. La exportación incluye tus
  recuerdos y sus pistas, pendientes, tableros de proyecto, enlaces entre recuerdos, sueños, salas
  de reunión y sus turnos, tus ajustes, tu nombre de usuario, cada vez que aceptaste el aviso de
  beta, los Términos y esta política, cada respuesta sobre OpenAI y tu plan. Deja fuera lo técnico del inicio de sesión y del mantenimiento (los hashes de tus tokens
  de acceso, los códigos de corta duración, las sesiones, los ciclos de sueño y las solicitudes de las apps de ver la lista de tu biblioteca) y, por ahora, tus
  amigos, solicitudes de amistad, bloqueos y lo compartido que está en camino, porque eso también
  guarda datos de otras personas. Todo eso lo ves en la app. La importación trae de vuelta los recuerdos,
  los enlaces entre los recuerdos que trae y los sueños que rechazaste entre ellos, y enumera lo que
  no trae. Nunca copia un nombre de usuario, los ajustes, una aceptación, una respuesta sobre OpenAI ni un plan: la
  cuenta nueva pone los suyos.
- **Los sueños** son suposiciones sobre qué recuerdos van juntos. Se quedan en tu bandeja de
  revisión hasta que los apruebes o rechaces, y ninguna app puede aprobar uno.
- **Borrar la cuenta**: elimina tu cuenta y, mediante borrados en cascada de la base de datos,
  cada recuerdo, pista, sesión, sala, token, ajuste, aceptación, respuesta sobre OpenAI y nuestra copia de tu plan, y tus
  amistades, solicitudes y lo que compartiste. Un plan que pagas termina primero, y no se cobra nada más; si no podemos
  asegurarnos de eso, la cuenta todavía no se borra y la app lo dice. Las copias que un amigo ya aceptó siguen siendo
  suyas, marcadas como de una cuenta eliminada. Tu @usuario queda reservado 90 días, como dice
  "Cuánto tiempo lo conservamos".

## Detalles de seguridad

- OAuth 2.1 con PKCE (solo S256), coincidencia exacta de la dirección de vuelta, códigos de un
  solo uso que caducan en minutos, tokens de acceso de una hora y rotación de los tokens de
  renovación. Reusar un token de renovación antiguo termina toda la conexión, lo que impide que un
  token robado se use sin que se note. Dos renovaciones del mismo token en el mismo momento también
  cuentan como reúso, así que una app que renueva dos veces termina su propia conexión. Un código
  que vuelve una segunda vez termina la conexión hecha con él.
- Los tokens son valores aleatorios de 256 bits, guardados solo como hash. Los tokens personales
  caducan a los 90 días salvo que elijas otra cosa. Solo un token que dura 30 días o menos se puede
  enviar en una URL, porque las URL acaban en los registros del servidor; los más largos se
  rechazan ahí y solo funcionan en el encabezado.
- Las conexiones de solo lectura no pueden cambiar recuerdos, gastar recordatorios ni dejar rastro
  en una sala. Sí pueden pedir la lista de toda tu biblioteca, y esa solicitud se guarda para que puedas responderla.
- Los límites de uso usan la dirección del visitante tal como la indica el proxy del servidor
  (`TRUST_PROXY`), así que no se pueden esquivar enviando un encabezado de reenvío inventado.
- La página de consentimiento empieza por adónde te enviará la app, muestra el nombre que la app
  eligió como no verificado y te deja elegir solo lectura. Una app que se hace llamar Claude,
  ChatGPT, Gemini, Grok o Muse desde una dirección que no es del dominio propio de ese proveedor
  recibe una advertencia en la página de consentimiento, una etiqueta "nombre no verificado" en la
  página Conectar apps, y queda registrada como "(unverified)" en salas y recuerdos. Los
  nombres se comparan después de convertir letras parecidas de otros alfabetos, y los nombres en
  camelCase como "ClaudeAI" se separan en palabras antes. Gemini solo se verifica en
  gemini.google.com, no en el resto de google.com, donde cualquiera puede publicar páginas.
  Muse solo se verifica cuando te devuelve a su propia dirección de retorno,
  https://agent.meta.ai/api/hatch/oauth/callback: no muse.ai, no el resto de meta.ai y no otra
  página de agent.meta.ai.

Para reportar un problema de seguridad, escribe a [xavierv@pantheonai.app](mailto:xavierv@pantheonai.app)
(también aparece en `/.well-known/security.txt`) en lugar de abrir un issue público.

## Datos del negocio

Nombre del negocio y dirección postal: aún no publicados. Mientras tanto, escribe a la dirección de abajo.

## Contacto

[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app)
