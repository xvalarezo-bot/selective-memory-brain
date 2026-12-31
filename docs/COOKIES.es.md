# Cookies y almacenamiento del navegador

Última actualización: 2026-12-31

Selective Memory no usa cookies. Por eso no ves un aviso de cookies: no hay nada que aceptar ni
rechazar.

## Lo que no usamos

- Ni cookies de seguimiento o publicidad, ni píxeles, ni huellas del navegador.
- Ninguna analítica, nuestra o de otros, en tu navegador. El servidor guarda totales diarios sin
  ninguna cuenta en ellos, como dice la [Política de privacidad](PRIVACY.es.md).
- Nada incrustado de otro sitio: ni videos, ni mapas, ni botones de redes sociales, ni chats, ni fuentes externas.
  Tu navegador solo habla con este sitio y con Supabase, que inicia tu sesión.

## Lo que se queda en tu navegador

La app guarda estos pocos elementos en el almacenamiento de tu navegador para funcionar. Ninguno te rastrea
y ninguno se comparte con nadie.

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

Puedes borrarlos cuando quieras en los ajustes de tu navegador para este sitio. Se cerrará tu sesión, y la app
volverá a su idioma y aspecto iniciales.

## Si esto cambia

Si algún día queremos algo que la app no necesite para funcionar, te preguntaremos antes, y decir que no
será tan fácil como decir que sí.

## Contacto

[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app)
